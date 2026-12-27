import { promises as fs } from 'fs';
import { spawn } from 'child_process';
import { join } from 'path';
import os from 'os';
import { readJsonSafeAsync } from '../core/fs-utils.mjs';
import { isDifferentAccount, normalizeModelName } from '../core/normalize.mjs';
import { formatResetTime, formatSecondsToCountdown } from './time-format.mjs';

export const EXPIRED_RESET_GRACE_MS = 60 * 1000;

function matchBrandPoolFromKey(normKey) {
  if (!normKey) return '';
  if (
    normKey.includes('claude') ||
    normKey.includes('gpt') ||
    normKey.includes('chatgpt') ||
    normKey.includes('openai') ||
    normKey.includes('anthropic')
  ) {
    return '3p';
  }
  if (normKey.includes('gemini') || normKey.includes('google')) {
    return 'gemini';
  }
  return '';
}

function getPoolBrand(poolName) {
  const normPool = normalizeModelName(poolName);
  if (!normPool) return '';
  if (normPool === '3p' || normPool === 'gemini') return normPool;
  return matchBrandPoolFromKey(normPool);
}

function isBrandConflictingWithPool(brand, poolName) {
  if (!brand) return false;
  const poolBrand = getPoolBrand(poolName);
  return Boolean(poolBrand && poolBrand !== brand);
}

function isCrossBrandPoolConflict(rawKey, poolName) {
  const normKey = normalizeModelName(rawKey);
  const keyBrand = matchBrandPoolFromKey(normKey);
  return isBrandConflictingWithPool(keyBrand, poolName);
}

function isConflictingInferredPool(rawKey, poolName, entryName = '') {
  const normKey = normalizeModelName(rawKey);
  const normEntry = normalizeModelName(entryName);
  const keyBrand = matchBrandPoolFromKey(normKey) || matchBrandPoolFromKey(normEntry);
  if (!keyBrand) return false;
  const normPool = normalizeModelName(poolName);
  if (!normPool) return true;
  if (isBrandConflictingWithPool(keyBrand, normPool)) return true;
  if (normPool === keyBrand) return false;
  if (keyBrand === 'gemini' && getPoolBrand(normPool) === 'gemini') return false;
  if (normPool.length >= 3 && (normKey.includes(normPool) || normEntry.includes(normPool))) return false;
  return true;
}

function resolveModelBrandFromCandidates(candidates, cache = null) {
  for (const key of candidates) {
    const brand = matchBrandPoolFromKey(key);
    if (brand) return brand;
  }
  if (cache?.modelLimits && typeof cache.modelLimits === 'object' && !Array.isArray(cache.modelLimits)) {
    for (const key of candidates) {
      const entry = cache.modelLimits[key];
      if (!entry || typeof entry !== 'object') continue;
      for (const field of [entry.slug, entry.model, entry.displayName]) {
        if (typeof field !== 'string' || !field.trim()) continue;
        const limitBrand = matchBrandPoolFromKey(normalizeModelName(field));
        if (limitBrand) return limitBrand;
      }
    }
  }
  if (cache?.models && typeof cache.models === 'object' && !Array.isArray(cache.models)) {
    for (const key of candidates) {
      const entry = cache.models[key];
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.name === 'string' && entry.name.trim()) {
        const modelBrand = matchBrandPoolFromKey(normalizeModelName(entry.name));
        if (modelBrand) return modelBrand;
      }
    }
  }
  return '';
}

function resolveKnownPoolForKey(normKey, knownPools) {
  if (!normKey || !knownPools || typeof knownPools !== 'object' || Array.isArray(knownPools)) return '';
  const exact = knownPools[normKey];
  if (typeof exact === 'string' && exact && !isCrossBrandPoolConflict(normKey, exact)) {
    return exact;
  }
  let bestPool = '';
  let bestLen = 0;
  for (const [knownKey, knownPool] of Object.entries(knownPools)) {
    if (typeof knownPool !== 'string' || !knownPool || knownKey.length < 4) continue;
    if (isCrossBrandPoolConflict(knownKey, knownPool) || isCrossBrandPoolConflict(normKey, knownPool)) continue;
    if (normKey.includes(knownKey) && knownKey.length > bestLen) {
      bestLen = knownKey.length;
      bestPool = knownPool;
    }
  }
  return bestPool;
}

/**
 * 過濾 modelPools 中明顯跨品牌矛盾的污染條目（例如 claude* -> gemini 或 gemini* -> 3p）；
 * 若提供快取目錄（modelLimits / models），亦一併辨識並清除跨品牌污染之佔位模型鍵。
 * @param {object|null|undefined} modelPools
 * @param {object|null} [cache=null]
 * @returns {Record<string, string>}
 */
export function sanitizeModelPools(modelPools, cache = null) {
  const clean = {};
  if (!modelPools || typeof modelPools !== 'object' || Array.isArray(modelPools)) return clean;
  for (const [key, pool] of Object.entries(modelPools)) {
    if (!key || typeof pool !== 'string' || !pool) continue;
    const normKey = normalizeModelName(key);
    if (isCrossBrandPoolConflict(normKey, pool)) continue;
    if (cache) {
      const resolvedBrand = resolveModelBrandFromCandidates([normKey], cache);
      if (isBrandConflictingWithPool(resolvedBrand, pool)) continue;
    }
    clean[key] = pool;
  }
  return clean;
}

/**
 * 自既有配額桶映射表中移除「已過期且不存在於新傳入快照」的幽靈池條目。
 * @param {object|null|undefined} prevBuckets
 * @param {object|null|undefined} incomingBuckets
 * @param {number} [nowMs=Date.now()]
 * @returns {object}
 */
export function pruneExpiredMissingPools(prevBuckets, incomingBuckets, nowMs = Date.now()) {
  if (!prevBuckets || typeof prevBuckets !== 'object' || Array.isArray(prevBuckets)) return {};
  if (!incomingBuckets || typeof incomingBuckets !== 'object' || Object.keys(incomingBuckets).length === 0) {
    return prevBuckets;
  }
  const filtered = {};
  for (const [pool, entry] of Object.entries(prevBuckets)) {
    if (!entry || typeof entry !== 'object') continue;
    const resetMs = parsePositiveResetMs(entry.reset_time);
    if (incomingBuckets[pool] || !(resetMs > 0 && resetMs <= nowMs)) {
      filtered[pool] = entry;
    }
  }
  return filtered;
}

function isArgonPoolName(poolName) {
  const lower = String(poolName || '').toLowerCase();
  return lower.includes('argon') || lower.endsWith('-wtu');
}

/**
 * 解析 ISO 重置時間戳為正毫秒數；若為無效值或 Unix epoch 零值（<= 0）則回傳 0。
 * @param {unknown} resetTime
 * @returns {number}
 */
export function parsePositiveResetMs(resetTime) {
  if (!resetTime || typeof resetTime !== 'string') return 0;
  const ms = new Date(resetTime).getTime();
  return (!isNaN(ms) && ms > 0) ? ms : 0;
}

function isExpiredBeyondGrace(entry, now = Date.now(), graceMs = EXPIRED_RESET_GRACE_MS) {
  const resetMs = parsePositiveResetMs(entry?.reset_time);
  return resetMs > 0 && (resetMs + graceMs) <= now;
}

function collectModelCandidateKeys(fallbackModel, meta = null) {
  const raw = [
    fallbackModel,
    meta?.model?.id,
    meta?.model?.display_name,
    meta?.model?.name
  ];
  const seen = new Set();
  const keys = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const norm = normalizeModelName(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      keys.push(norm);
    }
  }
  return keys;
}

function resolveBrandFallbackPool(candidates, cache = null) {
  // 第 2–3 層：明確品牌關鍵字、動態模型目錄 (cache.modelLimits) 與模型快照名稱 (cache.models)
  const resolvedBrand = resolveModelBrandFromCandidates(candidates, cache);
  if (resolvedBrand) return resolvedBrand;

  // 第 4 層：無快取冷啟動退讓
  for (const key of candidates) {
    if (
      key.includes('orchestrator') ||
      key.includes('neon') ||
      key.includes('hydrogen') ||
      key.includes('argon') ||
      key.includes('carbon')
    ) {
      return 'gemini';
    }
  }

  return '';
}

/**
 * 解析 RetrieveUserQuotaSummary 群組資訊，建立「標準化模型名稱 -> 配額池」映射表。
 * @param {object} summaryResponse
 * @returns {Record<string, string>}
 */
export function parseModelPools(summaryResponse) {
  const modelPools = {};
  if (!summaryResponse || typeof summaryResponse !== 'object') return modelPools;
  const resObj = summaryResponse.response || summaryResponse;
  if (!Array.isArray(resObj?.groups)) return modelPools;

  for (const group of resObj.groups) {
    if (!group || typeof group !== 'object') continue;
    let pool = '';
    if (Array.isArray(group.buckets)) {
      let weeklyPool = '';
      for (const bucket of group.buckets) {
        const bucketId = typeof bucket?.bucketId === 'string' ? bucket.bucketId.trim() : '';
        if (!bucketId) continue;
        const lowerId = bucketId.toLowerCase();
        if (lowerId.includes('argon') || lowerId.endsWith('-wtu') || lowerId.endsWith('-wtu-weekly')) continue;
        const candidatePool = bucketId.replace(/-(5h|3h|hourly|shortterm|weekly)$/i, '');
        if (!candidatePool || isArgonPoolName(candidatePool)) continue;
        const windowVal = String(bucket.window || bucket.windowVal || '').toLowerCase();
        const isShortTermSuffix = /-(5h|3h|hourly|shortterm)$/i.test(bucketId);
        const isWeekly = windowVal === 'weekly' || (!windowVal && lowerId.endsWith('-weekly') && !isShortTermSuffix);
        if (!isWeekly) {
          pool = candidatePool;
          break;
        }
        if (!weeklyPool) weeklyPool = candidatePool;
      }
      if (!pool) pool = weeklyPool;
    }
    if (!pool) continue;

    if (typeof group.description === 'string') {
      const descMatch = group.description.match(/models\s+within\s+this\s+group\s*:\s*(.+?)(?:\.\s+|\r?\n|$)/i);
      if (descMatch && descMatch[1]) {
        const listText = descMatch[1].replace(/\.\s*$/, '');
        for (const rawName of listText.split(',')) {
          const norm = normalizeModelName(rawName);
          if (norm.length >= 2 && !isCrossBrandPoolConflict(norm, pool)) {
            modelPools[norm] = pool;
          }
        }
      }
    }

    const structuredList = Array.isArray(group.models)
      ? group.models
      : (Array.isArray(group.modelIds) ? group.modelIds : []);
    for (const item of structuredList) {
      const rawCandidates = typeof item === 'string'
        ? [item]
        : (item && typeof item === 'object' ? [item.displayName, item.label, item.name, item.slug, item.model] : []);
      const normCandidates = [];
      for (const raw of rawCandidates) {
        if (typeof raw !== 'string') continue;
        const norm = normalizeModelName(raw);
        if (norm.length >= 2) {
          normCandidates.push(norm);
        }
      }
      const itemBrand = resolveModelBrandFromCandidates(normCandidates);
      if (isBrandConflictingWithPool(itemBrand, pool)) continue;
      for (const norm of normCandidates) {
        if (!isCrossBrandPoolConflict(norm, pool)) {
          modelPools[norm] = pool;
        }
      }
    }
  }

  return modelPools;
}

/**
 * 透過 GetUserStatus 模型快照與 RetrieveUserQuotaSummary 短週期桶之唯一重置時間交叉推斷模型配額池歸屬。
 * @param {object} [models={}]
 * @param {object} [shortTerm={}]
 * @param {object|null} [knownPools=null]
 * @returns {Record<string, string>}
 */
export function inferModelPoolsFromModels(models = {}, shortTerm = {}, knownPools = null) {
  const inferred = {};
  if (!models || typeof models !== 'object' || !shortTerm || typeof shortTerm !== 'object') {
    return inferred;
  }

  const resetTimeToPools = new Map();
  const unusedPoolsWithoutReset = [];
  for (const [pool, bucket] of Object.entries(shortTerm)) {
    if (!bucket || typeof bucket !== 'object' || isArgonPoolName(pool)) continue;
    const resetMs = parsePositiveResetMs(bucket.reset_time);
    if (resetMs <= 0) {
      const hasBucketPct = typeof bucket.remaining_percentage === 'number' && !isNaN(bucket.remaining_percentage);
      if (!hasBucketPct || bucket.remaining_percentage >= 100) {
        unusedPoolsWithoutReset.push(pool);
      }
      continue;
    }
    const pools = resetTimeToPools.get(resetMs) || [];
    if (!pools.includes(pool)) {
      pools.push(pool);
      resetTimeToPools.set(resetMs, pools);
    }
  }

  if (resetTimeToPools.size === 0) return inferred;

  for (const [normKey, entry] of Object.entries(models)) {
    if (!normKey || !entry || typeof entry !== 'object' || !entry.reset_time) continue;
    const resetMs = parsePositiveResetMs(entry.reset_time);
    if (resetMs <= 0) continue;
    const matchedPools = resetTimeToPools.get(resetMs);
    if (!matchedPools || matchedPools.length !== 1) continue;

    const pool = matchedPools[0];
    if (isConflictingInferredPool(normKey, pool, entry.name)) continue;

    const normEntryName = normalizeModelName(entry.name);
    const authoritativePool =
      resolveKnownPoolForKey(normKey, knownPools) ||
      (normEntryName && normEntryName !== normKey ? resolveKnownPoolForKey(normEntryName, knownPools) : '');
    if (authoritativePool && authoritativePool !== pool) continue;

    const stEntry = shortTerm[pool];
    const hasModelPct = typeof entry.remaining_percentage === 'number' && !isNaN(entry.remaining_percentage);
    const hasStPct = typeof stEntry?.remaining_percentage === 'number' && !isNaN(stEntry.remaining_percentage);

    // 若其他非 Argon 池因未使用（100%）而省略 reset_time 且與此模型無品牌衝突，則 100% 模型歸屬存在歧義，避免誤判入另一池
    const isUnusedPoolAmbiguous = (!hasModelPct || entry.remaining_percentage >= 100) &&
      unusedPoolsWithoutReset.some(
        otherPool => otherPool !== pool && !isConflictingInferredPool(normKey, otherPool, entry.name)
      );
    if (isUnusedPoolAmbiguous) continue;

    if (!hasModelPct || !hasStPct || Math.abs(entry.remaining_percentage - stEntry.remaining_percentage) <= 5) {
      inferred[normKey] = pool;
    }
  }

  return inferred;
}

/**
 * 正規化單一解析後配額條目：即時重算倒數，並於超過重置寬限期時自動轉為已重置狀態。
 * @param {object|null|undefined} entry
 * @param {number} [now=Date.now()]
 * @param {number} [graceMs=EXPIRED_RESET_GRACE_MS]
 * @returns {{ remaining_percentage: number, reset_time?: string, refreshes_in: string, window?: string }}
 */
export function normalizeResolvedQuotaEntry(entry, now = Date.now(), graceMs = EXPIRED_RESET_GRACE_MS) {
  if (!entry || typeof entry !== 'object') {
    return { remaining_percentage: 100, refreshes_in: '' };
  }
  const nowMs = (typeof now === 'number' && !isNaN(now)) ? now : Date.now();
  if (entry.reset_time) {
    const resetMs = new Date(entry.reset_time).getTime();
    if (!isNaN(resetMs) && resetMs > 0) {
      if ((resetMs + graceMs) <= nowMs) {
        return {
          remaining_percentage: 100,
          refreshes_in: '',
          ...(entry.window ? { window: entry.window } : {})
        };
      }
      const dynamicRefreshesIn = formatResetTime(entry.reset_time, nowMs);
      return {
        ...entry,
        refreshes_in: dynamicRefreshesIn || entry.refreshes_in || ''
      };
    }
  }
  return {
    ...entry,
    refreshes_in: entry.refreshes_in || ''
  };
}

/**
 * 依四層優先序解析模型所屬配額池：
 * 1. 動態群組對照 (cache.modelPools)
 * 2. 明確品牌關鍵字
 * 3. 模型目錄對照 (cache.modelLimits)
 * 4. 冷啟動編排器／代號退讓
 * @param {string} fallbackModel
 * @param {object|null} [cache=null]
 * @param {object|null} [meta=null]
 * @returns {string}
 */
export function resolveQuotaPool(fallbackModel, cache = null, meta = null) {
  const candidates = collectModelCandidateKeys(fallbackModel, meta);
  if (candidates.length === 0) return '';
  const modelBrand = resolveModelBrandFromCandidates(candidates, cache);

  // 第 1 層：動態群組對照 (cache.modelPools)
  if (cache?.modelPools && typeof cache.modelPools === 'object' && !Array.isArray(cache.modelPools)) {
    for (const key of candidates) {
      const exact = cache.modelPools[key];
      if (
        typeof exact === 'string' &&
        exact &&
        !isCrossBrandPoolConflict(key, exact) &&
        !isBrandConflictingWithPool(modelBrand, exact)
      ) {
        return exact;
      }
    }

    let bestPool = '';
    let bestLen = 0;
    for (const [modelKey, poolName] of Object.entries(cache.modelPools)) {
      if (typeof poolName !== 'string' || !poolName || modelKey.length < 4) continue;
      if (isCrossBrandPoolConflict(modelKey, poolName) || isBrandConflictingWithPool(modelBrand, poolName)) continue;
      const matched = candidates.some(
        k => k.length >= 4 && !isCrossBrandPoolConflict(k, poolName) && (k.includes(modelKey) || modelKey.includes(k))
      );
      if (matched && modelKey.length > bestLen) {
        bestLen = modelKey.length;
        bestPool = poolName;
      }
    }
    if (bestPool) return bestPool;
  }

  return resolveBrandFallbackPool(candidates, cache);
}

/**
 * 解析 Antigravity CLI 原生傳入的 meta.quota 欄位，分類為 shortTerm 與 weekly 配額池。
 * @param {object} [meta]
 * @returns {{ shortTerm: Record<string, object>, weekly: Record<string, object> }|null}
 */
export function parseMetaQuota(meta) {
  if (!meta?.quota || typeof meta.quota !== 'object') return null;
  const keys = Object.keys(meta.quota);
  if (keys.length === 0) return null;

  const shortTerm = {};
  const weekly = {};

  for (const key of keys) {
    const bucket = meta.quota[key];
    if (!bucket) continue;

    let fraction = 1;
    const remainingField = bucket.remaining_fraction !== undefined ? bucket.remaining_fraction : bucket.remainingFraction;
    if (remainingField !== undefined && remainingField !== null) {
      fraction = parseFloat(remainingField);
    } else if (bucket.reset_time || bucket.reset_in_seconds || bucket.resetTime) {
      fraction = 0;
    }

    const remainingNum = fraction > 1 ? fraction : fraction * 100;
    const remaining = Math.max(0, Math.min(100, remainingNum));

    const rawResetTime = bucket.reset_time || bucket.resetTime;
    const resetSec = bucket.reset_in_seconds !== undefined ? bucket.reset_in_seconds : bucket.resetInSeconds;
    const validRawReset = parsePositiveResetMs(rawResetTime) > 0 ? rawResetTime : undefined;
    const resetTime = validRawReset || (resetSec !== undefined && resetSec !== null && !isNaN(resetSec)
      ? new Date(Date.now() + Number(resetSec) * 1000).toISOString()
      : undefined);

    let refreshesIn = '';
    if (resetSec !== undefined && resetSec !== null) {
      refreshesIn = formatSecondsToCountdown(resetSec);
    } else if (resetTime) {
      refreshesIn = formatResetTime(resetTime);
    }

    const entry = {
      remaining_percentage: remaining
    };
    if (resetTime) entry.reset_time = resetTime;
    if (refreshesIn) entry.refreshes_in = refreshesIn;

    const lowerKey = key.toLowerCase();
    const isWeeklyWindow = bucket.window === 'weekly' || bucket.windowVal === 'weekly';
    const isShortTermSuffix = /-(5h|3h|hourly|shortterm)$/i.test(key);
    const isWeeklyBucket =
      key.endsWith('-weekly') ||
      isWeeklyWindow ||
      ((lowerKey.includes('argon') || lowerKey.endsWith('-wtu')) && !isShortTermSuffix);

    if (isWeeklyBucket) {
      const pool = key.replace(/-weekly$/, '');
      weekly[pool] = { ...entry, window: 'weekly' };
    } else {
      const pool = key.replace(/-(5h|3h|hourly|shortterm)$/, '');
      shortTerm[pool] = entry;
    }
  }

  if (Object.keys(shortTerm).length === 0 && Object.keys(weekly).length === 0) return null;
  return { shortTerm, weekly };
}

function classifyQuotaWindow(pool, existing, inc, existResetMs, incResetMs, now) {
  const lowerPool = String(pool || '').toLowerCase();
  const isWeekly = lowerPool.includes('weekly') || lowerPool.includes('argon') || lowerPool.endsWith('-wtu') ||
    existing?.window === 'weekly' || inc?.window === 'weekly' ||
    Math.max(existResetMs - now, incResetMs - now) > 12 * 60 * 60 * 1000;
  return {
    isWeekly,
    windowThresholdMs: isWeekly ? 24 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000
  };
}

/**
 * 偵測傳入配額窗口是否相對於快取發生顯著倒退（重置時間提前超過同窗口漂移門檻），
 * 用於無 meta.email 切換帳號或快取已殘留舊帳號週期時觸發強制同步。
 * @param {object} [prevBuckets={}]
 * @param {object} [incomingBuckets={}]
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
export function hasQuotaWindowBackwardJump(prevBuckets = {}, incomingBuckets = {}, now = Date.now()) {
  if (!prevBuckets || typeof prevBuckets !== 'object' || !incomingBuckets || typeof incomingBuckets !== 'object') {
    return false;
  }
  for (const [pool, inc] of Object.entries(incomingBuckets)) {
    const existing = prevBuckets[pool];
    if (!existing || typeof existing !== 'object' || !inc || typeof inc !== 'object') continue;
    const existResetMs = parsePositiveResetMs(existing.reset_time);
    const incResetMs = parsePositiveResetMs(inc.reset_time);
    if (existResetMs <= now || incResetMs <= now) continue;
    const { windowThresholdMs } = classifyQuotaWindow(pool, existing, inc, existResetMs, incResetMs, now);
    if ((existResetMs - incResetMs) > windowThresholdMs) {
      return true;
    }
  }
  return false;
}

function finalizeMergedBucket(baseEntry, isWeekly, overrides = {}) {
  const rawReset = overrides.hasOwnProperty('reset_time') ? overrides.reset_time : baseEntry?.reset_time;
  const hasValidReset = parsePositiveResetMs(rawReset) > 0;
  const result = {
    ...(baseEntry && typeof baseEntry === 'object' ? baseEntry : {}),
    ...overrides
  };
  if (hasValidReset) {
    result.reset_time = rawReset;
    const dynamicRefreshes = formatResetTime(rawReset);
    if (dynamicRefreshes) {
      result.refreshes_in = dynamicRefreshes;
    }
  } else {
    const hadEpochZeroReset = Boolean(rawReset || baseEntry?.reset_time);
    delete result.reset_time;
    if (hadEpochZeroReset && result.refreshes_in === 'now') {
      delete result.refreshes_in;
    }
  }
  if (isWeekly) result.window = 'weekly';
  return result;
}

/**
 * 合併兩個配額桶映射表，具備過期窗口讓位、跨窗口直接採納最新週期與同窗口取低值防抖動機制。
 * @param {object} [baseBuckets={}]
 * @param {object} [incomingBuckets={}]
 * @param {boolean} [preferLowerWhenSameReset=true]
 * @returns {object}
 */
export function mergeQuotaBuckets(baseBuckets = {}, incomingBuckets = {}, preferLowerWhenSameReset = true) {
  const safeBase = (baseBuckets && typeof baseBuckets === 'object' && !Array.isArray(baseBuckets)) ? baseBuckets : {};
  const safeIncoming = (incomingBuckets && typeof incomingBuckets === 'object' && !Array.isArray(incomingBuckets)) ? incomingBuckets : {};
  const merged = { ...safeBase };
  const now = Date.now();

  for (const [pool, inc] of Object.entries(safeIncoming)) {
    if (!inc || typeof inc !== 'object') continue;
    const existing = merged[pool];
    const existResetMs = parsePositiveResetMs(existing?.reset_time);
    const incResetMs = parsePositiveResetMs(inc.reset_time);
    const { isWeekly, windowThresholdMs } = classifyQuotaWindow(pool, existing, inc, existResetMs, incResetMs, now);

    if (!existing || typeof existing !== 'object') {
      merged[pool] = finalizeMergedBucket(inc, isWeekly);
      continue;
    }

    const hasValidExistReset = existResetMs > 0;
    const hasValidIncReset = incResetMs > 0;

    // 1. 過期判定：若既有配額之重置時間已過期，且傳入配額具備較新重置時間或無時間戳記之新額度，舊窗口讓位給新進入配額
    if (hasValidExistReset && existResetMs <= now && (incResetMs > existResetMs || !hasValidIncReset)) {
      merged[pool] = finalizeMergedBucket(inc, isWeekly);
      continue;
    }
    // 若傳入配額本身已過期，但既有配額仍處於未來有效窗口中，保留既有配額
    if (hasValidIncReset && incResetMs <= now && hasValidExistReset && existResetMs > now) {
      merged[pool] = finalizeMergedBucket(existing, isWeekly);
      continue;
    }

    // 2. 跨重置窗口判定：兩者重置時間差距超過窗口漂移門檻（週 24h / 短 2h）代表已屬不同週期或已切換帳號，直接採納最新傳入配額
    if (hasValidExistReset && hasValidIncReset && Math.abs(incResetMs - existResetMs) > windowThresholdMs) {
      merged[pool] = finalizeMergedBucket(inc, isWeekly);
      continue;
    }

    const hasExistPct = typeof existing.remaining_percentage === 'number' && !isNaN(existing.remaining_percentage);
    const hasIncPct = typeof inc.remaining_percentage === 'number' && !isNaN(inc.remaining_percentage);

    if (!preferLowerWhenSameReset) {
      merged[pool] = (hasIncPct || !hasExistPct)
        ? finalizeMergedBucket(inc, isWeekly)
        : finalizeMergedBucket(existing, isWeekly);
      continue;
    }
    if (hasExistPct && hasIncPct) {
      const lowerEntry = existing.remaining_percentage <= inc.remaining_percentage ? existing : inc;
      const higherEntry = existing.remaining_percentage <= inc.remaining_percentage ? inc : existing;
      const targetResetTime = (parsePositiveResetMs(lowerEntry.reset_time) > 0 ? lowerEntry.reset_time : undefined) ||
        (parsePositiveResetMs(higherEntry.reset_time) > 0 ? higherEntry.reset_time : undefined);
      merged[pool] = finalizeMergedBucket(
        { ...higherEntry, ...lowerEntry },
        isWeekly,
        {
          remaining_percentage: Math.min(existing.remaining_percentage, inc.remaining_percentage),
          reset_time: targetResetTime,
          refreshes_in: (targetResetTime ? formatResetTime(targetResetTime) : '') ||
            (inc.refreshes_in !== 'now' ? inc.refreshes_in : '') ||
            (lowerEntry.refreshes_in !== 'now' ? lowerEntry.refreshes_in : '') ||
            (higherEntry.refreshes_in !== 'now' ? higherEntry.refreshes_in : '') ||
            undefined
        }
      );
    } else if (hasIncPct) {
      merged[pool] = finalizeMergedBucket(inc, isWeekly);
    } else {
      merged[pool] = finalizeMergedBucket(existing, isWeekly);
    }
  }
  return merged;
}

/**
 * 記錄即時語言伺服器同重置窗口內「向上調高」時所推翻的舊低值，
 * 讓後續輪詢冷卻期內若 CLI stdin meta.quota 仍送出同一過期低值，可避免被反覆拉回。
 * @param {object|null|undefined} prevBuckets
 * @param {object|null|undefined} nextBuckets
 * @param {object|null|undefined} [existingSuppressed=null]
 * @param {number} [nowMs=Date.now()]
 * @returns {Record<string, { remaining_percentage: number, reset_time?: string }>|null}
 */
export function recordUpwardSuppressedBuckets(prevBuckets, nextBuckets, existingSuppressed = null, nowMs = Date.now()) {
  const out = {};
  if (existingSuppressed && typeof existingSuppressed === 'object' && !Array.isArray(existingSuppressed)) {
    for (const [pool, entry] of Object.entries(existingSuppressed)) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.remaining_percentage !== 'number' || isNaN(entry.remaining_percentage)) continue;
      const supResetMs = parsePositiveResetMs(entry.reset_time);
      if (supResetMs > 0 && supResetMs <= nowMs) continue;
      out[pool] = {
        remaining_percentage: entry.remaining_percentage,
        ...(supResetMs > 0 ? { reset_time: entry.reset_time } : {})
      };
    }
  }
  if (nextBuckets && typeof nextBuckets === 'object' && !Array.isArray(nextBuckets)) {
    const safePrev = (prevBuckets && typeof prevBuckets === 'object' && !Array.isArray(prevBuckets)) ? prevBuckets : {};
    for (const [pool, nextEntry] of Object.entries(nextBuckets)) {
      if (!nextEntry || typeof nextEntry !== 'object') continue;
      if (typeof nextEntry.remaining_percentage !== 'number' || isNaN(nextEntry.remaining_percentage)) continue;
      const nextResetMs = parsePositiveResetMs(nextEntry.reset_time);
      if (nextResetMs > 0 && nextResetMs <= nowMs) {
        delete out[pool];
        continue;
      }
      const prevEntry = safePrev[pool];
      if (prevEntry && typeof prevEntry === 'object' && typeof prevEntry.remaining_percentage === 'number' && !isNaN(prevEntry.remaining_percentage)) {
        const prevResetMs = parsePositiveResetMs(prevEntry.reset_time);
        const { windowThresholdMs } = classifyQuotaWindow(pool, prevEntry, nextEntry, prevResetMs, nextResetMs, nowMs);
        const isPrevExpired = prevResetMs > 0 && prevResetMs <= nowMs;
        const isCrossWindow = prevResetMs > 0 && nextResetMs > 0 && Math.abs(nextResetMs - prevResetMs) > windowThresholdMs;
        if (isPrevExpired || isCrossWindow) {
          delete out[pool];
        } else if ((nextEntry.remaining_percentage - prevEntry.remaining_percentage) > 0.05) {
          const effectiveReset = (nextResetMs > 0 ? nextEntry.reset_time : '') || (prevResetMs > 0 ? prevEntry.reset_time : '');
          out[pool] = {
            remaining_percentage: prevEntry.remaining_percentage,
            ...(effectiveReset ? { reset_time: effectiveReset } : {})
          };
        } else if (out[pool] && nextEntry.remaining_percentage <= out[pool].remaining_percentage + 0.05) {
          delete out[pool];
        }
      } else if (out[pool]) {
        const supResetMs = parsePositiveResetMs(out[pool].reset_time);
        const { windowThresholdMs } = classifyQuotaWindow(pool, out[pool], nextEntry, supResetMs, nextResetMs, nowMs);
        const isCrossWindow = nextResetMs > 0 && supResetMs > 0 && Math.abs(nextResetMs - supResetMs) > windowThresholdMs;
        if (isCrossWindow || nextEntry.remaining_percentage <= out[pool].remaining_percentage + 0.05) {
          delete out[pool];
        }
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function isSameStaleSuppressedMeta(pool, baseEntry, supEntry, metaEntry, now) {
  if (!baseEntry || typeof baseEntry !== 'object' || !supEntry || typeof supEntry !== 'object' || !metaEntry || typeof metaEntry !== 'object') {
    return false;
  }
  const hasBasePct = typeof baseEntry.remaining_percentage === 'number' && !isNaN(baseEntry.remaining_percentage);
  const hasSupPct = typeof supEntry.remaining_percentage === 'number' && !isNaN(supEntry.remaining_percentage);
  const hasMetaPct = typeof metaEntry.remaining_percentage === 'number' && !isNaN(metaEntry.remaining_percentage);
  if (!hasBasePct || !hasSupPct || !hasMetaPct) return false;
  const baseResetMs = Math.max(parsePositiveResetMs(baseEntry.reset_time), parsePositiveResetMs(supEntry.reset_time));
  const metaResetMs = parsePositiveResetMs(metaEntry.reset_time);
  const { windowThresholdMs } = classifyQuotaWindow(pool, baseEntry, metaEntry, baseResetMs, metaResetMs, now);
  const isBaseExpired = baseResetMs > 0 && baseResetMs <= now;
  const isNewerWindow = baseResetMs > 0 && metaResetMs > now && (metaResetMs - baseResetMs) > windowThresholdMs;
  return !isBaseExpired &&
    !isNewerWindow &&
    (baseEntry.remaining_percentage - supEntry.remaining_percentage) > 0.05 &&
    Math.abs(metaEntry.remaining_percentage - supEntry.remaining_percentage) <= 0.05;
}

/**
 * 將 CLI stdin meta.quota 合併至快取桶：
 * 若本輪已剛由即時 Language Server 取回該池權威配額，同重置窗口與較舊殘留窗口內不允許過期偏低的 meta.quota 將其覆寫；
 * 在後續輪詢冷卻期內，若 meta.quota 仍重複送出與先前遭即時快照推翻之相同低值（suppressedBuckets），亦持續抑制直到 meta.quota 數值刷新或跨窗口。
 * 其餘情況維持 preferLowerWhenSameReset = true 防抖合併。
 * @param {object} [baseBuckets={}]
 * @param {object} [metaBuckets={}]
 * @param {object|null} [freshLsBuckets=null]
 * @param {object|null} [suppressedBuckets=null]
 * @returns {object}
 */
export function mergeMetaQuotaBuckets(baseBuckets = {}, metaBuckets = {}, freshLsBuckets = null, suppressedBuckets = null) {
  const hasFreshLs = Boolean(
    freshLsBuckets &&
    typeof freshLsBuckets === 'object' &&
    !Array.isArray(freshLsBuckets) &&
    Object.keys(freshLsBuckets).length > 0
  );
  const hasSuppressed = Boolean(
    suppressedBuckets &&
    typeof suppressedBuckets === 'object' &&
    !Array.isArray(suppressedBuckets) &&
    Object.keys(suppressedBuckets).length > 0
  );
  if (!hasFreshLs && !hasSuppressed) {
    return mergeQuotaBuckets(baseBuckets, metaBuckets, true);
  }
  const safeBase = (baseBuckets && typeof baseBuckets === 'object' && !Array.isArray(baseBuckets)) ? baseBuckets : {};
  const safeMeta = (metaBuckets && typeof metaBuckets === 'object' && !Array.isArray(metaBuckets)) ? metaBuckets : {};
  const filteredMeta = {};
  const now = Date.now();
  for (const [pool, metaEntry] of Object.entries(safeMeta)) {
    if (!metaEntry || typeof metaEntry !== 'object') continue;
    const freshEntry = hasFreshLs ? freshLsBuckets[pool] : null;
    if (freshEntry && typeof freshEntry === 'object') {
      const baseEntry = safeBase[pool];
      const freshResetMs = parsePositiveResetMs(freshEntry.reset_time);
      const baseResetMs = parsePositiveResetMs(baseEntry?.reset_time);
      const effectiveResetMs = Math.max(freshResetMs, baseResetMs);
      const metaResetMs = parsePositiveResetMs(metaEntry.reset_time);
      const { windowThresholdMs } = classifyQuotaWindow(pool, freshEntry, metaEntry, effectiveResetMs, metaResetMs, now);
      const isFreshExpired = effectiveResetMs > 0 && effectiveResetMs <= now && (metaResetMs === 0 || metaResetMs > now);
      const isNewerWindow = effectiveResetMs > 0 && metaResetMs > now && (metaResetMs - effectiveResetMs) > windowThresholdMs;
      if (isFreshExpired || isNewerWindow) {
        filteredMeta[pool] = metaEntry;
      }
      continue;
    }
    const supEntry = hasSuppressed ? suppressedBuckets[pool] : null;
    if (supEntry && typeof supEntry === 'object') {
      if (!isSameStaleSuppressedMeta(pool, safeBase[pool], supEntry, metaEntry, now)) {
        filteredMeta[pool] = metaEntry;
      }
      continue;
    }
    filteredMeta[pool] = metaEntry;
  }
  return mergeQuotaBuckets(safeBase, filteredMeta, true);
}

/**
 * 依本輪即時快照與 CLI stdin meta.quota 更新各池的過期低值抑制表；
 * 當 meta.quota 已刷新為新數值、窗口過期或跨窗口時自動解除抑制。
 * @param {object} [baseBuckets={}]
 * @param {object} [metaBuckets={}]
 * @param {object|null} [freshLsBuckets=null]
 * @param {object|null} [prevSuppressed=null]
 * @param {number} [now=Date.now()]
 * @returns {Record<string, { remaining_percentage: number, reset_time?: string }>|null}
 */
export function updateSuppressedMetaBuckets(baseBuckets = {}, metaBuckets = {}, freshLsBuckets = null, prevSuppressed = null, now = Date.now()) {
  const safeBase = (baseBuckets && typeof baseBuckets === 'object' && !Array.isArray(baseBuckets)) ? baseBuckets : {};
  const safeMeta = (metaBuckets && typeof metaBuckets === 'object' && !Array.isArray(metaBuckets)) ? metaBuckets : {};
  const hasFreshLs = Boolean(
    freshLsBuckets &&
    typeof freshLsBuckets === 'object' &&
    !Array.isArray(freshLsBuckets) &&
    Object.keys(freshLsBuckets).length > 0
  );
  const next = {};
  if (prevSuppressed && typeof prevSuppressed === 'object' && !Array.isArray(prevSuppressed)) {
    for (const [pool, entry] of Object.entries(prevSuppressed)) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.remaining_percentage !== 'number' || isNaN(entry.remaining_percentage)) continue;
      const supResetMs = parsePositiveResetMs(entry.reset_time);
      if (supResetMs > 0 && supResetMs <= now) continue;
      const baseEntry = safeBase[pool];
      if (!baseEntry || typeof baseEntry !== 'object') continue;
      if (typeof baseEntry.remaining_percentage !== 'number' || isNaN(baseEntry.remaining_percentage)) continue;
      if (baseEntry.remaining_percentage <= entry.remaining_percentage + 0.05) continue;
      next[pool] = {
        remaining_percentage: entry.remaining_percentage,
        ...(supResetMs > 0 ? { reset_time: entry.reset_time } : {})
      };
    }
  }
  for (const [pool, metaEntry] of Object.entries(safeMeta)) {
    if (!metaEntry || typeof metaEntry !== 'object') continue;
    if (typeof metaEntry.remaining_percentage !== 'number' || isNaN(metaEntry.remaining_percentage)) continue;
    const freshEntry = hasFreshLs ? freshLsBuckets[pool] : null;
    if (freshEntry && typeof freshEntry === 'object') {
      const baseEntry = safeBase[pool];
      const freshResetMs = parsePositiveResetMs(freshEntry.reset_time);
      const baseResetMs = parsePositiveResetMs(baseEntry?.reset_time);
      const effectiveResetMs = Math.max(freshResetMs, baseResetMs);
      const metaResetMs = parsePositiveResetMs(metaEntry.reset_time);
      const { windowThresholdMs } = classifyQuotaWindow(pool, freshEntry, metaEntry, effectiveResetMs, metaResetMs, now);
      const isFreshExpired = effectiveResetMs > 0 && effectiveResetMs <= now && (metaResetMs === 0 || metaResetMs > now);
      const isNewerWindow = effectiveResetMs > 0 && metaResetMs > now && (metaResetMs - effectiveResetMs) > windowThresholdMs;
      if (isFreshExpired || isNewerWindow) {
        delete next[pool];
      } else if (typeof freshEntry.remaining_percentage === 'number' && !isNaN(freshEntry.remaining_percentage) && (freshEntry.remaining_percentage - metaEntry.remaining_percentage) > 0.05) {
        const effectiveResetTime = (freshResetMs > 0 ? freshEntry.reset_time : '') || (baseResetMs > 0 ? baseEntry?.reset_time : '');
        next[pool] = {
          remaining_percentage: metaEntry.remaining_percentage,
          ...(effectiveResetTime ? { reset_time: effectiveResetTime } : {})
        };
      } else {
        delete next[pool];
      }
      continue;
    }
    if (next[pool] && !isSameStaleSuppressedMeta(pool, safeBase[pool], next[pool], metaEntry, now)) {
      delete next[pool];
    }
  }
  return Object.keys(next).length > 0 ? next : null;
}

/**
 * 依快取年齡、代理狀態轉換、權杖變動或缺少必要欄位決定是否喚起背景語言伺服器配額拉取腳本。
 * @param {object|null} cacheInfo
 * @param {object} [meta={}]
 * @param {object} [options={}]
 * @returns {Promise<{ cache: object|null, freshlyFetchedFromLs: boolean, timedOut: boolean, freshLsShortTerm?: Record<string, object>, freshLsWeekly?: Record<string, object> }>}
 */
export async function triggerQuotaUpdateIfNeededAsync(cacheInfo, meta = {}, options = {}) {
  const now = Date.now();
  const lastUpdatedAt = cacheInfo?.lsUpdatedAt || cacheInfo?.updatedAt || 0;
  const ageMs = now - lastUpdatedAt;
  const attemptAgeMs = now - (cacheInfo?.lastPollAttemptAt || 0);

  const currentState = typeof meta?.agent_state === 'string' ? meta.agent_state.trim().toLowerCase() : '';
  const prevState = typeof cacheInfo?.lastAgentState === 'string' ? cacheInfo.lastAgentState.trim().toLowerCase() : '';
  const currentOutputTokens = Number(meta?.context_window?.total_output_tokens || 0);
  const currentInputTokens = Number(meta?.context_window?.total_input_tokens || 0);
  const currentTotalTokens = currentInputTokens + currentOutputTokens;
  const prevOutputTokens = Number(cacheInfo?.lastOutputTokens || 0);
  const prevTotalTokens = Number(cacheInfo?.lastTotalTokens || 0);

  const stateJustBecameIdle = currentState === 'idle' && prevState !== '' && prevState !== 'idle';
  const tokensJustChanged =
    (currentOutputTokens > 0 && currentOutputTokens !== prevOutputTokens) ||
    (currentTotalTokens > 0 && currentTotalTokens !== prevTotalTokens);
  const missingBuckets = Boolean(options?.missingRequiredBuckets);
  const incomingMetaEmail = meta?.email || meta?.account?.email || '';
  const accountChangedInMeta = isDifferentAccount(cacheInfo?.email, incomingMetaEmail);
  const needsInitialSync = Boolean(cacheInfo?.needsInitialSync);
  const forceAccountSync = Boolean(options?.forceAccountSync);

  let needUpdate = false;
  if (accountChangedInMeta) {
    needUpdate = true;
  } else if (options?.hasExpiredQuota && (!cacheInfo?.lastPollAttemptAt || attemptAgeMs >= 5000)) {
    needUpdate = true;
  } else if ((needsInitialSync || missingBuckets || forceAccountSync) && (!cacheInfo?.lastPollAttemptAt || attemptAgeMs >= 1500)) {
    needUpdate = true;
  } else if ((stateJustBecameIdle || tokensJustChanged) && ageMs >= 1500 && (!cacheInfo?.lastPollAttemptAt || attemptAgeMs >= 1500)) {
    needUpdate = true;
  } else if (options?.forceTitleRefresh && (!cacheInfo?.lastPollAttemptAt || attemptAgeMs >= 15000)) {
    needUpdate = true;
  } else if (!cacheInfo || !lastUpdatedAt || ageMs >= 15000) {
    if (!cacheInfo?.lastPollAttemptAt || attemptAgeMs >= 15000) {
      needUpdate = true;
    }
  }

  if (!needUpdate) {
    return { cache: cacheInfo, freshlyFetchedFromLs: false, timedOut: false };
  }

  if (cacheInfo && typeof cacheInfo === 'object') {
    cacheInfo.lastPollAttemptAt = now;
  }

  let timedOut = false;
  let freshlyFetchedFromLs = false;
  const cachePath = options?.cachePath || join(os.homedir(), '.gemini', 'tmp', 'real_quota_cache.json');
  const envWait = parseInt(process.env.STATUSLINE_QUOTA_WAIT_MS || '', 10);
  const isUrgent = Boolean(options?.missingRequiredBuckets || options?.hasExpiredQuota || accountChangedInMeta || needsInitialSync || forceAccountSync || !cacheInfo || !lastUpdatedAt);
  const defaultWaitMs = isUrgent ? 350 : 120;
  const waitMs = typeof options?.waitMs === 'number'
    ? options.waitMs
    : (!isNaN(envWait) && envWait > 0 ? envWait : defaultWaitMs);

  try {
    const updaterScript = options?.updaterScript || join(os.homedir(), '.gemini', 'antigravity-cli', 'hooks', 'fetch-local-quota.mjs');
    await fs.access(updaterScript);

    await new Promise((resolve) => {
      let settled = false;
      const finish = (didTimeOut = false) => {
        if (!settled) {
          settled = true;
          timedOut = didTimeOut;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(() => finish(true), waitMs);
      try {
        const spawnEnv = { ...process.env, DISABLE_QUOTA_HOOK: '1' };
        if (options?.conversationId && options.conversationId !== 'default') {
          spawnEnv.STATUSLINE_CONVERSATION_ID = options.conversationId;
        }
        if (options?.includeConversationTitle === true) {
          spawnEnv.STATUSLINE_FETCH_CONV_TITLE = '1';
        }
        const proc = spawn(process.execPath, [updaterScript], {
          env: spawnEnv,
          stdio: 'ignore',
          detached: true,
          windowsHide: true
        });
        proc.on('error', () => finish(false));
        proc.on('close', () => finish(false));
        proc.unref();
      } catch (_) {
        finish(false);
      }
    });

    if (!timedOut && cachePath) {
      const freshCache = await readJsonSafeAsync(cachePath);
      if (freshCache) {
        const freshNow = Date.now();
        const prevLsTs = Number(cacheInfo?.lsUpdatedAt) || 0;
        const freshLsTs = Number(freshCache.lsUpdatedAt) || 0;
        const freshTs = freshLsTs || Number(freshCache.updatedAt) || 0;
        const accountSwitched = isDifferentAccount(cacheInfo?.email, freshCache.email);
        const isStaleOrNonLsSnapshot = !accountSwitched && prevLsTs > 0 && freshLsTs <= prevLsTs;
        if (
          !isStaleOrNonLsSnapshot &&
          (
            freshTs > lastUpdatedAt ||
            (lastUpdatedAt === 0 && freshTs > 0) ||
            (prevLsTs === 0 && freshLsTs > 0) ||
            (accountSwitched && freshTs > 0) ||
            (cacheInfo?.needsInitialSync && !freshCache.needsInitialSync && freshTs > 0)
          )
        ) {
          freshlyFetchedFromLs = true;
          const isFreshLsSnapshot = freshLsTs > 0 && (accountSwitched || !cacheInfo || freshLsTs > prevLsTs);
          const extractValidBuckets = (buckets) => {
            const out = {};
            if (!buckets || typeof buckets !== 'object' || Array.isArray(buckets)) return out;
            for (const [pool, entry] of Object.entries(buckets)) {
              if (!entry || typeof entry !== 'object') continue;
              if (typeof entry.remaining_percentage === 'number' && !isNaN(entry.remaining_percentage)) {
                out[pool] = entry;
              }
            }
            return out;
          };
          const rawFreshShortTerm = isFreshLsSnapshot ? extractValidBuckets(freshCache.shortTerm) : null;
          const rawFreshWeekly = isFreshLsSnapshot ? extractValidBuckets(freshCache.weekly) : null;
          if (cacheInfo && typeof cacheInfo === 'object') {
            if (accountSwitched) {
              freshCache.shortTerm = mergeQuotaBuckets({}, freshCache.shortTerm, true);
              freshCache.weekly = mergeQuotaBuckets({}, freshCache.weekly, true);
              delete freshCache.suppressedMetaQuota;
              if (freshCache.modelPools !== undefined) {
                freshCache.modelPools = sanitizeModelPools(freshCache.modelPools, freshCache);
              }
              if (cacheInfo.lastPollAttemptAt !== undefined) freshCache.lastPollAttemptAt = cacheInfo.lastPollAttemptAt;
            } else {
              const preferLowerWhenSameReset = !isFreshLsSnapshot;
              const cleanPrevShortTerm = pruneExpiredMissingPools(cacheInfo.shortTerm, freshCache.shortTerm, freshNow);
              const cleanPrevWeekly = pruneExpiredMissingPools(cacheInfo.weekly, freshCache.weekly, freshNow);
              const supShort = isFreshLsSnapshot
                ? recordUpwardSuppressedBuckets(
                    cleanPrevShortTerm,
                    freshCache.shortTerm,
                    cacheInfo.suppressedMetaQuota?.shortTerm || freshCache.suppressedMetaQuota?.shortTerm,
                    freshNow
                  )
                : (freshCache.suppressedMetaQuota?.shortTerm || cacheInfo.suppressedMetaQuota?.shortTerm || null);
              const supWeekly = isFreshLsSnapshot
                ? recordUpwardSuppressedBuckets(
                    cleanPrevWeekly,
                    freshCache.weekly,
                    cacheInfo.suppressedMetaQuota?.weekly || freshCache.suppressedMetaQuota?.weekly,
                    freshNow
                  )
                : (freshCache.suppressedMetaQuota?.weekly || cacheInfo.suppressedMetaQuota?.weekly || null);
              freshCache.shortTerm = mergeQuotaBuckets(cleanPrevShortTerm, freshCache.shortTerm, preferLowerWhenSameReset);
              freshCache.weekly = mergeQuotaBuckets(cleanPrevWeekly, freshCache.weekly, preferLowerWhenSameReset);
              if (supShort || supWeekly) {
                freshCache.suppressedMetaQuota = {
                  ...(supShort ? { shortTerm: supShort } : {}),
                  ...(supWeekly ? { weekly: supWeekly } : {})
                };
              } else {
                delete freshCache.suppressedMetaQuota;
              }
              const validPrevModels = {};
              for (const [k, v] of Object.entries(cacheInfo.models || {})) {
                if (!v || typeof v !== 'object') continue;
                const rMs = parsePositiveResetMs(v.reset_time);
                if (!rMs || rMs > freshNow) {
                  validPrevModels[k] = v;
                }
              }
              freshCache.models = { ...validPrevModels, ...(freshCache.models || {}) };
              if (cacheInfo.modelLimits || freshCache.modelLimits) {
                freshCache.modelLimits = { ...(cacheInfo.modelLimits || {}), ...(freshCache.modelLimits || {}) };
              }
              if (cacheInfo.modelPools !== undefined || freshCache.modelPools !== undefined) {
                const cleanFreshPools = sanitizeModelPools(freshCache.modelPools, freshCache);
                const cleanPrevPools = sanitizeModelPools(cacheInfo.modelPools, freshCache);
                freshCache.modelPools = Object.keys(cleanFreshPools).length > 0
                  ? cleanFreshPools
                  : cleanPrevPools;
              }
              if (!freshCache.lsUpdatedAt && cacheInfo.lsUpdatedAt) {
                freshCache.lsUpdatedAt = cacheInfo.lsUpdatedAt;
              }
              if (!freshCache.modelLimitsUpdatedAt && cacheInfo.modelLimitsUpdatedAt) {
                freshCache.modelLimitsUpdatedAt = cacheInfo.modelLimitsUpdatedAt;
              }
              if (!freshCache.email && cacheInfo.email) {
                freshCache.email = cacheInfo.email;
              }
              if (!freshCache.planTier && cacheInfo.planTier) {
                freshCache.planTier = cacheInfo.planTier;
              }
              if ((!freshCache.planStatus || Object.keys(freshCache.planStatus).length === 0) && cacheInfo.planStatus) {
                freshCache.planStatus = cacheInfo.planStatus;
              }
              if (cacheInfo.lastPollAttemptAt !== undefined) freshCache.lastPollAttemptAt = cacheInfo.lastPollAttemptAt;
              if (cacheInfo.lastModelKey !== undefined) freshCache.lastModelKey = cacheInfo.lastModelKey;
              if (cacheInfo.lastModelLimitAttemptAt !== undefined) freshCache.lastModelLimitAttemptAt = cacheInfo.lastModelLimitAttemptAt;
            }
          } else if (freshCache.modelPools !== undefined) {
            freshCache.modelPools = sanitizeModelPools(freshCache.modelPools, freshCache);
          }
          const pickResolvedFreshBuckets = (rawBuckets, mergedBuckets) => {
            if (!rawBuckets) return null;
            const resolved = {};
            for (const pool of Object.keys(rawBuckets)) {
              const entry = mergedBuckets?.[pool] || rawBuckets[pool];
              if (entry && typeof entry === 'object') {
                resolved[pool] = entry;
              }
            }
            return resolved;
          };
          const freshLsShortTerm = pickResolvedFreshBuckets(rawFreshShortTerm, freshCache.shortTerm);
          const freshLsWeekly = pickResolvedFreshBuckets(rawFreshWeekly, freshCache.weekly);
          return {
            cache: freshCache,
            freshlyFetchedFromLs,
            timedOut,
            ...(freshLsShortTerm && Object.keys(freshLsShortTerm).length > 0 ? { freshLsShortTerm } : {}),
            ...(freshLsWeekly && Object.keys(freshLsWeekly).length > 0 ? { freshLsWeekly } : {})
          };
        }
      }
    }
  } catch (_) {}

  return { cache: cacheInfo, freshlyFetchedFromLs, timedOut };
}

function findMatchingPoolBucket(buckets, candidates, normModel) {
  if (!buckets || typeof buckets !== 'object') return null;
  const nonArgonPools = Object.keys(buckets).filter(p => !isArgonPoolName(p) && buckets[p] && typeof buckets[p] === 'object');
  if (nonArgonPools.length === 0) return null;

  for (const key of candidates) {
    const exactPool = nonArgonPools.find(p => normalizeModelName(p) === key);
    if (exactPool) return buckets[exactPool];
  }
  const matchedPool = nonArgonPools.find((p) => {
    const normPool = normalizeModelName(p);
    return normPool.length >= 2 && normPool !== '3p' && normModel && (normModel.includes(normPool) || normPool.includes(normModel));
  });
  return matchedPool ? buckets[matchedPool] : null;
}

/**
 * 依目前使用中的模型解析短週期（5 小時）可用配額（優先取 shortTerm，無則退回 cache.models）。
 * @param {string} fallbackModel
 * @param {object|null} cache
 * @param {object|null} [meta=null]
 * @param {number} [now=Date.now()]
 * @returns {{ remaining_percentage: number, reset_time?: string, refreshes_in?: string }}
 */
export function resolveModelQuota(fallbackModel, cache, meta = null, now = Date.now()) {
  const candidates = collectModelCandidateKeys(fallbackModel, meta);
  const normModel = candidates[0] || normalizeModelName(fallbackModel);
  const pool = resolveQuotaPool(fallbackModel, cache, meta);

  // 1. 優先使用 RetrieveUserQuotaSummary 解析出的短週期 (5h) 配額桶
  if (pool && cache && cache.shortTerm && cache.shortTerm[pool]) {
    return normalizeResolvedQuotaEntry(cache.shortTerm[pool], now);
  }

  const brandPool = resolveBrandFallbackPool(candidates, cache);
  if (brandPool && brandPool !== pool && cache && cache.shortTerm && cache.shortTerm[brandPool]) {
    return normalizeResolvedQuotaEntry(cache.shortTerm[brandPool], now);
  }

  const matchedShortBucket = findMatchingPoolBucket(cache?.shortTerm, candidates, normModel);
  if (matchedShortBucket) {
    return normalizeResolvedQuotaEntry(matchedShortBucket, now);
  }

  // 2. 若無對應 shortTerm 桶，降級回 GetUserStatus 中的 cache.models
  let modelQuota = null;
  if (cache && cache.models) {
    // 2a. 精確匹配（檢查所有候選鍵）
    for (const key of candidates) {
      if (cache.models[key]) {
        modelQuota = cache.models[key];
        break;
      }
    }
    if (!modelQuota && normModel) {
      // 2b. 子字串匹配
      for (const k in cache.models) {
        if (normModel.includes(k) || k.includes(normModel)) {
          modelQuota = cache.models[k];
          break;
        }
      }
    }
    // 2c. 家族匹配
    if (!modelQuota && normModel) {
      const families = ['claude', 'gemini', 'gpt'];
      const modelFamily = families.find(f => normModel.includes(f));
      if (modelFamily) {
        for (const k in cache.models) {
          if (k.includes(modelFamily)) {
            if (!modelQuota || cache.models[k].remaining_percentage < modelQuota.remaining_percentage) {
              modelQuota = cache.models[k];
            }
          }
        }
      }
    }
    // 2d. 全域最小值退讓
    if (!modelQuota) {
      const allKeys = Object.keys(cache.models);
      if (allKeys.length > 0) {
        modelQuota = allKeys.reduce((min, k) =>
          cache.models[k].remaining_percentage < min.remaining_percentage ? cache.models[k] : min
        , cache.models[allKeys[0]]);
      }
    }
  }

  if (modelQuota && !isExpiredBeyondGrace(modelQuota, now)) {
    return normalizeResolvedQuotaEntry(modelQuota, now);
  }

  if (cache && cache.shortTerm) {
    const validShortEntries = Object.entries(cache.shortTerm)
      .filter(([p, entry]) => !isArgonPoolName(p) && entry && typeof entry === 'object' && !isExpiredBeyondGrace(entry, now))
      .map(([, entry]) => entry);
    if (validShortEntries.length === 1) {
      return normalizeResolvedQuotaEntry(validShortEntries[0], now);
    }
    if (validShortEntries.length > 1) {
      const minShortEntry = validShortEntries.reduce((min, cur) =>
        (Number(cur.remaining_percentage) < Number(min.remaining_percentage)) ? cur : min
      , validShortEntries[0]);
      return normalizeResolvedQuotaEntry(minShortEntry, now);
    }
  }

  if (modelQuota) {
    return normalizeResolvedQuotaEntry(modelQuota, now);
  }

  return { remaining_percentage: 100, refreshes_in: '' };
}

/**
 * 依目前模型對應至每週配額池（'gemini' | '3p' 或動態獨立池）並解析每週可用額度。
 * @param {string} fallbackModel
 * @param {object|null} cache
 * @param {object|null} [meta=null]
 * @param {number} [now=Date.now()]
 * @returns {{ remaining_percentage: number, reset_time?: string, refreshes_in?: string }}
 */
export function resolveWeeklyQuota(fallbackModel, cache, meta = null, now = Date.now()) {
  const candidates = collectModelCandidateKeys(fallbackModel, meta);
  const normModel = candidates[0] || normalizeModelName(fallbackModel);
  const pool = resolveQuotaPool(fallbackModel, cache, meta);

  if (pool && cache && cache.weekly && cache.weekly[pool]) {
    return normalizeResolvedQuotaEntry(cache.weekly[pool], now);
  }

  const brandPool = resolveBrandFallbackPool(candidates, cache);
  if (brandPool && brandPool !== pool && cache && cache.weekly && cache.weekly[brandPool]) {
    return normalizeResolvedQuotaEntry(cache.weekly[brandPool], now);
  }

  const matchedWeeklyBucket = findMatchingPoolBucket(cache?.weekly, candidates, normModel);
  if (matchedWeeklyBucket) {
    return normalizeResolvedQuotaEntry(matchedWeeklyBucket, now);
  }

  // A4 退讓（非 Argon 每週配額池中取最低值，若無則取全部池中最低值）
  if (cache && cache.weekly) {
    const allPools = Object.keys(cache.weekly).filter(p => cache.weekly[p] && typeof cache.weekly[p] === 'object');
    const generalPools = allPools.filter(p => !isArgonPoolName(p));
    const pools = generalPools.length > 0 ? generalPools : allPools;
    if (pools.length > 0) {
      let minPool = pools[0];
      for (const p of pools) {
        if (cache.weekly[p].remaining_percentage < cache.weekly[minPool].remaining_percentage) {
          minPool = p;
        }
      }
      return normalizeResolvedQuotaEntry(cache.weekly[minPool], now);
    }
  }

  return { remaining_percentage: 100, refreshes_in: '' };
}
