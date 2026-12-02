import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  parseModelLimits,
  parseShortTermBuckets,
  parseWeeklyBuckets,
  requestAvailableModels,
  requestQuotaSummary,
  requestTrajectoryGeneratorMetadata,
  requestUserStatus
} from '../../skills/agy-cli-statusline/scripts/fetch-local-quota.mjs';
import {
  extractConversationTitle,
  extractDetailedRuntimeContext,
  fetchPaginatedTrajectoryMetadataAsync,
  hasPositiveUsage,
  hasPromptInputUsage,
  inferModelPoolsFromModels,
  isSameUsageSnapshot,
  mergeQuotaCacheSnapshots,
  mergeRuntimeTelemetry,
  parseHostPort,
  parseModelPools,
  parseUserStatusModels
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/ls-rpc.mjs';
import {
  normalizeUsageSnapshot
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/context.mjs';
import {
  sanitizeConversationId
} from '../../skills/agy-cli-statusline/scripts/lib/core/normalize.mjs';
import {
  readJsonSafeAsync,
  writeFileAndVerifyNoBOM
} from '../../skills/agy-cli-statusline/scripts/lib/core/fs-utils.mjs';

export { extractConversationTitle, extractDetailedRuntimeContext, mergeRuntimeTelemetry, parseHostPort };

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

const MAX_CONTEXT_CACHE_ENTRIES = 20;
const runtimeCursorCache = new Map();

export function resetLsTelemetryMemoryCache() {
  runtimeCursorCache.clear();
}

async function fetchPaginatedRuntimeTelemetryAsync({
  port,
  csrfToken,
  host,
  preferHttps,
  conversationId,
  requestFn = requestTrajectoryGeneratorMetadata
}) {
  if (!conversationId) return { telemetry: null, notFound: false, rpcOk: false };
  const cached = runtimeCursorCache.get(conversationId) || { nextOffset: 0, telemetry: null };
  // 重讀最後一筆（nextOffset - 1），避免串流生成中只取得 maxContextTokens 後游標推進導致漏讀後續補齊的 usage 與 breakdown
  const startOffset = cached.nextOffset > 0 ? cached.nextOffset - 1 : 0;
  const paged = await fetchPaginatedTrajectoryMetadataAsync({
    port,
    csrfToken,
    host,
    preferHttps,
    conversationId,
    startOffset,
    initialTelemetry: cached.telemetry || null,
    requestFn
  });

  if (paged.telemetry || paged.nextOffset > (cached.nextOffset || 0)) {
    runtimeCursorCache.set(conversationId, { nextOffset: paged.nextOffset, telemetry: paged.telemetry });
  }
  return { telemetry: paged.telemetry, notFound: paged.notFound, rpcOk: paged.rpcOk };
}

function hasUsefulRuntimeTelemetry(entry) {
  return Boolean(
    entry &&
    typeof entry === 'object' && (
      Number(entry.estimatedTokensUsed || 0) > 0 ||
      hasPositiveUsage(entry.usage) ||
      Number(entry.maxContextTokens || 0) > 0
    )
  );
}

async function readContextCacheEntryAsync(pluginDataDir, conversationId) {
  if (!pluginDataDir || !conversationId) return null;
  const cachePath = path.join(pluginDataDir, 'context_cache.json');
  const data = await readJsonSafeAsync(cachePath);
  const entry = data?.contexts?.[conversationId];
  return (entry && typeof entry === 'object') ? entry : null;
}

async function persistContextCacheEntryAsync(
  pluginDataDir,
  conversationId,
  telemetry,
  conversationTitle = '',
  clearConversationTitle = false
) {
  if (!pluginDataDir || !conversationId) return;
  const cleanTitle = typeof conversationTitle === 'string' ? conversationTitle.trim() : '';
  const hasUsefulTelemetry = hasUsefulRuntimeTelemetry(telemetry);
  if (!hasUsefulTelemetry && !cleanTitle && !clearConversationTitle) return;

  const cachePath = path.join(pluginDataDir, 'context_cache.json');
  try {
    const existing = (await readJsonSafeAsync(cachePath)) || {};
    const contexts = (existing.contexts && typeof existing.contexts === 'object' && !Array.isArray(existing.contexts))
      ? { ...existing.contexts }
      : {};
    const prevEntry = (contexts[conversationId] && typeof contexts[conversationId] === 'object') ? contexts[conversationId] : null;
    if (clearConversationTitle && !hasUsefulTelemetry && (!prevEntry || typeof prevEntry.conversationTitle !== 'string' || !prevEntry.conversationTitle)) {
      return;
    }

    const mergedRaw = hasUsefulTelemetry
      ? mergeRuntimeTelemetry(prevEntry, telemetry)
      : (prevEntry ? { ...prevEntry } : {});
    const { conversationTitle: prevTitleRaw, ...baseEntry } = (mergedRaw && typeof mergedRaw === 'object') ? mergedRaw : {};
    const prevTitle = typeof prevEntry?.conversationTitle === 'string'
      ? prevEntry.conversationTitle
      : (typeof prevTitleRaw === 'string' ? prevTitleRaw : '');
    const resolvedTitle = clearConversationTitle ? '' : (cleanTitle || prevTitle);
    const prevUsageUpdatedAt = Number(prevEntry?.usageUpdatedAt || 0) || 0;
    let usageUpdatedAt = 0;
    if (hasUsefulTelemetry && hasPromptInputUsage(telemetry?.usage)) {
      usageUpdatedAt = (!isSameUsageSnapshot(prevEntry?.usage, telemetry.usage) || !prevUsageUpdatedAt)
        ? Date.now()
        : prevUsageUpdatedAt;
    } else if (hasPromptInputUsage(baseEntry.usage)) {
      usageUpdatedAt = prevUsageUpdatedAt || Number(prevEntry?.updatedAt || 0) || Date.now();
    }

    if (!hasUsefulRuntimeTelemetry(baseEntry) && !resolvedTitle) {
      delete contexts[conversationId];
    } else {
      const { usageUpdatedAt: _ignoredPrevUsageTs, ...cleanBaseEntry } = baseEntry;
      contexts[conversationId] = {
        ...cleanBaseEntry,
        ...(usageUpdatedAt > 0 ? { usageUpdatedAt } : {}),
        ...(resolvedTitle ? { conversationTitle: resolvedTitle } : {}),
        updatedAt: Date.now()
      };
    }

    const sorted = Object.entries(contexts)
      .filter(([, v]) => v && typeof v === 'object')
      .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
      .slice(0, MAX_CONTEXT_CACHE_ENTRIES);
    const pruned = {};
    for (const [k, v] of sorted) pruned[k] = v;

    await writeFileAndVerifyNoBOM(cachePath, JSON.stringify({ version: 1, contexts: pruned }, null, 2));
  } catch (_) {}
}

async function buildLsEndpointCandidatesAsync({ env, pluginLsEnvPath, cliLsEnvPath }) {
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (lsAddress, csrfToken, preferHttps, source) => {
    const addr = typeof lsAddress === 'string' ? lsAddress.trim() : '';
    const token = typeof csrfToken === 'string' ? csrfToken.trim() : '';
    if (!addr || !token) return;
    const key = `${addr}|${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ lsAddr: addr, csrfToken: token, preferHttps: Boolean(preferHttps), source });
  };

  pushCandidate(env.ANTIGRAVITY_LS_ADDRESS, env.ANTIGRAVITY_CSRF_TOKEN, false, 'env');
  if (pluginLsEnvPath) {
    const saved = await readJsonSafeAsync(pluginLsEnvPath);
    pushCandidate(saved?.ls_address, saved?.csrf_token, saved?.prefer_https, 'plugin_data');
  }
  const cliSaved = await readJsonSafeAsync(cliLsEnvPath);
  pushCandidate(cliSaved?.ls_address, cliSaved?.csrf_token, cliSaved?.prefer_https, 'cli_ls_env');
  return candidates;
}

async function readCliCtxTelemetryFallbackAsync(homeDir, conversationId) {
  const safeConvId = sanitizeConversationId(conversationId);
  if (!homeDir || !safeConvId) return null;
  const cliCtxPath = path.join(homeDir, '.gemini', 'tmp', `ctx_${safeConvId}.json`);
  const cliCtx = await readJsonSafeAsync(cliCtxPath);
  if (!cliCtx || typeof cliCtx !== 'object') return null;

  const totalIn = Number(cliCtx.total_input_tokens || 0) || 0;
  const totalOut = Number(cliCtx.total_output_tokens || 0) || 0;
  const maxCtx = Number(cliCtx.runtime_max_context_tokens || 0) || 0;
  const currentUsage = normalizeUsageSnapshot(cliCtx.current_usage);
  const currentUsageTs = currentUsage ? (Number(cliCtx.current_usage_updated_at || 0) || 0) : 0;
  const runtimeUsage = normalizeUsageSnapshot(cliCtx.runtime_usage);
  const runtimeUsageTs = runtimeUsage ? (Number(cliCtx.runtime_usage_updated_at || 0) || 0) : 0;
  const useRuntimeUsage = Boolean(runtimeUsage && (!currentUsage || runtimeUsageTs > currentUsageTs));
  const detailedUsage = useRuntimeUsage ? runtimeUsage : currentUsage;
  const detailedUsageTs = useRuntimeUsage ? runtimeUsageTs : currentUsageTs;
  const detailedInputTotal = detailedUsage
    ? (detailedUsage.inputTokens + detailedUsage.cacheReadTokens + detailedUsage.cacheCreationTokens)
    : 0;
  if (totalIn <= 0 && maxCtx <= 0 && detailedInputTotal <= 0) return null;

  return {
    maxContextTokens: maxCtx,
    estimatedTokensUsed: totalIn > 0 ? totalIn : detailedInputTotal,
    modelDisplayName: typeof cliCtx.runtime_model_display_name === 'string' ? cliCtx.runtime_model_display_name : '',
    model: typeof cliCtx.runtime_model_enum === 'string' ? cliCtx.runtime_model_enum : '',
    usage: detailedUsage || ((totalIn > 0 || totalOut > 0)
      ? {
          inputTokens: totalIn,
          outputTokens: totalOut,
          thinkingOutputTokens: 0,
          responseOutputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0
        }
      : null),
    hasCacheBreakdown: Boolean(detailedUsage),
    usageUpdatedAt: detailedUsage ? detailedUsageTs : 0,
    tokenBreakdown: [],
    contextWindowSize: Number(cliCtx.context_window_size || 0) || 0
  };
}

/**
 * 唯讀隔離版語言伺服器遙測採集器：
 * - 絕不寫入或刪除 ~/.gemini/tmp/*（CLI 檔案僅做唯讀退讓）。
 * - 僅將 2.0 快取寫入 pluginDataDir/{quota_cache,context_cache,ls_env}.json。
 */
export async function collectLsTelemetryAsync({
  homeDir = os.homedir(),
  pluginDataDir,
  conversationId = '',
  env = process.env,
  includeConversationTitle = false,
  titleOnly = false,
  sessionProduct = '',
  requestTrajectoryGeneratorMetadataFn = requestTrajectoryGeneratorMetadata,
  requestConversationFn = requestConversation
} = {}) {
  const pluginQuotaCachePath = pluginDataDir ? path.join(pluginDataDir, 'quota_cache.json') : '';
  const pluginLsEnvPath = pluginDataDir ? path.join(pluginDataDir, 'ls_env.json') : '';
  const cliQuotaCachePath = path.join(homeDir, '.gemini', 'tmp', 'real_quota_cache.json');
  const cliLsEnvPath = path.join(homeDir, '.gemini', 'tmp', 'antigravity_ls_env.json');

  const candidates = await buildLsEndpointCandidatesAsync({ env, pluginLsEnvPath, cliLsEnvPath });

  if (titleOnly) {
    let liveConversationTitle = '';
    let convRpcSucceeded = false;
    if (includeConversationTitle && conversationId) {
      for (const cand of candidates) {
        if (sessionProduct === 'antigravity' && cand.source === 'cli_ls_env') continue;
        const { host, port } = parseHostPort(cand.lsAddr);
        if (isNaN(port) || port <= 0 || !host) continue;
        const convRes = await Promise.resolve(
          requestConversationFn(port, cand.csrfToken, conversationId, host, cand.preferHttps)
        ).catch(() => null);
        if (convRes) {
          convRpcSucceeded = true;
          liveConversationTitle = extractConversationTitle(convRes);
          break;
        }
      }
      if (convRpcSucceeded && pluginDataDir) {
        await persistContextCacheEntryAsync(
          pluginDataDir,
          conversationId,
          null,
          liveConversationTitle,
          !liveConversationTitle
        );
      }
    }
    let resolvedConversationTitle = liveConversationTitle;
    if (!convRpcSucceeded && includeConversationTitle && conversationId && pluginDataDir) {
      const cachedContextEntry = await readContextCacheEntryAsync(pluginDataDir, conversationId);
      resolvedConversationTitle = typeof cachedContextEntry?.conversationTitle === 'string'
        ? cachedContextEntry.conversationTitle.trim()
        : '';
    }
    return { conversationTitle: resolvedConversationTitle };
  }

  let lsEnvSource = candidates[0]?.source || 'none';

  let liveData = null;
  let runtimeTelemetry = null;
  let liveConversationTitle = '';
  let convRpcSucceeded = false;
  let conversationNotFound = false;
  let lsReachable = false;
  let warning = '';

  for (const cand of candidates) {
    const { host, port } = parseHostPort(cand.lsAddr);
    if (isNaN(port) || port <= 0 || !host) continue;

    const shouldFetchTitle = Boolean(
      includeConversationTitle &&
      conversationId &&
      !convRpcSucceeded &&
      !(sessionProduct === 'antigravity' && cand.source === 'cli_ls_env')
    );

    let statusErr = null;
    const [statusRes, summaryRes, modelsRes, pagedRuntime, convRes] = await Promise.all([
      requestUserStatus(port, cand.csrfToken, host, cand.preferHttps).catch((err) => {
        statusErr = err;
        return null;
      }),
      requestQuotaSummary(port, cand.csrfToken, host, cand.preferHttps).catch(() => null),
      requestAvailableModels(port, cand.csrfToken, host, cand.preferHttps).catch(() => null),
      fetchPaginatedRuntimeTelemetryAsync({
        port,
        csrfToken: cand.csrfToken,
        host,
        preferHttps: cand.preferHttps,
        conversationId,
        requestFn: requestTrajectoryGeneratorMetadataFn
      }).catch(() => ({ telemetry: null, notFound: false, rpcOk: false })),
      shouldFetchTitle
        ? Promise.resolve(requestConversationFn(port, cand.csrfToken, conversationId, host, cand.preferHttps)).catch(() => null)
        : Promise.resolve(null)
    ]);

    if (shouldFetchTitle && convRes) {
      convRpcSucceeded = true;
      liveConversationTitle = extractConversationTitle(convRes);
    }

    const anyQuotaRpcOk = Boolean(statusRes || summaryRes || modelsRes);
    const runtimeRpcContacted = Boolean(pagedRuntime?.rpcOk || pagedRuntime?.notFound);
    if (!anyQuotaRpcOk && !runtimeRpcContacted) {
      if (statusErr?.message) warning = statusErr.message;
      continue;
    }

    lsReachable = true;
    lsEnvSource = cand.source;
    warning = '';
    conversationNotFound = Boolean(pagedRuntime?.notFound);
    if (pagedRuntime?.telemetry) {
      runtimeTelemetry = pagedRuntime.telemetry;
    }

    // 若環境變數有效連線且尚未持久化到 plugin_data/ls_env.json，則安全備份
    if (cand.source === 'env' && pluginLsEnvPath) {
      try {
        const existingEnv = await readJsonSafeAsync(pluginLsEnvPath);
        if (existingEnv?.ls_address !== cand.lsAddr || existingEnv?.csrf_token !== cand.csrfToken) {
          await writeFileAndVerifyNoBOM(
            pluginLsEnvPath,
            JSON.stringify({
              ls_address: cand.lsAddr,
              csrf_token: cand.csrfToken,
              prefer_https: cand.preferHttps,
              updatedAt: Date.now()
            }, null, 2)
          );
          if (process.platform !== 'win32') {
            try { fs.chmodSync(pluginLsEnvPath, 0o600); } catch (_) {}
          }
        }
      } catch (_) {}
    }

    if (anyQuotaRpcOk) {
      const userStatus = statusRes?.userStatus || {};
      const now = Date.now();
      const allModels = parseUserStatusModels(userStatus, now);

      const weekly = summaryRes ? parseWeeklyBuckets(summaryRes) : {};
      const shortTerm = summaryRes ? parseShortTermBuckets(summaryRes) : {};
      const modelPools = summaryRes ? parseModelPools(summaryRes) : {};
      const inferredPools = inferModelPoolsFromModels(allModels, shortTerm);
      for (const [k, pool] of Object.entries(inferredPools)) {
        if (!modelPools[k]) modelPools[k] = pool;
      }
      const modelLimits = modelsRes ? parseModelLimits(modelsRes) : {};
      const modelLimitsUpdatedAt = Object.keys(modelLimits).length > 0 ? now : 0;

      liveData = {
        models: allModels,
        weekly,
        shortTerm,
        modelPools,
        modelLimits,
        ...(modelLimitsUpdatedAt > 0 ? { modelLimitsUpdatedAt } : {}),
        updatedAt: now,
        lsUpdatedAt: now,
        email: userStatus.email || '',
        planTier: userStatus.userTier?.name || '',
        planStatus: userStatus.planStatus || {}
      };
    }

    break;
  }

  const shouldClearCachedTitle = Boolean(convRpcSucceeded && !liveConversationTitle);
  if ((runtimeTelemetry || liveConversationTitle || shouldClearCachedTitle) && conversationId && pluginDataDir) {
    await persistContextCacheEntryAsync(pluginDataDir, conversationId, runtimeTelemetry, liveConversationTitle, shouldClearCachedTitle);
  }

  let cachedContextEntry = null;
  const needCachedCtx = Boolean(
    conversationId &&
    pluginDataDir &&
    ((!runtimeTelemetry && !conversationNotFound) || (includeConversationTitle && !convRpcSucceeded))
  );
  if (needCachedCtx) {
    cachedContextEntry = await readContextCacheEntryAsync(pluginDataDir, conversationId);
  }

  let runtimeTelemetrySource = runtimeTelemetry ? 'live' : 'none';
  if (!runtimeTelemetry && conversationId) {
    if (hasUsefulRuntimeTelemetry(cachedContextEntry) && !conversationNotFound) {
      runtimeTelemetry = cachedContextEntry;
      runtimeTelemetrySource = 'plugin_cache';
    }
    if (!runtimeTelemetry) {
      runtimeTelemetry = await readCliCtxTelemetryFallbackAsync(homeDir, conversationId);
      if (runtimeTelemetry) {
        runtimeTelemetrySource = 'cli_ctx';
      }
    } else if (!hasPromptInputUsage(runtimeTelemetry.usage)) {
      const cliFallback = await readCliCtxTelemetryFallbackAsync(homeDir, conversationId);
      if (cliFallback?.hasCacheBreakdown && hasPromptInputUsage(cliFallback.usage)) {
        runtimeTelemetry = {
          ...runtimeTelemetry,
          usage: cliFallback.usage,
          hasCacheBreakdown: true,
          usageUpdatedAt: cliFallback.usageUpdatedAt || 0
        };
      }
    }
  }

  const resolvedConversationTitle = convRpcSucceeded
    ? liveConversationTitle
    : (includeConversationTitle && typeof cachedContextEntry?.conversationTitle === 'string'
        ? cachedContextEntry.conversationTitle.trim()
        : '');

  if (liveData) {
    if (pluginQuotaCachePath) {
      try {
        const prev = await readJsonSafeAsync(pluginQuotaCachePath);
        if (prev) {
          liveData = mergeQuotaCacheSnapshots(prev, liveData);
        }
        await writeFileAndVerifyNoBOM(pluginQuotaCachePath, JSON.stringify(liveData, null, 2));
      } catch (_) {}
    }
    return {
      cache: liveData,
      runtimeTelemetry,
      runtimeTelemetrySource,
      conversationTitle: resolvedConversationTitle,
      conversationNotFound,
      telemetryStatus: {
        lsConnected: true,
        lsEnvSource,
        source: 'live',
        warning: ''
      }
    };
  }

  const [pluginCache, cliCache] = await Promise.all([
    pluginQuotaCachePath ? readJsonSafeAsync(pluginQuotaCachePath) : Promise.resolve(null),
    readJsonSafeAsync(cliQuotaCachePath)
  ]);

  if (pluginCache && cliCache) {
    const pluginTs = Number(pluginCache.lsUpdatedAt || pluginCache.updatedAt || 0);
    const cliTs = Number(cliCache.lsUpdatedAt || cliCache.updatedAt || 0);
    if (cliTs > pluginTs) {
      return {
        cache: cliCache,
        runtimeTelemetry,
        runtimeTelemetrySource,
        conversationTitle: resolvedConversationTitle,
        conversationNotFound,
        telemetryStatus: {
          lsConnected: lsReachable,
          lsEnvSource,
          source: 'cli_cache',
          warning
        }
      };
    }
    return {
      cache: pluginCache,
      runtimeTelemetry,
      runtimeTelemetrySource,
      conversationTitle: resolvedConversationTitle,
      conversationNotFound,
      telemetryStatus: {
        lsConnected: lsReachable,
        lsEnvSource,
        source: 'plugin_cache',
        warning
      }
    };
  }

  if (pluginCache) {
    return {
      cache: pluginCache,
      runtimeTelemetry,
      runtimeTelemetrySource,
      conversationTitle: resolvedConversationTitle,
      conversationNotFound,
      telemetryStatus: {
        lsConnected: lsReachable,
        lsEnvSource,
        source: 'plugin_cache',
        warning
      }
    };
  }

  if (cliCache) {
    return {
      cache: cliCache,
      runtimeTelemetry,
      runtimeTelemetrySource,
      conversationTitle: resolvedConversationTitle,
      conversationNotFound,
      telemetryStatus: {
        lsConnected: lsReachable,
        lsEnvSource,
        source: 'cli_cache',
        warning
      }
    };
  }

  return {
    cache: null,
    runtimeTelemetry,
    runtimeTelemetrySource,
    conversationTitle: resolvedConversationTitle,
    conversationNotFound,
    telemetryStatus: {
      lsConnected: lsReachable,
      lsEnvSource,
      source: 'public_only',
      warning
    }
  };
}
