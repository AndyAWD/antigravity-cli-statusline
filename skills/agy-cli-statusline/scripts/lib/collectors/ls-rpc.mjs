import { promises as fsPromises } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { readJsonSafeAsync } from '../core/fs-utils.mjs';
import { isDifferentAccount, normalizeModelName, sanitizeConversationId } from '../core/normalize.mjs';
import { sanitizeConversationTitle } from '../renderers/ansi.mjs';
import {
  inferModelPoolsFromModels,
  mergeQuotaBuckets,
  parseModelPools,
  parsePositiveResetMs,
  pruneExpiredMissingPools,
  recordUpwardSuppressedBuckets,
  sanitizeModelPools
} from './quota.mjs';
import { formatResetTime } from './time-format.mjs';

const MAX_METADATA_PAGES = 5;
const METADATA_PAGE_LIMIT = 256;

/**
 * 解析 host:port 字串，支援 IPv4、hostname 與 IPv6（如 [::1]:54321）。
 * @param {string} addr
 * @returns {{ host: string, port: number }}
 */
export function parseHostPort(addr) {
  if (!addr || typeof addr !== 'string') return { host: '', port: NaN };
  const trimmed = addr.trim();
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0) return { host: '', port: NaN };
  let host = trimmed.slice(0, idx).trim();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const port = parseInt(trimmed.slice(idx + 1).trim(), 10);
  return { host, port };
}

/**
 * 解析 GetUserStatus.userStatus.cascadeModelConfigData.clientModelConfigs 為標準化模型配額對照表。
 * @param {object} userStatus
 * @param {number} [nowMs=Date.now()]
 * @returns {Record<string, { name: string, remaining_percentage: number, reset_time?: string, refreshes_in?: string }>}
 */
export function parseUserStatusModels(userStatus, nowMs = Date.now()) {
  const allModels = {};
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs)) return allModels;

  for (const model of configs) {
    const quotaInfo = model?.quotaInfo;
    if (!quotaInfo) continue;

    let fraction = 1;
    if (quotaInfo.remainingFraction !== undefined) {
      fraction = parseFloat(quotaInfo.remainingFraction);
    } else if (quotaInfo.resetTime) {
      fraction = 0;
    } else {
      continue;
    }

    const label = model.label || model.modelOrAlias?.model || 'Unknown';
    const remainingNum = fraction > 1 ? fraction : fraction * 100;
    const remaining = Math.max(0, Math.min(100, remainingNum));
    const entry = {
      name: label,
      remaining_percentage: remaining
    };
    if (parsePositiveResetMs(quotaInfo.resetTime) > 0) {
      entry.reset_time = quotaInfo.resetTime;
      entry.refreshes_in = formatResetTime(quotaInfo.resetTime, nowMs);
    }
    const normKey = normalizeModelName(label);
    if (!allModels[normKey] || entry.remaining_percentage < allModels[normKey].remaining_percentage) {
      allModels[normKey] = entry;
    }
  }

  return allModels;
}

/**
 * 合併前後兩份 Language Server 配額快取快照（短週期、週額度、過期模型過濾、池對應與帳戶中繼資料）。
 * 當新快照具備較新 lsUpdatedAt 時採納最新語言伺服器數值（允許同重置窗口內合理回升），
 * 並以新解析出的 modelPools 取代舊表以清除陳舊或污染條目。
 * @param {object|null} prev
 * @param {object} next
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function mergeQuotaCacheSnapshots(prev, next, nowMs = Date.now()) {
  const merged = { ...(next || {}) };
  if (!prev || typeof prev !== 'object') {
    if (merged.modelPools !== undefined) {
      merged.modelPools = sanitizeModelPools(merged.modelPools, merged);
    }
    return merged;
  }

  if (isDifferentAccount(prev.email, merged.email)) {
    if (prev.lastPollAttemptAt !== undefined && merged.lastPollAttemptAt === undefined) {
      merged.lastPollAttemptAt = prev.lastPollAttemptAt;
    }
    merged.shortTerm = mergeQuotaBuckets({}, merged.shortTerm, true);
    merged.weekly = mergeQuotaBuckets({}, merged.weekly, true);
    merged.models = { ...(merged.models || {}) };
    merged.modelPools = sanitizeModelPools(merged.modelPools, merged);
    merged.modelLimits = { ...(merged.modelLimits || {}) };
    delete merged.suppressedMetaQuota;
    return merged;
  }

  if (prev.lastAgentState !== undefined && merged.lastAgentState === undefined) {
    merged.lastAgentState = prev.lastAgentState;
  }
  if (prev.lastOutputTokens !== undefined && merged.lastOutputTokens === undefined) {
    merged.lastOutputTokens = prev.lastOutputTokens;
  }
  if (prev.lastTotalTokens !== undefined && merged.lastTotalTokens === undefined) {
    merged.lastTotalTokens = prev.lastTotalTokens;
  }
  if (prev.lastPollAttemptAt !== undefined && merged.lastPollAttemptAt === undefined) {
    merged.lastPollAttemptAt = prev.lastPollAttemptAt;
  }
  if (prev.lastModelKey !== undefined && merged.lastModelKey === undefined) {
    merged.lastModelKey = prev.lastModelKey;
  }
  if (prev.lastModelLimitAttemptAt !== undefined && merged.lastModelLimitAttemptAt === undefined) {
    merged.lastModelLimitAttemptAt = prev.lastModelLimitAttemptAt;
  }

  const prevLsTs = Number(prev.lsUpdatedAt) || 0;
  const nextLsTs = Number(merged.lsUpdatedAt) || 0;
  const isNewerLsSnapshot = nextLsTs > 0 && nextLsTs > prevLsTs;
  const isOlderLsSnapshot = prevLsTs > 0 && nextLsTs > 0 && nextLsTs < prevLsTs;

  const filterNonExpiredModels = (modelsObj) => {
    const valid = {};
    for (const [k, v] of Object.entries(modelsObj || {})) {
      if (!v || typeof v !== 'object') continue;
      const rMs = parsePositiveResetMs(v.reset_time);
      if (!rMs || rMs > nowMs) {
        valid[k] = v;
      }
    }
    return valid;
  };

  const prevLimitsObj = (prev.modelLimits && typeof prev.modelLimits === 'object' && !Array.isArray(prev.modelLimits)) ? prev.modelLimits : {};
  const nextLimitsObj = (merged.modelLimits && typeof merged.modelLimits === 'object' && !Array.isArray(merged.modelLimits)) ? merged.modelLimits : {};
  const prevModelsObj = (prev.models && typeof prev.models === 'object' && !Array.isArray(prev.models)) ? prev.models : {};
  const nextModelsObj = (merged.models && typeof merged.models === 'object' && !Array.isArray(merged.models)) ? merged.models : {};
  const catalogContext = isOlderLsSnapshot
    ? {
        modelLimits: { ...nextLimitsObj, ...prevLimitsObj },
        models: { ...nextModelsObj, ...prevModelsObj }
      }
    : {
        modelLimits: { ...prevLimitsObj, ...nextLimitsObj },
        models: { ...prevModelsObj, ...nextModelsObj }
      };
  const cleanPrevModelPools = sanitizeModelPools(prev.modelPools, catalogContext);
  const cleanNextModelPools = sanitizeModelPools(merged.modelPools, catalogContext);

  if (isOlderLsSnapshot) {
    // 亂序到達的較舊 LS 快照不得覆寫較新的配額、模型、池對應、方案或時間戳，僅能回補較新快照缺少的欄位
    const cleanOlderShortTerm = pruneExpiredMissingPools(merged.shortTerm, prev.shortTerm, nowMs);
    const cleanOlderWeekly = pruneExpiredMissingPools(merged.weekly, prev.weekly, nowMs);
    merged.shortTerm = mergeQuotaBuckets(cleanOlderShortTerm, prev.shortTerm, false);
    merged.weekly = mergeQuotaBuckets(cleanOlderWeekly, prev.weekly, false);
    merged.models = { ...filterNonExpiredModels(merged.models), ...filterNonExpiredModels(prev.models) };
    merged.modelPools = Object.keys(cleanPrevModelPools).length > 0
      ? cleanPrevModelPools
      : cleanNextModelPools;
    merged.modelLimits = { ...(merged.modelLimits || {}), ...(prev.modelLimits || {}) };
    merged.lsUpdatedAt = prev.lsUpdatedAt;
    const prevUpdatedAt = Number(prev.updatedAt) || 0;
    const nextUpdatedAt = Number(merged.updatedAt) || 0;
    if (prevUpdatedAt > nextUpdatedAt) {
      merged.updatedAt = prev.updatedAt;
    }
    const prevLimitsTs = Number(prev.modelLimitsUpdatedAt) || 0;
    const nextLimitsTs = Number(merged.modelLimitsUpdatedAt) || 0;
    if (prevLimitsTs > nextLimitsTs) {
      merged.modelLimitsUpdatedAt = prev.modelLimitsUpdatedAt;
    }
    if (prev.email) merged.email = prev.email;
    if (prev.planTier) merged.planTier = prev.planTier;
    if (prev.planStatus && Object.keys(prev.planStatus).length > 0) {
      merged.planStatus = prev.planStatus;
    }
    if (prev.suppressedMetaQuota) {
      merged.suppressedMetaQuota = prev.suppressedMetaQuota;
    } else {
      delete merged.suppressedMetaQuota;
    }
    return merged;
  }

  const preferLowerWhenSameReset = !isNewerLsSnapshot;
  const cleanPrevShortTerm = pruneExpiredMissingPools(prev.shortTerm, merged.shortTerm, nowMs);
  const cleanPrevWeekly = pruneExpiredMissingPools(prev.weekly, merged.weekly, nowMs);
  const supShort = isNewerLsSnapshot
    ? recordUpwardSuppressedBuckets(
        cleanPrevShortTerm,
        merged.shortTerm,
        prev.suppressedMetaQuota?.shortTerm || merged.suppressedMetaQuota?.shortTerm,
        nowMs
      )
    : (merged.suppressedMetaQuota?.shortTerm || prev.suppressedMetaQuota?.shortTerm || null);
  const supWeekly = isNewerLsSnapshot
    ? recordUpwardSuppressedBuckets(
        cleanPrevWeekly,
        merged.weekly,
        prev.suppressedMetaQuota?.weekly || merged.suppressedMetaQuota?.weekly,
        nowMs
      )
    : (merged.suppressedMetaQuota?.weekly || prev.suppressedMetaQuota?.weekly || null);
  merged.shortTerm = mergeQuotaBuckets(cleanPrevShortTerm, merged.shortTerm, preferLowerWhenSameReset);
  merged.weekly = mergeQuotaBuckets(cleanPrevWeekly, merged.weekly, preferLowerWhenSameReset);
  if (supShort || supWeekly) {
    merged.suppressedMetaQuota = {
      ...(supShort ? { shortTerm: supShort } : {}),
      ...(supWeekly ? { weekly: supWeekly } : {})
    };
  } else {
    delete merged.suppressedMetaQuota;
  }

  merged.models = { ...filterNonExpiredModels(prev.models), ...(merged.models || {}) };
  merged.modelPools = Object.keys(cleanNextModelPools).length > 0
    ? cleanNextModelPools
    : cleanPrevModelPools;
  merged.modelLimits = { ...(prev.modelLimits || {}), ...(merged.modelLimits || {}) };

  if (!merged.lsUpdatedAt && prev.lsUpdatedAt) {
    merged.lsUpdatedAt = prev.lsUpdatedAt;
  }
  if (!merged.modelLimitsUpdatedAt && prev.modelLimitsUpdatedAt) {
    merged.modelLimitsUpdatedAt = prev.modelLimitsUpdatedAt;
  }
  if (!merged.email && prev.email) merged.email = prev.email;
  if (!merged.planTier && prev.planTier) merged.planTier = prev.planTier;
  if ((!merged.planStatus || Object.keys(merged.planStatus).length === 0) && prev.planStatus) {
    merged.planStatus = prev.planStatus;
  }

  return merged;
}

export function normalizeRawUsageFields(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  return {
    inputTokens: Math.max(0, Number(usage.inputTokens ?? usage.input_tokens ?? 0) || 0),
    outputTokens: Math.max(0, Number(usage.outputTokens ?? usage.output_tokens ?? 0) || 0),
    thinkingOutputTokens: Math.max(0, Number(usage.thinkingOutputTokens ?? usage.thinking_output_tokens ?? 0) || 0),
    responseOutputTokens: Math.max(0, Number(usage.responseOutputTokens ?? usage.response_output_tokens ?? 0) || 0),
    cacheReadTokens: Math.max(
      0,
      Number(
        usage.cacheReadTokens ??
        usage.cacheReadInputTokens ??
        usage.cache_read_input_tokens ??
        usage.cache_read_tokens ??
        0
      ) || 0
    ),
    cacheCreationTokens: Math.max(
      0,
      Number(
        usage.cacheCreationTokens ??
        usage.cacheCreationInputTokens ??
        usage.cache_creation_input_tokens ??
        usage.cache_creation_tokens ??
        usage.cacheWriteTokens ??
        usage.cacheWriteInputTokens ??
        usage.cache_write_input_tokens ??
        usage.cache_write_tokens ??
        0
      ) || 0
    )
  };
}

/**
 * 判斷 usage 物件是否包含任一正值權杖統計。
 * @param {object|null|undefined} usage
 * @returns {boolean}
 */
export function hasPositiveUsage(usage) {
  const norm = normalizeRawUsageFields(usage);
  if (!norm) return false;
  return (
    norm.inputTokens > 0 ||
    norm.cacheReadTokens > 0 ||
    norm.cacheCreationTokens > 0 ||
    norm.outputTokens > 0
  );
}

/**
 * 判斷 usage 物件是否包含任一正值提示輸入／快取權杖（不含純輸出權杖）。
 * @param {object|null|undefined} usage
 * @returns {boolean}
 */
export function hasPromptInputUsage(usage) {
  const norm = normalizeRawUsageFields(usage);
  if (!norm) return false;
  return (norm.inputTokens + norm.cacheReadTokens + norm.cacheCreationTokens) > 0;
}

/**
 * 比較兩份 usage 快照在正規化後的六個非負權杖欄位是否完全一致。
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function isSameUsageSnapshot(a, b) {
  const na = normalizeRawUsageFields(a);
  const nb = normalizeRawUsageFields(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return (
    na.inputTokens === nb.inputTokens &&
    na.outputTokens === nb.outputTokens &&
    na.thinkingOutputTokens === nb.thinkingOutputTokens &&
    na.responseOutputTokens === nb.responseOutputTokens &&
    na.cacheReadTokens === nb.cacheReadTokens &&
    na.cacheCreationTokens === nb.cacheCreationTokens
  );
}

/**
 * 判斷兩份 usage 快照是否屬於同一模型推論輪次（允許思考／回應拆解欄位與單側缺少 outputTokens 的差異）。
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function isSameTurnUsage(a, b) {
  const na = normalizeRawUsageFields(a);
  const nb = normalizeRawUsageFields(b);
  if (!na || !nb) return false;
  if (
    na.inputTokens !== nb.inputTokens ||
    na.cacheReadTokens !== nb.cacheReadTokens ||
    na.cacheCreationTokens !== nb.cacheCreationTokens
  ) {
    return false;
  }
  if (na.outputTokens > 0 && nb.outputTokens > 0 && na.outputTokens !== nb.outputTokens) {
    return false;
  }
  return true;
}

/**
 * 建立空的累計權杖統計物件。
 * @returns {{ inputTokens: number, outputTokens: number, thinkingOutputTokens: number, responseOutputTokens: number, cacheReadTokens: number, cacheCreationTokens: number, turnCount: number }}
 */
export function createEmptyCumulativeUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingOutputTokens: 0,
    responseOutputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    turnCount: 0
  };
}

/**
 * 正規化累計權杖統計物件；若無任何正值提示輸入權杖則回傳 null。
 * @param {unknown} raw
 * @returns {{ inputTokens: number, outputTokens: number, thinkingOutputTokens: number, responseOutputTokens: number, cacheReadTokens: number, cacheCreationTokens: number, turnCount: number }|null}
 */
export function normalizeCumulativeUsage(raw) {
  const norm = normalizeRawUsageFields(raw);
  if (!norm) return null;
  if (norm.inputTokens + norm.cacheReadTokens + norm.cacheCreationTokens <= 0) {
    return null;
  }
  const rawTurns = Math.floor(Number(raw?.turnCount ?? raw?.turn_count ?? 0) || 0);
  return {
    ...norm,
    turnCount: rawTurns > 0 ? rawTurns : 1
  };
}

/**
 * 將單輪（或子累計）權杖用量安全累加至既有累計統計物件（純函式）。
 * @param {unknown} base
 * @param {unknown} usage
 * @returns {{ inputTokens: number, outputTokens: number, thinkingOutputTokens: number, responseOutputTokens: number, cacheReadTokens: number, cacheCreationTokens: number, turnCount: number }}
 */
export function addUsageToCumulative(base, usage) {
  const normBase = normalizeCumulativeUsage(base) || createEmptyCumulativeUsage();
  const normUsage = normalizeRawUsageFields(usage);
  if (!normUsage || !hasPromptInputUsage(normUsage)) {
    return normBase;
  }
  const incTurns = Math.max(1, Math.floor(Number(usage?.turnCount ?? usage?.turn_count ?? 0) || 0));
  return {
    inputTokens: normBase.inputTokens + normUsage.inputTokens,
    outputTokens: normBase.outputTokens + normUsage.outputTokens,
    thinkingOutputTokens: normBase.thinkingOutputTokens + normUsage.thinkingOutputTokens,
    responseOutputTokens: normBase.responseOutputTokens + normUsage.responseOutputTokens,
    cacheReadTokens: normBase.cacheReadTokens + normUsage.cacheReadTokens,
    cacheCreationTokens: normBase.cacheCreationTokens + normUsage.cacheCreationTokens,
    turnCount: normBase.turnCount + incTurns
  };
}

/**
 * 合併兩筆脈絡遙測，避免串流進行中的不完整步驟（例如只有 maxContextTokens、尚未回填 usage 或只有 outputTokens）洗掉既有數值。
 * @param {object|null} prev
 * @param {object|null} next
 * @returns {object|null}
 */
export function mergeRuntimeTelemetry(prev, next) {
  if (!prev && !next) return null;
  if (!prev) return next;
  if (!next) return prev;

  const nextMaxCtx = Number(next.maxContextTokens || 0) || 0;
  const prevMaxCtx = Number(prev.maxContextTokens || 0) || 0;
  const nextEst = Number(next.estimatedTokensUsed || 0) || 0;
  const prevEst = Number(prev.estimatedTokensUsed || 0) || 0;

  let usage = prev.usage || null;
  let usageEventTimestampMs = Number(prev.usageEventTimestampMs || 0) || 0;
  if (hasPromptInputUsage(next.usage)) {
    usage = next.usage;
    const nextEvtTs = Number(next.usageEventTimestampMs || 0) || 0;
    usageEventTimestampMs = nextEvtTs > 0
      ? nextEvtTs
      : (isSameUsageSnapshot(prev.usage, next.usage) ? (Number(prev.usageEventTimestampMs || 0) || 0) : 0);
  } else if (!hasPromptInputUsage(prev.usage) && (hasPositiveUsage(next.usage) || (!usage && next.usage))) {
    usage = next.usage;
    usageEventTimestampMs = Number(next.usageEventTimestampMs || 0) || 0;
  }

  const tokenBreakdown = (Array.isArray(next.tokenBreakdown) && next.tokenBreakdown.length > 0)
    ? next.tokenBreakdown
    : (Array.isArray(prev.tokenBreakdown) ? prev.tokenBreakdown : []);

  const cumulativeUsage = normalizeCumulativeUsage(next.cumulativeUsage) ||
    normalizeCumulativeUsage(prev.cumulativeUsage) ||
    null;

  return {
    maxContextTokens: nextMaxCtx > 0 ? nextMaxCtx : prevMaxCtx,
    estimatedTokensUsed: nextEst > 0 ? nextEst : prevEst,
    modelDisplayName: next.modelDisplayName || prev.modelDisplayName || '',
    model: next.model || prev.model || '',
    usage,
    usageEventTimestampMs,
    cumulativeUsage,
    tokenBreakdown
  };
}

function parseProtoOrIsoTimestampMs(raw) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return 0;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const num = Number(s);
      if (!Number.isFinite(num) || num <= 0) return 0;
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const ms = new Date(s).getTime();
    return (Number.isFinite(ms) && ms > 0) ? Math.round(ms) : 0;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const rawSec = raw.seconds ?? raw.sec;
    const rawNano = raw.nanos ?? raw.nanoseconds ?? 0;
    const sec = Number(rawSec);
    const nano = Number(rawNano) || 0;
    if (Number.isFinite(sec) && sec > 0) {
      return Math.round(sec * 1000 + nano / 1e6);
    }
  }
  return 0;
}

/**
 * 自 GetCascadeTrajectoryGeneratorMetadata 回應擷取完整 tokenBreakdown、usage 與執行期模型資訊，
 * 各欄位獨立取最新非空／非零值並往前補齊。
 * @param {object} genMetaResponse
 * @returns {{ maxContextTokens: number, estimatedTokensUsed: number, modelDisplayName: string, model: string, usage: object|null, usageEventTimestampMs: number, tokenBreakdown: Array<{ name: string, type: string, numTokens: number }>, count: number }}
 */
export function extractDetailedRuntimeContext(genMetaResponse) {
  const list = genMetaResponse?.generatorMetadata;
  let maxContextTokens = 0;
  let modelDisplayName = '';
  let model = '';
  let estimatedTokensUsed = 0;
  let usage = null;
  let usageEventTimestampMs = 0;
  let fallbackOutputUsage = null;
  let fallbackZeroUsage = null;
  let tokenBreakdown = [];

  if (Array.isArray(list) && list.length > 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      const cm = item?.chatModel;
      if (!cm || typeof cm !== 'object') continue;

      if (!modelDisplayName && typeof cm.modelDisplayName === 'string' && cm.modelDisplayName.trim()) {
        modelDisplayName = cm.modelDisplayName.trim();
      }
      if (!model && typeof cm.model === 'string' && cm.model.trim()) {
        model = cm.model.trim();
      }

      const cwMeta = cm.chatStartMetadata?.contextWindowMetadata;
      if (cwMeta && typeof cwMeta === 'object') {
        if (maxContextTokens <= 0) {
          const mCtx = Number(cwMeta.maxContextTokens || 0);
          if (!isNaN(mCtx) && mCtx > 0) maxContextTokens = mCtx;
        }
        if (estimatedTokensUsed <= 0) {
          const est = Number(cwMeta.estimatedTokensUsed || 0);
          if (!isNaN(est) && est > 0) estimatedTokensUsed = est;
        }
        if (tokenBreakdown.length === 0) {
          const groups = cwMeta.tokenBreakdown?.groups;
          if (Array.isArray(groups) && groups.length > 0) {
            tokenBreakdown = groups
              .filter(g => g && typeof g === 'object')
              .map(g => ({
                name: String(g.name || 'Other'),
                type: String(g.type || ''),
                numTokens: Math.max(0, Number(g.numTokens || 0) || 0)
              }));
          }
        }
      }

      if (cm.usage && typeof cm.usage === 'object') {
        const parsedUsage = normalizeRawUsageFields(cm.usage);
        if (hasPromptInputUsage(parsedUsage)) {
          if (!usage) {
            usage = parsedUsage;
            const tsCandidates = [
              cm.chatStartMetadata?.createdAt,
              cm.chatStartMetadata?.startTime,
              cm.chatStartMetadata?.timestamp,
              cm.createdAt,
              cm.startTime,
              cm.timestamp,
              cm.timeStart,
              item?.createdAt,
              item?.timestamp,
              item?.startTime
            ];
            for (const cand of tsCandidates) {
              const parsedTs = parseProtoOrIsoTimestampMs(cand);
              if (parsedTs > 0) {
                usageEventTimestampMs = parsedTs;
                break;
              }
            }
          }
        } else if (hasPositiveUsage(parsedUsage)) {
          if (!fallbackOutputUsage) fallbackOutputUsage = parsedUsage;
        } else if (!fallbackZeroUsage) {
          fallbackZeroUsage = parsedUsage;
        }
      }

      if (
        maxContextTokens > 0 &&
        estimatedTokensUsed > 0 &&
        tokenBreakdown.length > 0 &&
        usage &&
        modelDisplayName &&
        model
      ) {
        break;
      }
    }
  }

  return {
    maxContextTokens,
    estimatedTokensUsed,
    modelDisplayName,
    model,
    usage: usage || fallbackOutputUsage || fallbackZeroUsage,
    usageEventTimestampMs,
    tokenBreakdown,
    count: Array.isArray(list) ? list.length : 0
  };
}

/**
 * 分頁擷取 GetCascadeTrajectoryGeneratorMetadata，並支援從游標前一筆重讀以防串流回填漏讀，同時以跨頁結算累計全對話權杖。
 * @param {object} params
 * @returns {Promise<{ telemetry: object|null, nextOffset: number, settledCount: number, settledCumulativeUsage: object|null, cumulativeUsage: object|null, notFound: boolean, rpcOk: boolean }>}
 */
export async function fetchPaginatedTrajectoryMetadataAsync({
  port,
  csrfToken,
  host,
  preferHttps,
  conversationId,
  startOffset = 0,
  initialTelemetry = null,
  initialSettledCount = 0,
  initialSettledCumulative = null,
  requestFn
}) {
  if (!conversationId || typeof requestFn !== 'function') {
    return {
      telemetry: initialTelemetry,
      nextOffset: startOffset,
      settledCount: initialSettledCount,
      settledCumulativeUsage: normalizeCumulativeUsage(initialSettledCumulative),
      cumulativeUsage: normalizeCumulativeUsage(initialTelemetry?.cumulativeUsage),
      notFound: false,
      rpcOk: false
    };
  }

  let offset = Math.max(0, Number(startOffset) || 0);
  let latestTelemetry = initialTelemetry;
  let notFound = false;
  let rpcOk = false;

  const canResumeSettled = offset === initialSettledCount && initialSettledCount > 0;
  let settledCumulative = (canResumeSettled && initialSettledCumulative)
    ? (normalizeCumulativeUsage(initialSettledCumulative) || createEmptyCumulativeUsage())
    : createEmptyCumulativeUsage();
  let settledCount = canResumeSettled ? initialSettledCount : offset;
  let pendingTailUsage = null;
  let pendingTailHasSlot = false;
  let sawAnyItem = false;

  for (let page = 0; page < MAX_METADATA_PAGES; page++) {
    let resp = null;
    try {
      resp = await requestFn(port, csrfToken, conversationId, offset, host, preferHttps);
      rpcOk = true;
    } catch (err) {
      if (err?.message && /\b404\b/.test(err.message)) {
        notFound = true;
      }
      break;
    }
    const list = resp?.generatorMetadata;
    if (!Array.isArray(list) || list.length === 0) break;

    sawAnyItem = true;
    if (pendingTailHasSlot) {
      if (pendingTailUsage) {
        settledCumulative = addUsageToCumulative(settledCumulative, pendingTailUsage);
      }
      settledCount += 1;
      pendingTailUsage = null;
      pendingTailHasSlot = false;
    }

    for (let idx = 0; idx < list.length - 1; idx++) {
      const rawItemUsage = list[idx]?.chatModel?.usage;
      if (rawItemUsage && typeof rawItemUsage === 'object') {
        const normItemUsage = normalizeRawUsageFields(rawItemUsage);
        if (hasPromptInputUsage(normItemUsage)) {
          settledCumulative = addUsageToCumulative(settledCumulative, normItemUsage);
        }
      }
    }
    settledCount += (list.length - 1);

    const rawTailUsage = list[list.length - 1]?.chatModel?.usage;
    const normTailUsage = (rawTailUsage && typeof rawTailUsage === 'object')
      ? normalizeRawUsageFields(rawTailUsage)
      : null;
    pendingTailUsage = hasPromptInputUsage(normTailUsage) ? normTailUsage : null;
    pendingTailHasSlot = true;

    const extracted = extractDetailedRuntimeContext(resp);
    if (
      extracted.maxContextTokens > 0 ||
      extracted.estimatedTokensUsed > 0 ||
      extracted.usage ||
      extracted.tokenBreakdown.length > 0 ||
      extracted.modelDisplayName ||
      extracted.model
    ) {
      latestTelemetry = mergeRuntimeTelemetry(latestTelemetry, extracted);
    }
    offset += list.length;
    if (list.length < METADATA_PAGE_LIMIT) break;
  }

  const settledCumulativeUsage = normalizeCumulativeUsage(settledCumulative);
  const cumulativeUsage = sawAnyItem
    ? normalizeCumulativeUsage(
        pendingTailUsage
          ? addUsageToCumulative(settledCumulative, pendingTailUsage)
          : settledCumulative
      )
    : (normalizeCumulativeUsage(initialTelemetry?.cumulativeUsage) || settledCumulativeUsage);

  if (cumulativeUsage) {
    latestTelemetry = latestTelemetry
      ? { ...latestTelemetry, cumulativeUsage }
      : {
          maxContextTokens: 0,
          estimatedTokensUsed: 0,
          modelDisplayName: '',
          model: '',
          usage: null,
          usageEventTimestampMs: 0,
          cumulativeUsage,
          tokenBreakdown: []
        };
  }

  return {
    telemetry: latestTelemetry,
    nextOffset: offset,
    settledCount,
    settledCumulativeUsage,
    cumulativeUsage,
    notFound,
    rpcOk
  };
}

/**
 * 自 protobuf text format (.pbtxt) 內容擷取並解碼頂層 title 欄位，支援 UTF-8 明文、八進位／十六進位／Unicode 跳脫與相鄰字串串接。
 * @param {string} content
 * @returns {string}
 */
export function parseAnnotationPbtxtTitle(content) {
  if (typeof content !== 'string' || !content) return '';
  const fieldMatch = /(?:^|[\s{,])title\s*:\s*/.exec(content);
  if (!fieldMatch) return '';

  let pos = fieldMatch.index + fieldMatch[0].length;
  const len = content.length;
  const byteChunks = [];
  let parsedAnyLiteral = false;

  const pushUtf8 = (str) => {
    if (str) byteChunks.push(Buffer.from(str, 'utf8'));
  };

  while (pos < len) {
    while (pos < len && /\s/.test(content[pos])) pos++;
    const quote = content[pos];
    if (quote !== '"' && quote !== "'") break;
    parsedAnyLiteral = true;
    pos++;

    while (pos < len) {
      const ch = content[pos];
      if (ch === quote) {
        pos++;
        break;
      }
      if (ch === '\\') {
        pos++;
        if (pos >= len) break;
        const esc = content[pos];
        if (esc >= '0' && esc <= '7') {
          let oct = esc;
          if (pos + 1 < len && content[pos + 1] >= '0' && content[pos + 1] <= '7') {
            oct += content[pos + 1];
            if (pos + 2 < len && content[pos + 2] >= '0' && content[pos + 2] <= '7') {
              oct += content[pos + 2];
            }
          }
          pos += oct.length;
          byteChunks.push(Buffer.from([parseInt(oct, 8) & 0xff]));
          continue;
        }
        if ((esc === 'x' || esc === 'X') && pos + 1 < len && /[0-9a-fA-F]/.test(content[pos + 1])) {
          let hex = content[pos + 1];
          if (pos + 2 < len && /[0-9a-fA-F]/.test(content[pos + 2])) {
            hex += content[pos + 2];
          }
          pos += 1 + hex.length;
          byteChunks.push(Buffer.from([parseInt(hex, 16) & 0xff]));
          continue;
        }
        if (esc === 'u' && pos + 4 < len && /^[0-9a-fA-F]{4}$/.test(content.slice(pos + 1, pos + 5))) {
          const codeUnit = parseInt(content.slice(pos + 1, pos + 5), 16);
          pos += 5;
          if (
            codeUnit >= 0xd800 && codeUnit <= 0xdbff &&
            pos + 5 < len && content[pos] === '\\' && content[pos + 1] === 'u' &&
            /^[0-9a-fA-F]{4}$/.test(content.slice(pos + 2, pos + 6))
          ) {
            const lowUnit = parseInt(content.slice(pos + 2, pos + 6), 16);
            if (lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
              pos += 6;
              pushUtf8(String.fromCharCode(codeUnit, lowUnit));
              continue;
            }
          }
          pushUtf8(String.fromCharCode(codeUnit));
          continue;
        }
        if (esc === 'U' && pos + 8 < len && /^[0-9a-fA-F]{8}$/.test(content.slice(pos + 1, pos + 9))) {
          const cp = parseInt(content.slice(pos + 1, pos + 9), 16);
          pos += 9;
          if (cp >= 0 && cp <= 0x10ffff) {
            pushUtf8(String.fromCodePoint(cp));
          }
          continue;
        }
        const simpleEscapes = {
          a: '\x07',
          b: '\b',
          f: '\f',
          n: '\n',
          r: '\r',
          t: '\t',
          v: '\v',
          '\\': '\\',
          '"': '"',
          "'": "'",
          '?': '?'
        };
        pos++;
        pushUtf8(Object.prototype.hasOwnProperty.call(simpleEscapes, esc) ? simpleEscapes[esc] : esc);
        continue;
      }
      if (ch === '\n' || ch === '\r') break;
      pushUtf8(ch);
      pos++;
    }
  }

  if (!parsedAnyLiteral || byteChunks.length === 0) return '';
  return sanitizeConversationTitle(Buffer.concat(byteChunks).toString('utf8'));
}

/**
 * 唯讀讀取 ~/.gemini/<product>/annotations/<conversationId>.pbtxt 中的對話標題與檔案更新時間戳。
 * @param {string} homeDir
 * @param {string} conversationId
 * @param {string} [product='antigravity']
 * @returns {Promise<{ title: string, updatedAt: number }>}
 */
export async function readAnnotationTitleAsync(homeDir, conversationId, product = 'antigravity') {
  const safeId = sanitizeConversationId(conversationId);
  if (!homeDir || !safeId || safeId === 'default') {
    return { title: '', updatedAt: 0 };
  }
  const productDir = product === 'antigravity-cli'
    ? 'antigravity-cli'
    : (product === 'antigravity-ide' ? 'antigravity-ide' : 'antigravity');
  const pbtxtPath = path.join(homeDir, '.gemini', productDir, 'annotations', `${safeId}.pbtxt`);

  const [rawContent, st] = await Promise.all([
    fsPromises.readFile(pbtxtPath, 'utf8').catch(() => ''),
    fsPromises.stat(pbtxtPath).catch(() => null)
  ]);
  if (!rawContent) return { title: '', updatedAt: 0 };
  const title = parseAnnotationPbtxtTitle(rawContent);
  const updatedAt = (st && Number.isFinite(st.mtimeMs)) ? Math.round(st.mtimeMs) : 0;
  return { title, updatedAt: title ? updatedAt : 0 };
}

/**
 * 自 GetConversation 回應擷取並清理對話標題（優先取 annotations.title，為空時退讓至 state.summary）。
 * @param {object|null|undefined} convResponse
 * @returns {string}
 */
export function extractConversationTitle(convResponse) {
  if (!convResponse || typeof convResponse !== 'object') return '';
  const conv = (convResponse.conversation && typeof convResponse.conversation === 'object' && !Array.isArray(convResponse.conversation))
    ? convResponse.conversation
    : convResponse;
  if (!conv || typeof conv !== 'object') return '';

  const customTitle = sanitizeConversationTitle(conv.annotations?.title);
  if (customTitle) return customTitle;
  return sanitizeConversationTitle(conv.state?.summary);
}

function sendConversationRpcOnce(host, port, csrfToken, conversationId, useHttps = false) {
  return new Promise((resolve, reject) => {
    const client = useHttps ? https : http;
    const postData = JSON.stringify({ conversationId });
    const options = {
      hostname: host || '127.0.0.1',
      port,
      path: '/product.v1.ConversationService/GetConversation',
      method: 'POST',
      rejectUnauthorized: false,
      timeout: 2000,
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken || '',
        'X-Codeium-Csrf-Token': csrfToken || '',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const req = client.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}`));
        }
      });
    });
    req.on('error', (e) => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(postData);
    req.end();
  });
}

/**
 * 向本機 Language Server 請求單一對話的中繼資料與標題（帶 x-antigravity-csrf-token）。
 * @param {number} port
 * @param {string} csrfToken
 * @param {string} conversationId
 * @param {string} [host='127.0.0.1']
 * @param {boolean} [preferHttps=true]
 * @returns {Promise<object>}
 */
export function requestConversation(port, csrfToken, conversationId, host = '127.0.0.1', preferHttps = true) {
  return sendConversationRpcOnce(host, port, csrfToken, conversationId, preferHttps).catch((err) => {
    if (err?.message && err.message.startsWith('HTTP ')) {
      throw err;
    }
    return sendConversationRpcOnce(host, port, csrfToken, conversationId, !preferHttps);
  });
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 唯讀掃描本機 Antigravity daemon 目錄（如 ~/.gemini/antigravity/daemon 或 ~/.gemini/antigravity-cli/daemon），
 * 依存活 PID、hub 優先與最新修改時間排序，回傳可供 Language Server RPC 使用的候選端點。
 * @param {string} daemonDir
 * @param {{ source?: string, isAppOnly?: boolean, maxRecords?: number }} [options={}]
 * @returns {Promise<Array<{ lsAddr: string, csrfToken: string, preferHttps: boolean, source: string, isAppOnly: boolean }>>}
 */
export async function discoverDaemonCandidatesAsync(daemonDir, options = {}) {
  if (!daemonDir || typeof daemonDir !== 'string') return [];
  const source = typeof options?.source === 'string' && options.source ? options.source : 'app_daemon';
  const isAppOnly = options?.isAppOnly !== undefined ? Boolean(options.isAppOnly) : source === 'app_daemon';
  const maxRecords = Number.isInteger(options?.maxRecords) && options.maxRecords > 0 ? options.maxRecords : 4;

  let entries;
  try {
    entries = await fsPromises.readdir(daemonDir);
  } catch (_) {
    return [];
  }

  const jsonFiles = entries.filter(f => typeof f === 'string' && f.toLowerCase().endsWith('.json'));
  if (jsonFiles.length === 0) return [];

  const parsedRecords = (await Promise.all(jsonFiles.map(async (file) => {
    const fullPath = path.join(daemonDir, file);
    const [data, st] = await Promise.all([
      readJsonSafeAsync(fullPath),
      fsPromises.stat(fullPath).catch(() => null)
    ]);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const csrfToken = typeof data.csrfToken === 'string' ? data.csrfToken.trim() : '';
    const httpPort = Number(data.httpPort);
    const httpsPort = Number(data.httpsPort);
    const validHttp = Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535 ? httpPort : 0;
    const validHttps = Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort <= 65535 ? httpsPort : 0;
    if (!csrfToken || (!validHttp && !validHttps)) return null;

    return {
      file,
      csrfToken,
      httpPort: validHttp,
      httpsPort: validHttps,
      alive: isPidAlive(data.pid),
      isHub: /^hub_\d+\.json$/i.test(file),
      mtimeMs: (st && Number.isFinite(st.mtimeMs)) ? st.mtimeMs : 0
    };
  }))).filter(Boolean);

  parsedRecords.sort((a, b) => {
    const aliveDiff = (b.alive ? 1 : 0) - (a.alive ? 1 : 0);
    if (aliveDiff !== 0) return aliveDiff;
    const hubDiff = (b.isHub ? 1 : 0) - (a.isHub ? 1 : 0);
    if (hubDiff !== 0) return hubDiff;
    return b.mtimeMs - a.mtimeMs;
  });

  const out = [];
  for (const rec of parsedRecords.slice(0, maxRecords)) {
    if (rec.httpPort > 0) {
      out.push({
        lsAddr: `127.0.0.1:${rec.httpPort}`,
        csrfToken: rec.csrfToken,
        preferHttps: false,
        source,
        isAppOnly
      });
    }
    if (rec.httpsPort > 0 && rec.httpsPort !== rec.httpPort) {
      out.push({
        lsAddr: `127.0.0.1:${rec.httpsPort}`,
        csrfToken: rec.csrfToken,
        preferHttps: true,
        source,
        isAppOnly
      });
    }
  }
  return out;
}

export { inferModelPoolsFromModels, parseModelPools, sanitizeModelPools };
