import { unlinkSync } from 'fs';
import { join } from 'path';
import http from 'http';
import https from 'https';
import os from 'os';
import { isDirectExecution, readJsonSafeSync, writeFileSyncAndVerifyNoBOM } from './lib/core/fs-utils.mjs';
import { normalizeModelName, sanitizeConversationId } from './lib/core/normalize.mjs';
import { inferModelPoolsFromModels, mergeQuotaBuckets, parseModelPools, parsePositiveResetMs, sanitizeModelPools } from './lib/collectors/quota.mjs';
import {
  discoverDaemonCandidatesAsync,
  extractConversationTitle,
  extractDetailedRuntimeContext,
  fetchPaginatedTrajectoryMetadataAsync,
  hasPromptInputUsage,
  isSameUsageSnapshot,
  mergeQuotaCacheSnapshots,
  normalizeCumulativeUsage,
  normalizeRawUsageFields,
  parseHostPort,
  parseUserStatusModels,
  requestConversation
} from './lib/collectors/ls-rpc.mjs';
import { formatResetTime } from './lib/collectors/time-format.mjs';
import { sanitizeConversationTitle } from './lib/renderers/ansi.mjs';

export { sanitizeConversationId, formatResetTime, mergeQuotaBuckets };

const DEFAULT_RPC_PAYLOAD = {
  metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' }
};

function getTmpDir() {
  return join(os.homedir(), '.gemini', 'tmp');
}

function requestRpc(host, port, csrfToken, rpcPath, useHttps = false, payload = null) {
  return new Promise((resolve, reject) => {
    const client = useHttps ? https : http;
    const postData = JSON.stringify(payload || DEFAULT_RPC_PAYLOAD);

    const options = {
      hostname: host || '127.0.0.1',
      port: port,
      path: rpcPath,
      method: 'POST',
      rejectUnauthorized: false,
      timeout: 2000,
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'X-Codeium-Csrf-Token': csrfToken || '',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const req = client.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) { reject(e); }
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

function requestService(host, port, csrfToken, rpcPath, preferHttps = true, payload = null) {
  return requestRpc(host, port, csrfToken, rpcPath, preferHttps, payload).catch((err) => {
    // 若伺服器已完成 TLS/HTTP 握手並回傳 HTTP 狀態碼錯誤（如 401/404/400），
    // 說明該協定已握手成功，不可切換協定。對 Go TLS 監聽端口發送明文 HTTP 會觸發終端握手錯誤。
    if (err.message && err.message.startsWith('HTTP ')) {
      throw err;
    }
    return requestRpc(host, port, csrfToken, rpcPath, !preferHttps, payload);
  });
}

export function requestUserStatus(port, csrfToken, host = '127.0.0.1', preferHttps = true) {
  return requestService(host, port, csrfToken, '/exa.language_server_pb.LanguageServerService/GetUserStatus', preferHttps);
}

/**
 * Sends a request to retrieve the weekly quota summary from the language server.
 * @param {number} port - The port number of the active language server.
 * @param {string} csrfToken - The CSRF token for request authentication.
 * @param {string} [host='127.0.0.1'] - The host of the active language server.
 * @param {boolean} [preferHttps=true] - Whether to try HTTPS first before falling back to HTTP.
 * @returns {Promise<object>} A promise resolving to the parsed response JSON object.
 */
export function requestQuotaSummary(port, csrfToken, host = '127.0.0.1', preferHttps = true) {
  return requestService(host, port, csrfToken, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', preferHttps);
}

/**
 * Requests the full available models catalog including checkpointer token limits.
 * @param {number} port - The port number of the active language server.
 * @param {string} csrfToken - The CSRF token for request authentication.
 * @param {string} [host='127.0.0.1'] - The host of the active language server.
 * @param {boolean} [preferHttps=true] - Whether to try HTTPS first before falling back to HTTP.
 * @returns {Promise<object>} A promise resolving to the GetAvailableModels response.
 */
export function requestAvailableModels(port, csrfToken, host = '127.0.0.1', preferHttps = true) {
  return requestService(host, port, csrfToken, '/exa.language_server_pb.LanguageServerService/GetAvailableModels', preferHttps);
}

/**
 * Requests trajectory generator metadata from an offset to inspect runtime context limits.
 * @param {number} port - The port number of the active language server.
 * @param {string} csrfToken - The CSRF token for request authentication.
 * @param {string} cascadeId - The conversation / trajectory ID.
 * @param {number} [offset=0] - The generatorMetadataOffset cursor.
 * @param {string} [host='127.0.0.1'] - The host of the active language server.
 * @param {boolean} [preferHttps=true] - Whether to try HTTPS first before falling back to HTTP.
 * @returns {Promise<object>} A promise resolving to the GetCascadeTrajectoryGeneratorMetadata response.
 */
export function requestTrajectoryGeneratorMetadata(port, csrfToken, cascadeId, offset = 0, host = '127.0.0.1', preferHttps = true) {
  return requestService(
    host,
    port,
    csrfToken,
    '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata',
    preferHttps,
    {
      cascadeId,
      generatorMetadataOffset: Math.max(0, Number(offset) || 0),
      includeMessages: false
    }
  );
}

function addLimitIndexEntry(index, key, entry, isPrimary) {
  if (!key) return;
  const existing = index[key];
  if (isPrimary) {
    index[key] = { ...entry, source: 'primary' };
    return;
  }
  if (!existing) {
    index[key] = { ...entry, source: 'displayName' };
    return;
  }
  if (existing.source === 'primary') {
    return;
  }
  if (existing.ambiguous || (existing.limit && entry.limit && existing.limit !== entry.limit)) {
    index[key] = { ...existing, limit: 0, ambiguous: true, source: 'displayName' };
  }
}

/**
 * Parses per-model compaction limits and physical window sizes from GetAvailableModels.
 * Indexes by normalized slug, model enum, and unambiguous displayName so meta.model.id
 * (which agy populates with displayName) and slugs both resolve cleanly.
 * @param {object} availableModelsResponse - Parsed response from GetAvailableModels.
 * @returns {Record<string, {limit: number, maxTokens: number, slug: string, displayName: string, model: string, ambiguous?: boolean}>}
 */
export function parseModelLimits(availableModelsResponse) {
  const index = {};
  if (!availableModelsResponse || typeof availableModelsResponse !== 'object') return index;
  const modelsMap = availableModelsResponse.response?.models || availableModelsResponse.models;
  if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) return index;

  for (const [slug, modelObj] of Object.entries(modelsMap)) {
    if (!modelObj || typeof modelObj !== 'object') continue;
    const maxTokens = Number(modelObj.maxTokens || 0);
    const exps = modelObj.modelExperiments?.experiments;
    const cpRaw = exps?.CASCADE_USE_EXPERIMENT_CHECKPOINTER?.stringValue;
    let limit = 0;
    if (typeof cpRaw === 'string' && cpRaw.trim()) {
      try {
        const parsed = JSON.parse(cpRaw);
        if (parsed && parsed.enabled !== false) {
          const parsedLimit = Number(parsed.max_token_limit);
          if (!isNaN(parsedLimit) && parsedLimit > 0) {
            limit = parsedLimit;
          }
        }
      } catch (_) {}
    }

    if (limit <= 0 && maxTokens <= 0) continue;

    const displayName = typeof modelObj.displayName === 'string' ? modelObj.displayName.trim() : '';
    const modelEnum = typeof modelObj.model === 'string' ? modelObj.model.trim() : '';
    const entry = {
      limit,
      maxTokens: maxTokens > 0 ? maxTokens : 0,
      slug,
      displayName,
      model: modelEnum
    };

    const normSlug = normalizeModelName(slug);
    const normEnum = normalizeModelName(modelEnum);
    const normDisplay = normalizeModelName(displayName);

    addLimitIndexEntry(index, normSlug, entry, true);
    if (normEnum && normEnum !== normSlug) {
      addLimitIndexEntry(index, normEnum, entry, true);
    }
    if (normDisplay && normDisplay !== normSlug && normDisplay !== normEnum) {
      addLimitIndexEntry(index, normDisplay, entry, false);
    }
  }

  return index;
}

/**
 * Extracts the latest runtime maxContextTokens and model identifiers from generatorMetadata.
 * @param {object} genMetaResponse - Parsed response from GetCascadeTrajectoryGeneratorMetadata.
 * @returns {{maxContextTokens: number, modelDisplayName: string, model: string, count: number}}
 */
export function extractRuntimeGeneratorContext(genMetaResponse) {
  const detail = extractDetailedRuntimeContext(genMetaResponse);
  return {
    maxContextTokens: detail.maxContextTokens,
    modelDisplayName: detail.modelDisplayName,
    model: detail.model,
    count: detail.count
  };
}

/**
 * Extracts weekly quota buckets from a RetrieveUserQuotaSummary response.
 * @param {object} summaryResponse - The parsed JSON response object from the language server.
 * @returns {Object<string, {remaining_percentage: number, reset_time?: string, refreshes_in?: string}>} Map of weekly pool remaining quota, reset time, and formatted refresh countdown.
 */
export function parseWeeklyBuckets(summaryResponse) {
  const weekly = {};
  if (!summaryResponse) return weekly;
  const resObj = summaryResponse.response || summaryResponse;
  if (!resObj.groups) return weekly;
  for (const group of resObj.groups) {
    if (!group.buckets) continue;
    for (const bucket of group.buckets) {
      const windowVal = (bucket.window || bucket.windowVal || '').toLowerCase();
      const bucketId = bucket.bucketId || '';
      if (!bucketId) continue;
      const lowerId = bucketId.toLowerCase();
      const isShortTermSuffix = /-(5h|3h|hourly|shortterm)$/i.test(bucketId);
      const isWeekly = windowVal === 'weekly' || (!windowVal && (lowerId.endsWith('-weekly') || ((lowerId.includes('argon') || lowerId.endsWith('-wtu')) && !isShortTermSuffix)));
      if (!isWeekly) continue;
      const pool = bucketId.replace(/-weekly$/, '');

      let fraction = 1;
      const remainingField = bucket.remainingFraction !== undefined ? bucket.remainingFraction : bucket.remaining;
      if (remainingField !== undefined && remainingField !== null) {
        fraction = parseFloat(remainingField);
      } else if (bucket.resetTime || bucket.reset) {
        fraction = 0;
      }

      const remainingNum = fraction > 1 ? fraction : fraction * 100;
      const remaining = Math.max(0, Math.min(100, remainingNum));

      const entry = {
        remaining_percentage: remaining,
        window: 'weekly'
      };

      const resetTime = bucket.resetTime || bucket.reset;
      if (parsePositiveResetMs(resetTime) > 0) {
        entry.reset_time = resetTime;
        entry.refreshes_in = formatResetTime(resetTime);
      }

      if (!weekly[pool] || entry.remaining_percentage < weekly[pool].remaining_percentage) {
        weekly[pool] = entry;
      }
    }
  }
  return weekly;
}

/**
 * Extracts short-term (5h / 3h / hourly) quota buckets from a RetrieveUserQuotaSummary response.
 * @param {object} summaryResponse - The parsed JSON response object from the language server.
 * @returns {Object<string, {remaining_percentage: number, reset_time?: string, refreshes_in?: string}>} Map of short-term pool remaining quota, reset time, and formatted refresh countdown.
 */
export function parseShortTermBuckets(summaryResponse) {
  const shortTerm = {};
  if (!summaryResponse) return shortTerm;
  const resObj = summaryResponse.response || summaryResponse;
  if (!resObj.groups) return shortTerm;
  for (const group of resObj.groups) {
    if (!group.buckets) continue;
    for (const bucket of group.buckets) {
      const windowVal = (bucket.window || bucket.windowVal || '').toLowerCase();
      const bucketId = bucket.bucketId || '';
      if (!bucketId) continue;
      const lowerId = bucketId.toLowerCase();
      const isShortTermSuffix = /-(5h|3h|hourly|shortterm)$/i.test(bucketId);
      const isWeekly = windowVal === 'weekly' || (!windowVal && (lowerId.endsWith('-weekly') || ((lowerId.includes('argon') || lowerId.endsWith('-wtu')) && !isShortTermSuffix)));
      if (isWeekly) continue;
      const pool = bucketId.replace(/-(5h|3h|hourly|shortterm)$/, '');

      let fraction = 1;
      const remainingField = bucket.remainingFraction !== undefined ? bucket.remainingFraction : bucket.remaining;
      if (remainingField !== undefined && remainingField !== null) {
        fraction = parseFloat(remainingField);
      } else if (bucket.resetTime || bucket.reset) {
        fraction = 0;
      }

      const remainingNum = fraction > 1 ? fraction : fraction * 100;
      const remaining = Math.max(0, Math.min(100, remainingNum));

      const entry = {
        remaining_percentage: remaining
      };

      const resetTime = bucket.resetTime || bucket.reset;
      if (parsePositiveResetMs(resetTime) > 0) {
        entry.reset_time = resetTime;
        entry.refreshes_in = formatResetTime(resetTime);
      }

      if (!shortTerm[pool] || entry.remaining_percentage < shortTerm[pool].remaining_percentage) {
        shortTerm[pool] = entry;
      }
    }
  }
  return shortTerm;
}

export function persistRuntimeContextToCtxFile(ctxCachePath, runtimeContext) {
  if (!ctxCachePath || !runtimeContext) return;
  const hasMaxCtx = typeof runtimeContext.maxContextTokens === 'number' && runtimeContext.maxContextTokens > 0;
  const hasRuntimeModel = Boolean(
    (typeof runtimeContext.modelDisplayName === 'string' && runtimeContext.modelDisplayName.trim()) ||
    (typeof runtimeContext.model === 'string' && runtimeContext.model.trim())
  );
  const hasRuntimeUsage = hasPromptInputUsage(runtimeContext.usage);
  const hasOffset = typeof runtimeContext.nextOffset === 'number' && runtimeContext.nextOffset > 0;
  const hasTitleUpdate = runtimeContext.conversationTitleFetched === true;
  if (!hasMaxCtx && !hasRuntimeModel && !hasRuntimeUsage && !hasOffset && !hasTitleUpdate) return;

  const existing = readJsonSafeSync(ctxCachePath) || {};
  const merged = { ...existing };
  let changed = false;

  if (hasMaxCtx && existing.runtime_max_context_tokens !== runtimeContext.maxContextTokens) {
    merged.runtime_max_context_tokens = runtimeContext.maxContextTokens;
    changed = true;
  }
  if (hasMaxCtx || hasRuntimeModel) {
    const nextDisplayName = runtimeContext.modelDisplayName || merged.runtime_model_display_name || '';
    const nextModelEnum = runtimeContext.model || merged.runtime_model_enum || '';
    const nextModelKey = normalizeModelName(runtimeContext.modelDisplayName || runtimeContext.model || '') || merged.runtime_model_key || '';
    if (
      nextDisplayName !== (existing.runtime_model_display_name || '') ||
      nextModelEnum !== (existing.runtime_model_enum || '') ||
      nextModelKey !== (existing.runtime_model_key || '')
    ) {
      merged.runtime_model_display_name = nextDisplayName;
      merged.runtime_model_enum = nextModelEnum;
      merged.runtime_model_key = nextModelKey;
      changed = true;
    }
  }
  if (hasRuntimeUsage) {
    const nextUsage = normalizeRawUsageFields(runtimeContext.usage);
    const nextEventTs = Number(runtimeContext.usageEventTimestampMs || 0) || 0;
    const usageChanged = Boolean(nextUsage && !isSameUsageSnapshot(existing.runtime_usage, nextUsage));
    if (nextUsage && (usageChanged || !existing.runtime_usage_updated_at)) {
      merged.runtime_usage = nextUsage;
      merged.runtime_usage_updated_at = Date.now();
      changed = true;
    }
    if (nextUsage) {
      if (nextEventTs > 0 && existing.runtime_usage_event_at !== nextEventTs) {
        merged.runtime_usage_event_at = nextEventTs;
        changed = true;
      } else if (usageChanged && nextEventTs === 0 && existing.runtime_usage_event_at !== undefined) {
        delete merged.runtime_usage_event_at;
        changed = true;
      }
    }
  }
  if (hasOffset && runtimeContext.nextOffset > Number(existing.generator_metadata_offset || 0)) {
    merged.generator_metadata_offset = runtimeContext.nextOffset;
    changed = true;
  }
  const prevCumulative = normalizeCumulativeUsage(existing.runtime_cumulative_usage);
  const normCumulative = normalizeCumulativeUsage(runtimeContext.cumulativeUsage);
  const prevCumPrompt = prevCumulative
    ? (prevCumulative.inputTokens + prevCumulative.cacheReadTokens + prevCumulative.cacheCreationTokens)
    : 0;
  const normCumPrompt = normCumulative
    ? (normCumulative.inputTokens + normCumulative.cacheReadTokens + normCumulative.cacheCreationTokens)
    : 0;
  const isCumulativeRegression = Boolean(
    normCumulative &&
    prevCumulative &&
    (
      normCumulative.turnCount < prevCumulative.turnCount ||
      (normCumulative.turnCount === prevCumulative.turnCount && normCumPrompt < prevCumPrompt)
    )
  );
  const prevSettledCount = Number(existing.runtime_cumulative_settled_count || 0) || 0;
  if (
    !isCumulativeRegression &&
    typeof runtimeContext.settledCount === 'number' &&
    runtimeContext.settledCount >= prevSettledCount &&
    runtimeContext.nextOffset > 0
  ) {
    if (existing.runtime_cumulative_settled_count !== runtimeContext.settledCount) {
      merged.runtime_cumulative_settled_count = runtimeContext.settledCount;
      changed = true;
    }
    const normSettled = normalizeCumulativeUsage(runtimeContext.settledCumulativeUsage);
    if (normSettled) {
      const prevSettled = normalizeCumulativeUsage(existing.runtime_cumulative_settled_usage);
      const prevSettledPrompt = prevSettled
        ? (prevSettled.inputTokens + prevSettled.cacheReadTokens + prevSettled.cacheCreationTokens)
        : 0;
      const normSettledPrompt = normSettled.inputTokens + normSettled.cacheReadTokens + normSettled.cacheCreationTokens;
      const isSettledRegression = Boolean(
        prevSettled &&
        (
          normSettled.turnCount < prevSettled.turnCount ||
          (normSettled.turnCount === prevSettled.turnCount && normSettledPrompt < prevSettledPrompt)
        )
      );
      if (
        !isSettledRegression &&
        (
          !prevSettled ||
          !isSameUsageSnapshot(prevSettled, normSettled) ||
          prevSettled.turnCount !== normSettled.turnCount
        )
      ) {
        merged.runtime_cumulative_settled_usage = normSettled;
        changed = true;
      }
    }
  }
  if (normCumulative && !isCumulativeRegression) {
    if (
      !prevCumulative ||
      !isSameUsageSnapshot(prevCumulative, normCumulative) ||
      prevCumulative.turnCount !== normCumulative.turnCount
    ) {
      merged.runtime_cumulative_usage = normCumulative;
      changed = true;
    }
  }
  if (hasTitleUpdate) {
    const cleanTitle = sanitizeConversationTitle(runtimeContext.conversationTitle);
    const prevTitleTs = Number(existing.conversation_title_updated_at || 0) || 0;
    const nowMs = Date.now();
    if (cleanTitle) {
      if (cleanTitle !== (existing.conversation_title || '') || !prevTitleTs || (nowMs - prevTitleTs) >= 15000) {
        merged.conversation_title = cleanTitle;
        merged.conversation_title_updated_at = nowMs;
        changed = true;
      }
    } else if (existing.conversation_title) {
      delete merged.conversation_title;
      merged.conversation_title_updated_at = nowMs;
      changed = true;
    }
  }
  if (!changed) return;
  writeFileSyncAndVerifyNoBOM(ctxCachePath, JSON.stringify(merged));
}

async function fetchTrajectoryGeneratorContextAsync(port, csrfToken, host, preferHttps, conversationId, ctxCachePath) {
  const existingCtx = readJsonSafeSync(ctxCachePath);
  const prevOffset = Math.max(0, Number(existingCtx?.generator_metadata_offset || 0) || 0);
  const rawSettledCount = existingCtx?.runtime_cumulative_settled_count;
  const canResumeCumulative =
    Number.isInteger(rawSettledCount) &&
    rawSettledCount >= 0 &&
    rawSettledCount === Math.max(0, prevOffset - 1);
  const startOffset = canResumeCumulative ? rawSettledCount : 0;
  const initialSettledCount = canResumeCumulative ? rawSettledCount : 0;
  const initialSettledCumulative = canResumeCumulative ? (existingCtx?.runtime_cumulative_settled_usage || null) : null;
  const paged = await fetchPaginatedTrajectoryMetadataAsync({
    port,
    csrfToken,
    host,
    preferHttps,
    conversationId,
    startOffset,
    initialSettledCount,
    initialSettledCumulative,
    requestFn: requestTrajectoryGeneratorMetadata
  });

  const best = paged.telemetry || { maxContextTokens: 0, modelDisplayName: '', model: '', usage: null, usageEventTimestampMs: 0 };
  if (
    best.maxContextTokens <= 0 &&
    !best.modelDisplayName &&
    !best.model &&
    !hasPromptInputUsage(best.usage) &&
    !paged.cumulativeUsage &&
    paged.nextOffset <= prevOffset
  ) {
    return null;
  }
  return {
    maxContextTokens: best.maxContextTokens || 0,
    modelDisplayName: best.modelDisplayName || '',
    model: best.model || '',
    usage: best.usage || null,
    usageEventTimestampMs: Number(best.usageEventTimestampMs || 0) || 0,
    nextOffset: paged.nextOffset,
    settledCount: paged.settledCount,
    settledCumulativeUsage: paged.settledCumulativeUsage || null,
    cumulativeUsage: paged.cumulativeUsage || null
  };
}

export async function fetchLiveQuotaCache(options = {}) {
  const allModels = {};
  const weekly = {};
  const shortTerm = {};
  const modelPools = {};
  let modelLimits = {};
  let modelLimitsUpdatedAt = 0;
  let runtimeContext = null;
  let accountEmail = '';
  let planTierName = '';
  let planStatusData = {};

  const processStatusAndSummary = (response, summaryResponse) => {
    const userStatus = response?.userStatus || {};
    if (userStatus.email) accountEmail = userStatus.email;
    if (userStatus.userTier?.name) planTierName = userStatus.userTier.name;
    if (userStatus.planStatus) planStatusData = userStatus.planStatus;

    const parsedModels = parseUserStatusModels(userStatus);
    for (const [normKey, entry] of Object.entries(parsedModels)) {
      if (!allModels[normKey] || entry.remaining_percentage < allModels[normKey].remaining_percentage) {
        allModels[normKey] = entry;
      }
    }

    if (summaryResponse) {
      const weeklyBuckets = parseWeeklyBuckets(summaryResponse);
      for (const pool of Object.keys(weeklyBuckets)) {
        if (!weekly[pool] || weeklyBuckets[pool].remaining_percentage < weekly[pool].remaining_percentage) {
          weekly[pool] = weeklyBuckets[pool];
        }
      }
      const shortTermBuckets = parseShortTermBuckets(summaryResponse);
      for (const pool of Object.keys(shortTermBuckets)) {
        if (!shortTerm[pool] || shortTermBuckets[pool].remaining_percentage < shortTerm[pool].remaining_percentage) {
          shortTerm[pool] = shortTermBuckets[pool];
        }
      }
      const parsedPools = sanitizeModelPools(parseModelPools(summaryResponse));
      Object.assign(modelPools, parsedPools);
    }

    const inferredPools = inferModelPoolsFromModels(allModels, shortTerm, modelPools);
    for (const [k, pool] of Object.entries(inferredPools)) {
      if (!modelPools[k]) {
        modelPools[k] = pool;
      }
    }
  };

  // 1. 收集多來源 LS 候選端點（環境變數直連 → ~/.gemini/tmp 快取 → CLI/App plugin_data ls_env.json），逐一容錯嘗試
  const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const envLsAddr = typeof process.env.ANTIGRAVITY_LS_ADDRESS === 'string' ? process.env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  const envCsrfToken = typeof process.env.ANTIGRAVITY_CSRF_TOKEN === 'string' ? process.env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  const envCachePath = join(getTmpDir(), 'antigravity_ls_env.json');

  const candidates = [];
  const seenKeys = new Set();
  const pushCandidate = (lsAddress, csrfToken, preferHttps = false, fromTmpCache = false, isAppOnly = false) => {
    const addr = typeof lsAddress === 'string' ? lsAddress.trim() : '';
    const token = typeof csrfToken === 'string' ? csrfToken.trim() : '';
    if (!addr) return;
    const key = `${addr}|${token}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push({ lsAddr: addr, csrfToken: token, preferHttps: Boolean(preferHttps), fromTmpCache, isAppOnly: Boolean(isAppOnly) });
  };

  if (envLsAddr && envCsrfToken) {
    // 將有效的直連位址與 Token 持久化，供後續未獲取環境變數的 Hook 子進程共用
    try {
      writeFileSyncAndVerifyNoBOM(envCachePath, JSON.stringify({
        ls_address: envLsAddr,
        csrf_token: envCsrfToken,
        prefer_https: false,
        updatedAt: Date.now()
      }, null, 2));
    } catch (_) {}
    pushCandidate(envLsAddr, envCsrfToken, false, false, false);
  }

  const savedEnv = readJsonSafeSync(envCachePath);
  if (savedEnv && typeof savedEnv === 'object') {
    const tmpAddr = typeof savedEnv.ls_address === 'string' ? savedEnv.ls_address.trim() : '';
    const tmpTok = typeof savedEnv.csrf_token === 'string' ? savedEnv.csrf_token.trim() : '';
    if (tmpAddr && (tmpTok || envCsrfToken)) {
      pushCandidate(tmpAddr, tmpTok || envCsrfToken, savedEnv.prefer_https, true, false);
    } else if (envLsAddr && !envCsrfToken && tmpTok) {
      pushCandidate(envLsAddr, tmpTok, savedEnv.prefer_https, false, false);
    }
  }

  const [cliDaemonCandidates, appDaemonCandidates] = await Promise.all([
    discoverDaemonCandidatesAsync(join(homeDir, '.gemini', 'antigravity-cli', 'daemon'), {
      source: 'cli_daemon',
      isAppOnly: false
    }),
    discoverDaemonCandidatesAsync(join(homeDir, '.gemini', 'antigravity', 'daemon'), {
      source: 'app_daemon',
      isAppOnly: true
    })
  ]);

  for (const dc of cliDaemonCandidates) {
    pushCandidate(dc.lsAddr, dc.csrfToken, dc.preferHttps, false, false);
  }

  const cliPluginLsEnvPath = join(homeDir, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline', 'ls_env.json');
  const appPluginLsEnvPath = join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline', 'ls_env.json');
  const pushPluginLsEnv = (fallbackEnvPath, isAppOnly) => {
    const pluginSaved = readJsonSafeSync(fallbackEnvPath);
    if (!pluginSaved || typeof pluginSaved !== 'object') return;
    const candAddr = typeof pluginSaved.ls_address === 'string' ? pluginSaved.ls_address.trim() : '';
    const candToken = typeof pluginSaved.csrf_token === 'string' ? pluginSaved.csrf_token.trim() : '';
    if (candAddr && (candToken || envCsrfToken)) {
      pushCandidate(candAddr, candToken || envCsrfToken, pluginSaved.prefer_https, false, isAppOnly);
    }
    if (envLsAddr && !envCsrfToken && candToken) {
      pushCandidate(envLsAddr, candToken, pluginSaved.prefer_https, false, isAppOnly);
    }
  };

  pushPluginLsEnv(cliPluginLsEnvPath, false);
  for (const dc of appDaemonCandidates) {
    pushCandidate(dc.lsAddr, dc.csrfToken, dc.preferHttps, false, true);
  }
  pushPluginLsEnv(appPluginLsEnvPath, true);
  if (envLsAddr && candidates.length === 0) {
    pushCandidate(envLsAddr, envCsrfToken, false, false, false);
  }

  const convId = sanitizeConversationId(options?.conversationId || process.env.STATUSLINE_CONVERSATION_ID || '');
  const ctxCachePath = (convId && convId !== 'default') ? join(getTmpDir(), `ctx_${convId}.json`) : '';
  const includeConversationTitle = options?.includeConversationTitle ?? (process.env.STATUSLINE_FETCH_CONV_TITLE === '1');
  const attemptedConvKeys = new Set();
  let convRpcSucceeded = false;
  let fetchedTitle = '';

  for (const cand of candidates) {
    try {
      const { host, port } = parseHostPort(cand.lsAddr);
      if (isNaN(port) || port <= 0 || !host) continue;

      const candKey = `${cand.lsAddr}|${cand.csrfToken}`;
      const shouldQueryCtx = Boolean(ctxCachePath && !cand.isAppOnly);
      const shouldQueryConv = Boolean(includeConversationTitle && convId && convId !== 'default' && !fetchedTitle && !cand.isAppOnly);
      if (shouldQueryConv) {
        attemptedConvKeys.add(candKey);
      }

      // 併行請求 GetUserStatus、RetrieveUserQuotaSummary、GetAvailableModels、對話執行期 metadata 與對話標題以縮短延遲
      const [response, summaryResponse, availableModelsResponse, genCtx, convRes] = await Promise.all([
        requestUserStatus(port, cand.csrfToken, host, cand.preferHttps).catch(() => null),
        requestQuotaSummary(port, cand.csrfToken, host, cand.preferHttps).catch(() => null),
        requestAvailableModels(port, cand.csrfToken, host, cand.preferHttps).catch(() => null),
        shouldQueryCtx
          ? fetchTrajectoryGeneratorContextAsync(port, cand.csrfToken, host, cand.preferHttps, convId, ctxCachePath).catch(() => null)
          : Promise.resolve(null),
        shouldQueryConv
          ? requestConversation(port, cand.csrfToken, convId, host, cand.preferHttps).catch(() => null)
          : Promise.resolve(null)
      ]);
      if (!response && !summaryResponse && !availableModelsResponse && !genCtx && !convRes) {
        // 僅在五個請求全數失敗且端點來自 tmp 快取檔時，才清除過期的 antigravity_ls_env.json
        if (cand.fromTmpCache) {
          try { unlinkSync(envCachePath); } catch (_) {}
        }
        continue;
      }

      if (response || summaryResponse) {
        processStatusAndSummary(response, summaryResponse);
      }
      if (availableModelsResponse) {
        modelLimits = parseModelLimits(availableModelsResponse);
        if (Object.keys(modelLimits).length > 0) {
          modelLimitsUpdatedAt = Date.now();
        }
      }
      if (genCtx) {
        runtimeContext = genCtx;
      }
      if (convRes) {
        convRpcSucceeded = true;
        const t = extractConversationTitle(convRes);
        if (t) fetchedTitle = t;
      }
      break;
    } catch (_) {
      if (cand.fromTmpCache) {
        try { unlinkSync(envCachePath); } catch (_) {}
      }
    }
  }

  // 若主候選 LS 已連線但尚未取得非空對話標題，向其餘尚未嘗試之同產品合法候選 LS 補查 GetConversation
  if (includeConversationTitle && convId && convId !== 'default' && !fetchedTitle) {
    for (const cand of candidates) {
      if (cand.isAppOnly) continue;
      const candKey = `${cand.lsAddr}|${cand.csrfToken}`;
      if (attemptedConvKeys.has(candKey)) continue;
      const { host, port } = parseHostPort(cand.lsAddr);
      if (isNaN(port) || port <= 0 || !host) continue;
      const convRes = await requestConversation(port, cand.csrfToken, convId, host, cand.preferHttps).catch(() => null);
      if (convRes) {
        convRpcSucceeded = true;
        const t = extractConversationTitle(convRes);
        if (t) {
          fetchedTitle = t;
          break;
        }
      }
    }
  }

  if (convRpcSucceeded) {
    runtimeContext = {
      ...(runtimeContext || {}),
      conversationTitleFetched: true,
      conversationTitle: fetchedTitle
    };
  }

  const cleanModelPools = sanitizeModelPools(modelPools, { models: allModels, modelLimits });

  if (
    Boolean(accountEmail) ||
    Object.keys(allModels).length > 0 ||
    Object.keys(weekly).length > 0 ||
    Object.keys(shortTerm).length > 0 ||
    Object.keys(cleanModelPools).length > 0 ||
    Object.keys(modelLimits).length > 0 ||
    runtimeContext
  ) {
    const now = Date.now();
    const result = {
      models: allModels,
      weekly,
      shortTerm,
      modelPools: cleanModelPools,
      modelLimits,
      ...(modelLimitsUpdatedAt > 0 ? { modelLimitsUpdatedAt } : {}),
      updatedAt: now,
      lsUpdatedAt: now,
      email: accountEmail,
      planTier: planTierName,
      planStatus: planStatusData
    };
    if (runtimeContext) {
      Object.defineProperty(result, '_runtimeContext', {
        value: runtimeContext,
        enumerable: false
      });
    }
    return result;
  }
  return null;
}

async function main() {
  try {
    const convId = sanitizeConversationId(process.env.STATUSLINE_CONVERSATION_ID || '');
    const cache = await fetchLiveQuotaCache({ conversationId: convId });
    if (cache) {
      const tmpDir = getTmpDir();
      if (cache._runtimeContext && convId && convId !== 'default') {
        try {
          persistRuntimeContextToCtxFile(join(tmpDir, `ctx_${convId}.json`), cache._runtimeContext);
        } catch (_) {}
      }

      const hasCacheData =
        Boolean(cache.email) ||
        Object.keys(cache.models || {}).length > 0 ||
        Object.keys(cache.weekly || {}).length > 0 ||
        Object.keys(cache.shortTerm || {}).length > 0 ||
        Object.keys(cache.modelLimits || {}).length > 0;
      if (hasCacheData) {
        const cacheFilePath = join(tmpDir, 'real_quota_cache.json');
        const prev = readJsonSafeSync(cacheFilePath);
        const finalCache = mergeQuotaCacheSnapshots(prev, cache);
        writeFileSyncAndVerifyNoBOM(cacheFilePath, JSON.stringify(finalCache, null, 2));
      }
    }
  } catch (_) {}
}

// only auto-run when executed directly, not when imported by tests
if (isDirectExecution(import.meta.url, { treatEmptyArgv1AsDirect: true })) {
  main();
}
