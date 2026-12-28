import fs from 'node:fs';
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
  discoverDaemonCandidatesAsync,
  extractConversationTitle,
  extractDetailedRuntimeContext,
  fetchPaginatedTrajectoryMetadataAsync,
  hasPositiveUsage,
  hasPromptInputUsage,
  inferModelPoolsFromModels,
  isSameUsageSnapshot,
  mergeQuotaCacheSnapshots,
  mergeRuntimeTelemetry,
  normalizeCumulativeUsage,
  parseAnnotationPbtxtTitle,
  parseHostPort,
  parseModelPools,
  parseUserStatusModels,
  readAnnotationTitleAsync,
  requestConversation,
  sanitizeModelPools
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/ls-rpc.mjs';
import {
  normalizeUsageSnapshot,
  resolveBestCumulativeUsage
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/context.mjs';
import {
  isDifferentAccount,
  sanitizeConversationId
} from '../../skills/agy-cli-statusline/scripts/lib/core/normalize.mjs';
import {
  readJsonSafeAsync,
  writeFileAndVerifyNoBOM
} from '../../skills/agy-cli-statusline/scripts/lib/core/fs-utils.mjs';
import {
  sanitizeConversationTitle
} from '../../skills/agy-cli-statusline/scripts/lib/renderers/ansi.mjs';

export {
  extractConversationTitle,
  extractDetailedRuntimeContext,
  mergeRuntimeTelemetry,
  parseAnnotationPbtxtTitle,
  parseHostPort,
  readAnnotationTitleAsync,
  requestConversation
};

const MAX_CONTEXT_CACHE_ENTRIES = 20;
const runtimeCursorCache = new Map();

export function resetLsTelemetryMemoryCache() {
  runtimeCursorCache.clear();
}

function setRuntimeCursorCacheEntry(conversationId, entry) {
  if (!conversationId) return;
  runtimeCursorCache.delete(conversationId);
  runtimeCursorCache.set(conversationId, entry);
  if (runtimeCursorCache.size > MAX_CONTEXT_CACHE_ENTRIES) {
    const oldestKey = runtimeCursorCache.keys().next().value;
    if (oldestKey) runtimeCursorCache.delete(oldestKey);
  }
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
  const cached = runtimeCursorCache.get(conversationId) || {
    nextOffset: 0,
    settledCount: 0,
    settledCumulativeUsage: null,
    telemetry: null
  };
  const canResumeSettled =
    Number.isInteger(cached.settledCount) &&
    cached.settledCount >= 0 &&
    cached.settledCount === Math.max(0, Number(cached.nextOffset || 0) - 1);
  // 重讀最後一筆（nextOffset - 1），避免串流生成中只取得 maxContextTokens 後游標推進導致漏讀後續補齊的 usage 與 breakdown
  const startOffset = canResumeSettled
    ? cached.settledCount
    : (cached.nextOffset > 0 ? cached.nextOffset - 1 : 0);
  const paged = await fetchPaginatedTrajectoryMetadataAsync({
    port,
    csrfToken,
    host,
    preferHttps,
    conversationId,
    startOffset,
    initialTelemetry: cached.telemetry || null,
    initialSettledCount: canResumeSettled ? cached.settledCount : 0,
    initialSettledCumulative: canResumeSettled ? cached.settledCumulativeUsage : null,
    requestFn
  });

  const nextOffset = Math.max(Number(cached.nextOffset || 0), Number(paged.nextOffset || 0));
  if (paged.telemetry || nextOffset > (cached.nextOffset || 0)) {
    setRuntimeCursorCacheEntry(conversationId, {
      nextOffset,
      settledCount: Number.isInteger(paged.settledCount) ? paged.settledCount : (cached.settledCount || 0),
      settledCumulativeUsage: paged.settledCumulativeUsage || cached.settledCumulativeUsage || null,
      telemetry: paged.telemetry
    });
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
  if (!pluginDataDir || !conversationId) return null;
  const cleanTitle = typeof conversationTitle === 'string' ? conversationTitle.trim() : '';
  const hasUsefulTelemetry = hasUsefulRuntimeTelemetry(telemetry);
  if (!hasUsefulTelemetry && !cleanTitle && !clearConversationTitle) return null;

  const cachePath = path.join(pluginDataDir, 'context_cache.json');
  try {
    const existing = (await readJsonSafeAsync(cachePath)) || {};
    const contexts = (existing.contexts && typeof existing.contexts === 'object' && !Array.isArray(existing.contexts))
      ? { ...existing.contexts }
      : {};
    const prevEntry = (contexts[conversationId] && typeof contexts[conversationId] === 'object') ? contexts[conversationId] : null;
    if (clearConversationTitle && !hasUsefulTelemetry && (!prevEntry || typeof prevEntry.conversationTitle !== 'string' || !prevEntry.conversationTitle)) {
      return prevEntry;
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
    const prevEventAt = Number(prevEntry?.usageEventAt || 0) || 0;
    const incomingEventAt = Number(telemetry?.usageEventTimestampMs || telemetry?.usageEventAt || 0) || 0;
    let usageUpdatedAt = 0;
    let usageEventAt = 0;
    if (hasUsefulTelemetry && hasPromptInputUsage(telemetry?.usage)) {
      const sameUsage = isSameUsageSnapshot(prevEntry?.usage, telemetry.usage);
      usageUpdatedAt = (!sameUsage || !prevUsageUpdatedAt)
        ? Date.now()
        : prevUsageUpdatedAt;
      if (incomingEventAt > 0) {
        usageEventAt = incomingEventAt;
      } else if (sameUsage) {
        usageEventAt = prevEventAt;
      }
    } else if (hasPromptInputUsage(baseEntry.usage)) {
      usageUpdatedAt = prevUsageUpdatedAt || Number(prevEntry?.updatedAt || 0) || Date.now();
      usageEventAt = prevEventAt;
    }

    const cumulativeUsage = resolveBestCumulativeUsage({
      lsCumulative: telemetry?.cumulativeUsage || null,
      transcriptCumulative: prevEntry?.cumulativeUsage || null
    });

    let persistedEntry = null;
    if (!hasUsefulRuntimeTelemetry(baseEntry) && !resolvedTitle && !cumulativeUsage) {
      delete contexts[conversationId];
    } else {
      const {
        usageUpdatedAt: _ignoredPrevUsageTs,
        usageEventAt: _ignoredPrevEventTs,
        usageEventTimestampMs: _ignoredRuntimeEventTs,
        cumulativeUsage: _ignoredPrevCumulative,
        ...cleanBaseEntry
      } = baseEntry;
      persistedEntry = {
        ...cleanBaseEntry,
        ...(usageUpdatedAt > 0 ? { usageUpdatedAt } : {}),
        ...(usageEventAt > 0 ? { usageEventAt } : {}),
        ...(cumulativeUsage ? { cumulativeUsage } : {}),
        ...(resolvedTitle ? { conversationTitle: resolvedTitle } : {}),
        updatedAt: Date.now()
      };
      contexts[conversationId] = persistedEntry;
    }

    const sorted = Object.entries(contexts)
      .filter(([, v]) => v && typeof v === 'object')
      .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
      .slice(0, MAX_CONTEXT_CACHE_ENTRIES);
    const pruned = {};
    for (const [k, v] of sorted) pruned[k] = v;

    await writeFileAndVerifyNoBOM(cachePath, JSON.stringify({ version: 1, contexts: pruned }, null, 2));
    return persistedEntry;
  } catch (_) {
    return null;
  }
}

function isCliOnlyLsSource(source) {
  return source === 'cli_ls_env' || source === 'cli_plugin_data' || source === 'cli_daemon';
}

function isAppOnlyLsSource(source) {
  return source === 'app_daemon';
}

function shouldSkipCandidateForProduct(sessionProduct, source) {
  if (sessionProduct === 'antigravity' && isCliOnlyLsSource(source)) return true;
  if (sessionProduct === 'antigravity-cli' && isAppOnlyLsSource(source)) return true;
  return false;
}

async function buildLsEndpointCandidatesAsync({ env, homeDir, pluginLsEnvPath, cliPluginLsEnvPath, cliLsEnvPath }) {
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
  const [daemonCandidates, cliDaemonCandidates] = await Promise.all([
    discoverDaemonCandidatesAsync(path.join(homeDir, '.gemini', 'antigravity', 'daemon'), {
      source: 'app_daemon',
      isAppOnly: true
    }),
    discoverDaemonCandidatesAsync(path.join(homeDir, '.gemini', 'antigravity-cli', 'daemon'), {
      source: 'cli_daemon',
      isAppOnly: false
    })
  ]);
  for (const dc of daemonCandidates) {
    pushCandidate(dc.lsAddr, dc.csrfToken, dc.preferHttps, dc.source);
  }
  for (const dc of cliDaemonCandidates) {
    pushCandidate(dc.lsAddr, dc.csrfToken, dc.preferHttps, dc.source);
  }
  if (pluginLsEnvPath) {
    const saved = await readJsonSafeAsync(pluginLsEnvPath);
    pushCandidate(saved?.ls_address, saved?.csrf_token, saved?.prefer_https, 'plugin_data');
  }
  if (
    cliPluginLsEnvPath &&
    (!pluginLsEnvPath || path.resolve(cliPluginLsEnvPath) !== path.resolve(pluginLsEnvPath))
  ) {
    const cliPluginSaved = await readJsonSafeAsync(cliPluginLsEnvPath);
    pushCandidate(cliPluginSaved?.ls_address, cliPluginSaved?.csrf_token, cliPluginSaved?.prefer_https, 'cli_plugin_data');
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
  const cliCumulativeUsage = resolveBestCumulativeUsage({
    lsCumulative: normalizeCumulativeUsage(cliCtx.runtime_cumulative_usage),
    transcriptCumulative: normalizeCumulativeUsage(cliCtx.transcript_cumulative?.cumulativeUsage),
    metaCumulative: normalizeCumulativeUsage(cliCtx.current_usage_cumulative)
  });
  if (totalIn <= 0 && maxCtx <= 0 && detailedInputTotal <= 0 && !cliCumulativeUsage) return null;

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
    usageEventAt: useRuntimeUsage ? (Number(cliCtx.runtime_usage_event_at || 0) || 0) : 0,
    ...(cliCumulativeUsage ? { cumulativeUsage: cliCumulativeUsage } : {}),
    tokenBreakdown: [],
    contextWindowSize: Number(cliCtx.context_window_size || 0) || 0,
    usedPercentage: Number(cliCtx.used_percentage || 0) || 0,
    usedPercentageVersion: typeof cliCtx.used_percentage_version === 'string' ? cliCtx.used_percentage_version : '',
    usedPercentageModel: typeof cliCtx.used_percentage_model === 'string' ? cliCtx.used_percentage_model : ''
  };
}

async function readCliCtxTitleFallbackAsync(homeDir, conversationId) {
  const safeConvId = sanitizeConversationId(conversationId);
  if (!homeDir || !safeConvId) return '';
  const cliCtxPath = path.join(homeDir, '.gemini', 'tmp', `ctx_${safeConvId}.json`);
  const cliCtx = await readJsonSafeAsync(cliCtxPath);
  if (!cliCtx || typeof cliCtx !== 'object') return '';
  return sanitizeConversationTitle(cliCtx.conversation_title);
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
  const cliPluginLsEnvPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline', 'ls_env.json');
  const cliQuotaCachePath = path.join(homeDir, '.gemini', 'tmp', 'real_quota_cache.json');
  const cliLsEnvPath = path.join(homeDir, '.gemini', 'tmp', 'antigravity_ls_env.json');

  const candidates = await buildLsEndpointCandidatesAsync({ env, homeDir, pluginLsEnvPath, cliPluginLsEnvPath, cliLsEnvPath });

  if (titleOnly) {
    let liveConversationTitle = '';
    let convRpcSucceeded = false;
    if (includeConversationTitle && conversationId) {
      for (const cand of candidates) {
        if (shouldSkipCandidateForProduct(sessionProduct, cand.source)) continue;
        const { host, port } = parseHostPort(cand.lsAddr);
        if (isNaN(port) || port <= 0 || !host) continue;
        const convRes = await Promise.resolve(
          requestConversationFn(port, cand.csrfToken, conversationId, host, cand.preferHttps)
        ).catch(() => null);
        if (convRes) {
          convRpcSucceeded = true;
          const candTitle = extractConversationTitle(convRes);
          if (candTitle) {
            liveConversationTitle = candTitle;
            break;
          }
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
    if (!convRpcSucceeded && includeConversationTitle && conversationId) {
      const annInfo = await readAnnotationTitleAsync(homeDir, conversationId, sessionProduct || 'antigravity');
      resolvedConversationTitle = annInfo.title;
      if (!resolvedConversationTitle && pluginDataDir) {
        const cachedContextEntry = await readContextCacheEntryAsync(pluginDataDir, conversationId);
        resolvedConversationTitle = typeof cachedContextEntry?.conversationTitle === 'string'
          ? cachedContextEntry.conversationTitle.trim()
          : '';
      }
      if (!resolvedConversationTitle && sessionProduct !== 'antigravity') {
        resolvedConversationTitle = await readCliCtxTitleFallbackAsync(homeDir, conversationId);
      }
    }
    return { conversationTitle: resolvedConversationTitle };
  }

  let lsEnvSource = candidates[0]?.source || 'none';

  let liveData = null;
  let runtimeTelemetry = null;
  let liveConversationTitle = '';
  let convRpcSucceeded = false;
  let runtimeRpcSucceeded = false;
  let sawAnyRuntimeNotFound = false;
  let conversationNotFound = false;
  let lsReachable = false;
  let warning = '';
  const attemptedTitleKeys = new Set();
  const attemptedRuntimeKeys = new Set();

  for (const cand of candidates) {
    const { host, port } = parseHostPort(cand.lsAddr);
    if (isNaN(port) || port <= 0 || !host) continue;

    const skipByProductIsolation = shouldSkipCandidateForProduct(sessionProduct, cand.source);
    const candKey = `${cand.lsAddr}|${cand.csrfToken}`;
    const shouldFetchRuntime = Boolean(conversationId && !skipByProductIsolation);
    if (shouldFetchRuntime) {
      attemptedRuntimeKeys.add(candKey);
    }
    const shouldFetchTitle = Boolean(
      includeConversationTitle &&
      conversationId &&
      !liveConversationTitle &&
      !skipByProductIsolation
    );
    if (shouldFetchTitle) {
      attemptedTitleKeys.add(candKey);
    }

    let statusErr = null;
    const [statusRes, summaryRes, modelsRes, pagedRuntime, convRes] = await Promise.all([
      requestUserStatus(port, cand.csrfToken, host, cand.preferHttps).catch((err) => {
        statusErr = err;
        return null;
      }),
      requestQuotaSummary(port, cand.csrfToken, host, cand.preferHttps).catch(() => null),
      requestAvailableModels(port, cand.csrfToken, host, cand.preferHttps).catch(() => null),
      shouldFetchRuntime
        ? fetchPaginatedRuntimeTelemetryAsync({
            port,
            csrfToken: cand.csrfToken,
            host,
            preferHttps: cand.preferHttps,
            conversationId,
            requestFn: requestTrajectoryGeneratorMetadataFn
          }).catch(() => ({ telemetry: null, notFound: false, rpcOk: false }))
        : Promise.resolve({ telemetry: null, notFound: false, rpcOk: false }),
      shouldFetchTitle
        ? Promise.resolve(requestConversationFn(port, cand.csrfToken, conversationId, host, cand.preferHttps)).catch(() => null)
        : Promise.resolve(null)
    ]);

    if (shouldFetchTitle && convRes) {
      convRpcSucceeded = true;
      const candTitle = extractConversationTitle(convRes);
      if (candTitle) {
        liveConversationTitle = candTitle;
      }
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
    if (pagedRuntime?.rpcOk) {
      runtimeRpcSucceeded = true;
    } else if (pagedRuntime?.notFound) {
      sawAnyRuntimeNotFound = true;
    }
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
      const modelPools = summaryRes ? sanitizeModelPools(parseModelPools(summaryRes)) : {};
      const inferredPools = inferModelPoolsFromModels(allModels, shortTerm, modelPools);
      for (const [k, pool] of Object.entries(inferredPools)) {
        if (!modelPools[k]) modelPools[k] = pool;
      }
      const modelLimits = modelsRes ? parseModelLimits(modelsRes) : {};
      const modelLimitsUpdatedAt = Object.keys(modelLimits).length > 0 ? now : 0;
      const cleanModelPools = sanitizeModelPools(modelPools, { models: allModels, modelLimits });

      liveData = {
        models: allModels,
        weekly,
        shortTerm,
        modelPools: cleanModelPools,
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

  // 若主候選 LS 已回應配額，但尚未取得對應產品實例之對話標題或執行期脈絡，向其餘尚未嘗試之合法候選 LS 補查
  const needFollowUpRuntime = Boolean(conversationId && !runtimeRpcSucceeded);
  const needFollowUpTitle = Boolean(includeConversationTitle && conversationId && !liveConversationTitle);
  if (needFollowUpRuntime || needFollowUpTitle) {
    for (const cand of candidates) {
      const key = `${cand.lsAddr}|${cand.csrfToken}`;
      if (shouldSkipCandidateForProduct(sessionProduct, cand.source)) continue;
      const { host, port } = parseHostPort(cand.lsAddr);
      if (isNaN(port) || port <= 0 || !host) continue;

      const doRuntime = Boolean(conversationId && !runtimeRpcSucceeded && !attemptedRuntimeKeys.has(key));
      const doTitle = Boolean(includeConversationTitle && conversationId && !liveConversationTitle && !attemptedTitleKeys.has(key));
      if (!doRuntime && !doTitle) continue;
      if (doRuntime) attemptedRuntimeKeys.add(key);
      if (doTitle) attemptedTitleKeys.add(key);

      const [followRuntime, convRes] = await Promise.all([
        doRuntime
          ? fetchPaginatedRuntimeTelemetryAsync({
              port,
              csrfToken: cand.csrfToken,
              host,
              preferHttps: cand.preferHttps,
              conversationId,
              requestFn: requestTrajectoryGeneratorMetadataFn
            }).catch(() => ({ telemetry: null, notFound: false, rpcOk: false }))
          : Promise.resolve(null),
        doTitle
          ? Promise.resolve(requestConversationFn(port, cand.csrfToken, conversationId, host, cand.preferHttps)).catch(() => null)
          : Promise.resolve(null)
      ]);

      if (followRuntime) {
        if (followRuntime.rpcOk) {
          runtimeRpcSucceeded = true;
        } else if (followRuntime.notFound) {
          sawAnyRuntimeNotFound = true;
        }
        if (followRuntime.telemetry) {
          runtimeTelemetry = followRuntime.telemetry;
        }
      }
      if (convRes) {
        convRpcSucceeded = true;
        const candTitle = extractConversationTitle(convRes);
        if (candTitle) {
          liveConversationTitle = candTitle;
        }
      }
      if ((!conversationId || runtimeRpcSucceeded) && (!includeConversationTitle || !conversationId || liveConversationTitle)) {
        break;
      }
    }
  }
  conversationNotFound = Boolean(sawAnyRuntimeNotFound && !runtimeRpcSucceeded);

  const shouldClearCachedTitle = Boolean(convRpcSucceeded && !liveConversationTitle);
  let persistedContextEntry = null;
  if ((runtimeTelemetry || liveConversationTitle || shouldClearCachedTitle) && conversationId && pluginDataDir) {
    persistedContextEntry = await persistContextCacheEntryAsync(
      pluginDataDir,
      conversationId,
      runtimeTelemetry,
      liveConversationTitle,
      shouldClearCachedTitle
    );
  }

  const needBreakdownOrUsageFill = Boolean(
    runtimeTelemetry &&
    (
      !Array.isArray(runtimeTelemetry.tokenBreakdown) ||
      runtimeTelemetry.tokenBreakdown.length === 0 ||
      !hasPromptInputUsage(runtimeTelemetry.usage)
    )
  );
  let cachedContextEntry = persistedContextEntry;
  const needCachedCtx = Boolean(
    conversationId &&
    pluginDataDir &&
    !cachedContextEntry &&
    (((!runtimeTelemetry || needBreakdownOrUsageFill) && !conversationNotFound) || (includeConversationTitle && !convRpcSucceeded))
  );
  if (needCachedCtx) {
    cachedContextEntry = await readContextCacheEntryAsync(pluginDataDir, conversationId);
  }

  // 當 LS 正處於新步驟串流期並清空舊步驟 tokenBreakdown 時，從同對話 context_cache.json 回補既有明細與 usage，防止 2.0 畫面閃滅
  if (runtimeTelemetry && !conversationNotFound && needBreakdownOrUsageFill && cachedContextEntry) {
    const filled = mergeRuntimeTelemetry(cachedContextEntry, runtimeTelemetry);
    runtimeTelemetry = {
      ...filled,
      ...(cachedContextEntry.usageUpdatedAt && !runtimeTelemetry.usageUpdatedAt ? { usageUpdatedAt: cachedContextEntry.usageUpdatedAt } : {}),
      ...(cachedContextEntry.usageEventAt && !runtimeTelemetry.usageEventAt && !runtimeTelemetry.usageEventTimestampMs ? { usageEventAt: cachedContextEntry.usageEventAt } : {}),
      ...(runtimeTelemetry.contextWindowSize ? { contextWindowSize: runtimeTelemetry.contextWindowSize } : {})
    };
    const curCursor = runtimeCursorCache.get(conversationId) || {
      nextOffset: 0,
      settledCount: 0,
      settledCumulativeUsage: null,
      telemetry: null
    };
    setRuntimeCursorCacheEntry(conversationId, {
      ...curCursor,
      nextOffset: curCursor.nextOffset,
      telemetry: runtimeTelemetry
    });
  }

  let runtimeTelemetrySource = runtimeTelemetry ? (runtimeRpcSucceeded ? 'live' : 'memory_cache') : 'none';
  if (!runtimeTelemetry && conversationId) {
    if (hasUsefulRuntimeTelemetry(cachedContextEntry) && !conversationNotFound) {
      runtimeTelemetry = cachedContextEntry;
      runtimeTelemetrySource = 'plugin_cache';
    }
    if (!runtimeTelemetry) {
      runtimeTelemetry = await readCliCtxTelemetryFallbackAsync(homeDir, conversationId);
      if (runtimeTelemetry) {
        runtimeTelemetrySource = 'cli_ctx';
        if (!conversationNotFound && Array.isArray(cachedContextEntry?.tokenBreakdown) && cachedContextEntry.tokenBreakdown.length > 0) {
          runtimeTelemetry = {
            ...runtimeTelemetry,
            tokenBreakdown: cachedContextEntry.tokenBreakdown
          };
        }
      }
    } else if (!hasPromptInputUsage(runtimeTelemetry.usage)) {
      const cliFallback = await readCliCtxTelemetryFallbackAsync(homeDir, conversationId);
      if (cliFallback?.hasCacheBreakdown && hasPromptInputUsage(cliFallback.usage)) {
        const mergedCum = resolveBestCumulativeUsage({
          lsCumulative: runtimeTelemetry.cumulativeUsage,
          transcriptCumulative: cliFallback.cumulativeUsage
        });
        runtimeTelemetry = {
          ...runtimeTelemetry,
          usage: cliFallback.usage,
          hasCacheBreakdown: true,
          usageUpdatedAt: cliFallback.usageUpdatedAt || 0,
          ...(cliFallback.usageEventAt ? { usageEventAt: cliFallback.usageEventAt } : {}),
          ...(mergedCum ? { cumulativeUsage: mergedCum } : {})
        };
      }
    }
  }

  let resolvedConversationTitle = convRpcSucceeded ? liveConversationTitle : '';
  if (!convRpcSucceeded && includeConversationTitle && conversationId) {
    const annInfo = await readAnnotationTitleAsync(homeDir, conversationId, sessionProduct || 'antigravity');
    resolvedConversationTitle = annInfo.title;
    if (!resolvedConversationTitle && typeof cachedContextEntry?.conversationTitle === 'string') {
      resolvedConversationTitle = cachedContextEntry.conversationTitle.trim();
    }
    if (!resolvedConversationTitle && sessionProduct !== 'antigravity') {
      resolvedConversationTitle = await readCliCtxTitleFallbackAsync(homeDir, conversationId);
    }
  }

  if (liveData) {
    let prev = null;
    if (pluginQuotaCachePath) {
      try {
        prev = await readJsonSafeAsync(pluginQuotaCachePath);
      } catch (_) {}
    }
    liveData = mergeQuotaCacheSnapshots(prev, liveData);
    if (pluginQuotaCachePath) {
      try {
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

  const sanitizeFallbackCache = (snapshot, catalogContext = snapshot) => {
    if (!snapshot || typeof snapshot !== 'object') return snapshot;
    if (snapshot.modelPools === undefined) return snapshot;
    const cleanPools = sanitizeModelPools(snapshot.modelPools, catalogContext);
    if (
      snapshot.modelPools &&
      typeof snapshot.modelPools === 'object' &&
      !Array.isArray(snapshot.modelPools) &&
      Object.keys(cleanPools).length === Object.keys(snapshot.modelPools).length
    ) {
      return snapshot;
    }
    return { ...snapshot, modelPools: cleanPools };
  };

  const mergeFallbackCatalog = (primary, secondary) => {
    const cleanPrimary = sanitizeFallbackCache(primary);
    if (!cleanPrimary || !secondary || isDifferentAccount(cleanPrimary.email, secondary.email)) {
      return cleanPrimary;
    }
    const mergedCatalogContext = {
      modelLimits: {
        ...(secondary.modelLimits && typeof secondary.modelLimits === 'object' && !Array.isArray(secondary.modelLimits) ? secondary.modelLimits : {}),
        ...(cleanPrimary.modelLimits && typeof cleanPrimary.modelLimits === 'object' && !Array.isArray(cleanPrimary.modelLimits) ? cleanPrimary.modelLimits : {})
      },
      models: {
        ...(secondary.models && typeof secondary.models === 'object' && !Array.isArray(secondary.models) ? secondary.models : {}),
        ...(cleanPrimary.models && typeof cleanPrimary.models === 'object' && !Array.isArray(cleanPrimary.models) ? cleanPrimary.models : {})
      }
    };
    const sanitizedPrimary = sanitizeFallbackCache(cleanPrimary, mergedCatalogContext);
    const primaryHasLimits = Boolean(sanitizedPrimary.modelLimits && typeof sanitizedPrimary.modelLimits === 'object' && !Array.isArray(sanitizedPrimary.modelLimits) && Object.keys(sanitizedPrimary.modelLimits).length > 0);
    const secondaryHasLimits = Boolean(secondary.modelLimits && typeof secondary.modelLimits === 'object' && !Array.isArray(secondary.modelLimits) && Object.keys(secondary.modelLimits).length > 0);
    const cleanPrimaryPools = sanitizeModelPools(sanitizedPrimary.modelPools, mergedCatalogContext);
    const cleanSecondaryPools = sanitizeModelPools(secondary.modelPools, mergedCatalogContext);
    const primaryHasPools = Object.keys(cleanPrimaryPools).length > 0;
    const secondaryHasPools = Object.keys(cleanSecondaryPools).length > 0;
    if ((primaryHasLimits || !secondaryHasLimits) && (primaryHasPools || !secondaryHasPools)) {
      return sanitizedPrimary;
    }
    return {
      ...sanitizedPrimary,
      ...(!primaryHasLimits && secondaryHasLimits
        ? {
            modelLimits: secondary.modelLimits,
            ...(secondary.modelLimitsUpdatedAt ? { modelLimitsUpdatedAt: secondary.modelLimitsUpdatedAt } : {})
          }
        : {}),
      ...(!primaryHasPools && secondaryHasPools ? { modelPools: cleanSecondaryPools } : {})
    };
  };

  if (pluginCache && cliCache) {
    const pluginTs = Number(pluginCache.lsUpdatedAt || pluginCache.updatedAt || 0);
    const cliTs = Number(cliCache.lsUpdatedAt || cliCache.updatedAt || 0);
    if (cliTs > pluginTs) {
      return {
        cache: mergeFallbackCatalog(cliCache, pluginCache),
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
      cache: mergeFallbackCatalog(pluginCache, cliCache),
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
      cache: sanitizeFallbackCache(pluginCache),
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
      cache: sanitizeFallbackCache(cliCache),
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
