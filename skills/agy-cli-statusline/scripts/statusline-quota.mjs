import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { dirname, join, resolve as resolvePath } from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

import {
  DEFAULT_COMPACTION_THRESHOLD,
  GITHUB_LATEST_RELEASE_URL,
  HOOK_VERSION,
  PLUGIN_PACKAGE_NAME,
  PLUGIN_REPO_URL,
  STEP_UP_INTERMEDIATE_THRESHOLD
} from './lib/core/constants.mjs';
import { isDirectExecution, readJsonSafeAsync, writeFileAndVerifyNoBOM } from './lib/core/fs-utils.mjs';
import {
  isDifferentAccount,
  normalizeLabelStyle,
  normalizeLanguage,
  sanitizeConversationId
} from './lib/core/normalize.mjs';
import { resolveInstalledPluginVersionAsync } from './lib/core/plugin-manifest.mjs';
import { withTimeout } from './lib/core/process-utils.mjs';
import { compareSemver, formatVersionTag, isVersionBehind, normalizeSemver } from './lib/core/semver.mjs';
import {
  getSettingsAsync,
  readStdin,
  resolveProjectPath,
  resolveRightEdgeWidth,
  resolveTerminalWidth
} from './lib/core/settings.mjs';
import { manageAccountMetaCacheAsync } from './lib/collectors/account.mjs';
import {
  calculateContextUsageAsync,
  computeSteppedCeiling,
  extractMetaCurrentUsage,
  extractModelCandidateKeys,
  parseCeilingValue,
  resolveCatalogEntry
} from './lib/collectors/context.mjs';
import {
  checkPluginUpdateAsync,
  extractArgsAfterExecutable,
  fetchLatestPluginReleaseAsync,
  hasNonInteractiveAgyFlag,
  isAgyProcessName,
  isHubAgyArgs,
  parseLinuxProcStat,
  parseMacPsLine,
  parseWinProcessChainJson,
  resolveAgySessionAsync,
  tokenizeCommandLine
} from './lib/collectors/plugin-update.mjs';
import { readAnnotationTitleAsync } from './lib/collectors/ls-rpc.mjs';
import {
  isOrchestratorModelName,
  isOrchestratorSession,
  readLatestTranscriptModelAsync,
  resolveConfiguredPlannerRef,
  resolveOrchestratorWrapperDisplayName,
  resolvePlannerCatalogModelRef,
  resolveRuntimeSessionPlannerRef
} from './lib/collectors/runtime-model.mjs';
import { extractMetricsAsync, getGitBranch, getGitDirty, startIndependentProbes } from './lib/collectors/probes.mjs';
import {
  hasQuotaWindowBackwardJump,
  mergeMetaQuotaBuckets,
  mergeQuotaBuckets,
  parseMetaQuota,
  resolveModelQuota,
  resolveQuotaPool,
  resolveWeeklyQuota,
  sanitizeModelPools,
  triggerQuotaUpdateIfNeededAsync,
  updateSuppressedMetaBuckets
} from './lib/collectors/quota.mjs';
import {
  formatAbsoluteResetTime,
  formatResetTime,
  formatSecondsToCountdown
} from './lib/collectors/time-format.mjs';
import { buildI18nDict, formatPluginUpdateNoticeLines } from './lib/metrics/i18n.mjs';
import { normalizeRightItems } from './lib/metrics/layout-utils.mjs';
import { ADJACENT_PAIRS, EMOJI_MAP, NERD_FONT_MAP } from './lib/metrics/registry.mjs';
import { getDisplayWidth, renderBarGraph, sanitizeConversationTitle, stripAnsi } from './lib/renderers/ansi.mjs';
import { getRenderer } from './lib/renderers/index.mjs';
import { preprocessAdjacentItems, renderStatusLine } from './lib/renderers/standard.mjs';

export {
  HOOK_VERSION,
  PLUGIN_REPO_URL,
  GITHUB_LATEST_RELEASE_URL,
  stripAnsi,
  getDisplayWidth,
  normalizeLanguage,
  normalizeLabelStyle,
  EMOJI_MAP,
  NERD_FONT_MAP,
  getGitBranch,
  getGitDirty,
  normalizeSemver,
  formatVersionTag,
  compareSemver,
  isVersionBehind,
  tokenizeCommandLine,
  isAgyProcessName,
  extractArgsAfterExecutable,
  hasNonInteractiveAgyFlag,
  isHubAgyArgs,
  parseMacPsLine,
  parseLinuxProcStat,
  parseWinProcessChainJson,
  resolveAgySessionAsync,
  resolveInstalledPluginVersionAsync,
  fetchLatestPluginReleaseAsync,
  checkPluginUpdateAsync,
  formatPluginUpdateNoticeLines,
  formatResetTime,
  formatSecondsToCountdown,
  formatAbsoluteResetTime,
  renderBarGraph,
  parseMetaQuota,
  mergeQuotaBuckets,
  triggerQuotaUpdateIfNeededAsync,
  resolveModelQuota,
  resolveWeeklyQuota,
  DEFAULT_COMPACTION_THRESHOLD,
  STEP_UP_INTERMEDIATE_THRESHOLD,
  parseCeilingValue,
  extractModelCandidateKeys,
  resolveCatalogEntry,
  computeSteppedCeiling,
  calculateContextUsageAsync,
  resolveTerminalWidth,
  extractMetricsAsync,
  buildI18nDict,
  ADJACENT_PAIRS,
  preprocessAdjacentItems,
  renderStatusLine
};

function resolveEffectiveCliModel(meta, settings, cache, currentFallback, runtimePlannerModel = '') {
  for (const cand of [meta?.model?.display_name, meta?.model?.id, currentFallback]) {
    if (typeof cand === 'string' && cand.trim() && isOrchestratorModelName(cand, cache)) {
      const resolved = resolveOrchestratorWrapperDisplayName(cand, cache, {
        settings,
        meta,
        runtimePlannerModel
      });
      if (resolved) return resolved;
    }
  }
  return currentFallback;
}

function hasPlaceholderPlannerRef(settings, meta) {
  if (typeof settings?.model === 'string' && /^MODEL_/i.test(settings.model.trim())) return true;
  for (const obj of [meta, settings, meta?.orchestrator, settings?.orchestrator]) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    const raw = obj.planner ?? obj.plannerModel ?? obj.planner_model ?? obj.plan ?? obj.planModel ?? obj.plan_model ?? obj.orchestratorModel ?? obj.orchestrator_model;
    const cand = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? (raw.model ?? raw.modelId ?? raw.model_id ?? raw.id) : '');
    if (typeof cand === 'string' && /^MODEL_/i.test(cand.trim())) return true;
  }
  return false;
}

async function resolveCliRuntimePlannerFallbackAsync({ homeDir, projectPath, conversationId, meta, settings, cache, fallbackModel }) {
  const needsCheck =
    isOrchestratorModelName(fallbackModel, cache) ||
    isOrchestratorModelName(meta?.model?.display_name, cache) ||
    isOrchestratorModelName(meta?.model?.id, cache) ||
    isOrchestratorModelName(settings?.model, cache);
  if (!needsCheck) return '';

  const explicitConfigured = resolveConfiguredPlannerRef(meta, settings, '', fallbackModel, {
    includeSettingsModelWrapper: false
  });
  if (explicitConfigured) return '';

  const settingsPaths = [
    join(homeDir, '.gemini', 'settings.json'),
    join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
    ...(projectPath ? [join(projectPath, '.gemini', 'settings.json')] : [])
  ];
  const statResults = await Promise.all(settingsPaths.map(p => fs.stat(p).catch(() => null)));
  let settingsTimestampMs = 0;
  for (const st of statResults) {
    if (st && Number.isFinite(st.mtimeMs) && st.mtimeMs > settingsTimestampMs) {
      settingsTimestampMs = Math.round(st.mtimeMs);
    }
  }

  const sessionsPath = join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline', 'sessions.json');
  const sessionsData = await readJsonSafeAsync(sessionsPath);
  const session = (conversationId && conversationId !== 'default' && sessionsData?.sessions && typeof sessionsData.sessions === 'object')
    ? sessionsData.sessions[conversationId] || null
    : null;

  let transcript = null;
  const trCandidates = [];
  if (typeof session?.transcriptPath === 'string' && session.transcriptPath.trim()) {
    trCandidates.push(session.transcriptPath.trim());
  }
  if (conversationId && conversationId !== 'default') {
    trCandidates.push(join(homeDir, '.gemini', 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
  }
  for (const trPath of trCandidates) {
    const res = await readLatestTranscriptModelAsync(trPath, cache);
    if (res?.exists && (res.plannerModel || res.model)) {
      transcript = res;
      break;
    }
  }

  return resolveRuntimeSessionPlannerRef({
    session,
    transcript,
    settingsTimestampMs,
    cache
  });
}

/**
 * 非同步輕量檢查已部署掛鉤是否過舊；僅於版本不同步或缺少版本中繼時，於背景獨立子行程執行同步，絕不阻塞主執行緒事件迴圈。
 * @param {string} homeDir
 * @param {string} projectPath
 * @param {string} deployedHooksDir
 */
async function maybeAutoSyncCliHooksIfStaleAsync(homeDir, projectPath, deployedHooksDir) {
  try {
    const standardManifestPath = join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_PACKAGE_NAME, 'plugin.json');
    const [hookMeta, stdManifest] = await Promise.all([
      readJsonSafeAsync(join(deployedHooksDir, '.hook-version.json')),
      readJsonSafeAsync(standardManifestPath)
    ]);
    const hookVer = typeof hookMeta?.pluginVersion === 'string' ? hookMeta.pluginVersion.trim() : '';
    const stdVer = typeof stdManifest?.version === 'string' ? stdManifest.version.trim().replace(/^v/i, '') : '';
    if (hookVer && hookVer !== 'unknown' && stdVer && hookVer === stdVer) {
      return;
    }
    const cliDeployPath = resolvePath(dirname(fileURLToPath(import.meta.url)), 'lib', 'core', 'cli-deploy.mjs');
    const proc = spawn(process.execPath, [cliDeployPath, '--auto-sync'], {
      env: {
        ...process.env,
        DISABLE_QUOTA_HOOK: '1',
        STATUSLINE_AUTO_SYNC_HOME: homeDir,
        STATUSLINE_AUTO_SYNC_WORKSPACE: projectPath || ''
      },
      stdio: 'ignore',
      detached: true,
      windowsHide: true
    });
    proc.on('error', () => {});
    proc.unref();
  } catch (_) {}
}

/**
 * 唯讀讀取目前對話於 CLI ctx、Hook sessions 與 2.0 context_cache 之快取對話標題。
 * @param {string} homeDir
 * @param {string} conversationId
 * @returns {Promise<{ title: string, updatedAt: number, source: string }>}
 */
async function readCachedConversationTitleAsync(homeDir, conversationId) {
  if (!homeDir || !conversationId || conversationId === 'default') {
    return { title: '', updatedAt: 0, source: '' };
  }
  const ctxPath = join(homeDir, '.gemini', 'tmp', `ctx_${conversationId}.json`);
  const cliSessionsPath = join(homeDir, '.gemini', 'antigravity-cli', 'plugin_data', PLUGIN_PACKAGE_NAME, 'sessions.json');
  const appSessionsPath = join(homeDir, '.gemini', 'antigravity', 'plugin_data', PLUGIN_PACKAGE_NAME, 'sessions.json');
  const appContextCachePath = join(homeDir, '.gemini', 'antigravity', 'plugin_data', PLUGIN_PACKAGE_NAME, 'context_cache.json');

  const [ctxData, cliSessions, appSessions, appContextCache, annInfo] = await Promise.all([
    readJsonSafeAsync(ctxPath),
    readJsonSafeAsync(cliSessionsPath),
    readJsonSafeAsync(appSessionsPath),
    readJsonSafeAsync(appContextCachePath),
    readAnnotationTitleAsync(homeDir, conversationId, 'antigravity-cli')
  ]);

  const candidates = [
    {
      source: 'annotation',
      priority: 0,
      title: annInfo?.title || '',
      updatedAt: Number(annInfo?.updatedAt || 0) || 0
    },
    {
      source: 'ctx',
      priority: 1,
      title: sanitizeConversationTitle(ctxData?.conversation_title),
      updatedAt: Number(ctxData?.conversation_title_updated_at || 0) || 0
    },
    {
      source: 'cli_sessions',
      priority: 2,
      title: sanitizeConversationTitle(cliSessions?.sessions?.[conversationId]?.conversationTitle),
      updatedAt: Number(cliSessions?.sessions?.[conversationId]?.updatedAt || 0) || 0
    },
    {
      source: 'app_sessions',
      priority: 3,
      title: sanitizeConversationTitle(appSessions?.sessions?.[conversationId]?.conversationTitle),
      updatedAt: Number(appSessions?.sessions?.[conversationId]?.updatedAt || 0) || 0
    },
    {
      source: 'context_cache',
      priority: 4,
      title: sanitizeConversationTitle(appContextCache?.contexts?.[conversationId]?.conversationTitle),
      updatedAt: Number(appContextCache?.contexts?.[conversationId]?.updatedAt || 0) || 0
    }
  ].filter(c => Boolean(c.title));

  if (candidates.length === 0) {
    return { title: '', updatedAt: 0, source: '' };
  }
  candidates.sort((a, b) => (b.updatedAt - a.updatedAt) || (a.priority - b.priority));
  return {
    title: candidates[0].title,
    updatedAt: candidates[0].updatedAt,
    source: candidates[0].source
  };
}

// ==========================================
// Main Entry
// ==========================================
async function main() {
  if (process.env.DISABLE_QUOTA_HOOK) process.exit(0);
  const mainStartedAt = Date.now();
  const SOFT_DEADLINE_MS = 1000;
  const getRemainingBudgetMs = (floorMs = 40) => Math.max(floorMs, SOFT_DEADLINE_MS - (Date.now() - mainStartedAt));
  const envPluginWaitRaw = parseInt(process.env.STATUSLINE_PLUGIN_UPDATE_WAIT_MS || '', 10);
  const hasExplicitPluginWait = !isNaN(envPluginWaitRaw) && envPluginWaitRaw > 0;
  const envQuotaWaitRaw = parseInt(process.env.STATUSLINE_QUOTA_WAIT_MS || '', 10);
  const hasExplicitQuotaWait = !isNaN(envQuotaWaitRaw) && envQuotaWaitRaw > 0;
  const hasExplicitWaitOverride = hasExplicitPluginWait || hasExplicitQuotaWait;
  const envHardTimeout = parseInt(process.env.STATUSLINE_HARD_TIMEOUT_MS || '', 10);
  const hardTimeoutMs = (!isNaN(envHardTimeout) && envHardTimeout > 0)
    ? envHardTimeout
    : (hasExplicitWaitOverride
        ? Math.max(4200, (hasExplicitQuotaWait ? envQuotaWaitRaw : 0) + (hasExplicitPluginWait ? envPluginWaitRaw : 0) + 2000)
        : 3200);
  let renderedAndExiting = false;
  let latestFallbackModel = 'Gemini 3.5 Flash (High)';
  let latestTermWidth = 80;
  const hardWatchdog = setTimeout(() => {
    if (renderedAndExiting) return;
    renderedAndExiting = true;
    const leftText = '? for shortcuts';
    const rightText = latestFallbackModel || 'Gemini 3.5 Flash (High)';
    const width = latestTermWidth || 80;
    const spacesCount = Math.max(1, width - getDisplayWidth(leftText) - getDisplayWidth(rightText) - 1);
    console.log(`${leftText}${' '.repeat(spacesCount)}${rightText}`);
    process.exit(0);
  }, hardTimeoutMs);
  if (typeof hardWatchdog.unref === 'function') hardWatchdog.unref();
  let meta = {};

  try {
    const stdinStr = await readStdin();
    try { if (stdinStr.trim()) meta = JSON.parse(stdinStr.replace(/^\uFEFF/, '')); } catch (_) {}

    const [settings, initialCachedAccount] = await Promise.all([
      getSettingsAsync(meta),
      manageAccountMetaCacheAsync(meta, { allowCliLogScan: false })
    ]);
    let cachedAccount = initialCachedAccount;
    const termWidth = resolveTerminalWidth(meta, cachedAccount);
    const rightEdgeWidth = resolveRightEdgeWidth(meta, cachedAccount);
    latestTermWidth = termWidth;

    let fallbackModel = 'Gemini 3.5 Flash (High)';
    if (meta?.model?.display_name) fallbackModel = meta.model.display_name;
    else if (meta?.model?.id) fallbackModel = meta.model.id;
    fallbackModel = resolveEffectiveCliModel(meta, settings, null, fallbackModel);
    latestFallbackModel = fallbackModel;

    const footerItems = Array.isArray(settings?.ui?.footer?.items) ? settings.ui.footer.items : [];
    const rightItems = normalizeRightItems(settings?.ui?.footer?.rightItems, footerItems);

    // 退讓模式
    if (footerItems.length === 0 && rightItems.length === 0) {
      renderedAndExiting = true;
      clearTimeout(hardWatchdog);
      const leftText = '? for shortcuts';
      const rightText = fallbackModel;
      const spacesCount = Math.max(1, termWidth - getDisplayWidth(leftText) - getDisplayWidth(rightText) - 1);
      console.log(`${leftText}${' '.repeat(spacesCount)}${rightText}`);
      process.exit(0);
    }

    const lang = normalizeLanguage(settings?.ui?.language || 'zh-tw');
    const allConfiguredItems = [...footerItems, ...rightItems];
    const footerItemsSet = new Set(allConfiguredItems);
    const projectPath = resolveProjectPath(meta);
    let hookSyncPromise = Promise.resolve();
    try {
      const selfDir = resolvePath(dirname(fileURLToPath(import.meta.url)));
      const deployedHooksDir = resolvePath(join(os.homedir(), '.gemini', 'antigravity-cli', 'hooks'));
      const normPath = (p) => (process.platform === 'win32' || process.platform === 'darwin') ? p.toLowerCase() : p;
      if (normPath(selfDir) === normPath(deployedHooksDir)) {
        hookSyncPromise = maybeAutoSyncCliHooksIfStaleAsync(os.homedir(), projectPath, deployedHooksDir);
      }
    } catch (_) {}
    const needsPluginVersion = footerItemsSet.has('plugin-version');
    const needsPluginUpdate = footerItemsSet.has('plugin-update');
    const pluginUpdateCapMs = hasExplicitPluginWait ? (envPluginWaitRaw + 800) : 500;
    const pluginUpdateOpts = hasExplicitPluginWait
      ? { enabled: true, workspacePath: projectPath }
      : { enabled: true, workspacePath: projectPath, foregroundBudgetMs: 420, sessionTimeoutMs: 320 };
    const pluginUpdatePromise = needsPluginUpdate
      ? withTimeout(
          checkPluginUpdateAsync(pluginUpdateOpts).catch(() => null),
          pluginUpdateCapMs,
          null
        )
      : Promise.resolve(null);
    const prestartedProbes = startIndependentProbes(meta, lang, {
      footerItems: footerItemsSet,
      workspacePath: projectPath
    });
    const needsQuotaOrAccount = allConfiguredItems.some(
      item => typeof item === 'string' && (item.startsWith('quota') || item === 'plan-tier' || item === 'account-email')
    );
    const needsCacheHitRate = allConfiguredItems.some(
      item => typeof item === 'string' && item.startsWith('cache-hit')
    );
    const needsCacheHitTotal = allConfiguredItems.some(
      item => typeof item === 'string' && item.startsWith('cache-hit-total')
    );
    const needsContextCeiling = allConfiguredItems.some(
      item => typeof item === 'string' && (item.startsWith('context-used') || item.startsWith('token-count'))
    );
    const needsContext = needsContextCeiling || needsCacheHitRate;
    const hasMetaCurrentUsage = Boolean(extractMetaCurrentUsage(meta));
    const needsLsCacheForContext = needsContextCeiling || needsCacheHitTotal || (needsCacheHitRate && !hasMetaCurrentUsage);
    const wantsActiveModel = footerItemsSet.has('active-model');
    const needsConversationTitle = footerItemsSet.has('conversation-title');
    const nativeConversationTitle = sanitizeConversationTitle(meta?.conversation_title || meta?.conversationTitle);
    const conversationId = sanitizeConversationId(
      meta?.conversation_id || meta?.session_id || meta?.conversationId || meta?.sessionId
    ) || 'default';
    const needsLsForTitle = Boolean(needsConversationTitle && !nativeConversationTitle && conversationId !== 'default');
    const needsCache = needsQuotaOrAccount || needsLsCacheForContext || wantsActiveModel || needsLsForTitle;
    if (footerItemsSet.has('account-email') && !cachedAccount.email && !(meta?.email || meta?.account?.email)) {
      cachedAccount = await manageAccountMetaCacheAsync(meta);
    }

    // 讀取快取並優先整合 Antigravity CLI 原生 meta.quota
    const cachePath = join(os.homedir(), '.gemini', 'tmp', 'real_quota_cache.json');
    const needsCatalogOnlyCache = !needsCache && footerItemsSet.has('model-name') && (
      /^MODEL_/i.test(fallbackModel) ||
      /^MODEL_/i.test(String(meta?.model?.id || '')) ||
      hasPlaceholderPlannerRef(settings, meta)
    );
    const metaEmail = typeof (meta?.email || meta?.account?.email) === 'string'
      ? (meta?.email || meta?.account?.email).trim()
      : '';
    const metaPlanTier = typeof (meta?.plan_tier || meta?.account?.plan_tier) === 'string'
      ? (meta?.plan_tier || meta?.account?.plan_tier).trim()
      : '';
    const [cacheRead, catalogReadOnlyCacheRaw, cachedTitleInfo] = await Promise.all([
      needsCache ? readJsonSafeAsync(cachePath) : Promise.resolve(null),
      needsCatalogOnlyCache ? readJsonSafeAsync(cachePath) : Promise.resolve(null),
      needsLsForTitle ? readCachedConversationTitleAsync(os.homedir(), conversationId) : Promise.resolve({ title: '', updatedAt: 0, source: '' })
    ]);
    const catalogReadOnlyCache = isDifferentAccount(catalogReadOnlyCacheRaw?.email, metaEmail)
      ? null
      : catalogReadOnlyCacheRaw;
    let cache = cacheRead;
    let effectiveCache = (isDifferentAccount(cache?.email, metaEmail) ? null : cache) || catalogReadOnlyCache;
    let runtimePlannerModel = await withTimeout(
      resolveCliRuntimePlannerFallbackAsync({
        homeDir: os.homedir(),
        projectPath,
        conversationId,
        meta,
        settings,
        cache: effectiveCache,
        fallbackModel
      }),
      hasExplicitWaitOverride ? 500 : Math.min(180, getRemainingBudgetMs(40)),
      ''
    );
    fallbackModel = resolveEffectiveCliModel(meta, settings, effectiveCache, fallbackModel, runtimePlannerModel);
    latestFallbackModel = fallbackModel;

    const buildEffectiveMetas = (resolvedModel, curCache) => {
      if (!isOrchestratorModelName(resolvedModel, curCache)) {
        return { effectiveMeta: meta, quotaMeta: meta };
      }
      const rawWrapperRef = meta?.model?.id || meta?.model?.display_name || '';
      const staticWrapperName = rawWrapperRef ? resolveOrchestratorWrapperDisplayName(rawWrapperRef, curCache) : '';
      const didOverrideWrapper = Boolean(resolvedModel !== (staticWrapperName || meta?.model?.display_name || ''));
      if (!didOverrideWrapper && meta?.model?.display_name === resolvedModel) {
        return { effectiveMeta: meta, quotaMeta: meta };
      }
      if (didOverrideWrapper) {
        const plannerRef = resolveConfiguredPlannerRef(meta, settings, '', rawWrapperRef) || runtimePlannerModel;
        const plannerCatalogRef = resolvePlannerCatalogModelRef(plannerRef, curCache);
        const baseModelObj = (meta?.model && typeof meta.model === 'object') ? meta.model : {};
        return {
          effectiveMeta: {
            ...meta,
            model: {
              ...baseModelObj,
              id: resolvedModel,
              display_name: resolvedModel,
              name: plannerCatalogRef || baseModelObj.id || baseModelObj.name || resolvedModel
            }
          },
          quotaMeta: {
            ...meta,
            model: {
              id: resolvedModel,
              display_name: resolvedModel
            }
          }
        };
      }
      const nextModel = (meta?.model && typeof meta.model === 'object') ? { ...meta.model } : {};
      nextModel.display_name = resolvedModel;
      if (typeof nextModel.id === 'string' && isOrchestratorModelName(nextModel.id, curCache) && !/^MODEL_/i.test(nextModel.id)) {
        nextModel.id = resolvedModel;
      }
      const updated = { ...meta, model: nextModel };
      return { effectiveMeta: updated, quotaMeta: updated };
    };
    let { effectiveMeta, quotaMeta } = buildEffectiveMetas(fallbackModel, effectiveCache);

    const activePool = resolveQuotaPool(fallbackModel, effectiveCache, quotaMeta);

    const metaQuota = parseMetaQuota(meta);
    const hasMetaShortTerm = activePool
      ? Boolean(metaQuota?.shortTerm?.[activePool])
      : Boolean(metaQuota?.shortTerm && Object.keys(metaQuota.shortTerm).length > 0);
    const hasMetaWeekly = activePool
      ? Boolean(metaQuota?.weekly?.[activePool])
      : Boolean(metaQuota?.weekly && Object.keys(metaQuota.weekly).some(k => !k.toLowerCase().includes('argon')));
    const isMetaQuotaComplete = Boolean(metaQuota && hasMetaShortTerm && hasMetaWeekly);

    const hasCacheShortTerm = Boolean(
      (activePool && cache?.shortTerm?.[activePool]) ||
      (cache?.shortTerm && Object.keys(cache.shortTerm).length > 0) ||
      (cache?.models && typeof cache.models === 'object' && Object.keys(cache.models).length > 0)
    );
    const missingRequiredBuckets = !hasMetaShortTerm && !hasCacheShortTerm;

    const currentModelKeys = extractModelCandidateKeys(effectiveMeta, fallbackModel);
    const primaryModelKey = currentModelKeys[0] || '';
    const catalogEntry = resolveCatalogEntry(currentModelKeys, cache?.modelLimits);
    const hasCatalogCeiling = Boolean(catalogEntry && typeof catalogEntry.limit === 'number' && catalogEntry.limit > 0);

    const now = Date.now();
    const modelJustChanged = Boolean(primaryModelKey && cache?.lastModelKey && cache.lastModelKey !== primaryModelKey);
    const modelLimitAttemptAgeMs = now - (cache?.lastModelLimitAttemptAt || cache?.lastPollAttemptAt || 0);
    const missingModelLimits = Boolean(
      needsContextCeiling &&
      currentModelKeys.length > 0 &&
      !hasCatalogCeiling &&
      (modelJustChanged || !cache?.modelLimitsUpdatedAt || modelLimitAttemptAgeMs >= 15000)
    );

    const currentState = typeof meta?.agent_state === 'string' ? meta.agent_state.trim().toLowerCase() : '';
    const prevState = typeof cache?.lastAgentState === 'string' ? cache.lastAgentState.trim().toLowerCase() : '';
    const currentOutputTokens = Number(meta?.context_window?.total_output_tokens || 0);
    const currentInputTokens = Number(meta?.context_window?.total_input_tokens || 0);
    const currentTotalTokens = currentInputTokens + currentOutputTokens;
    const prevOutputTokens = Number(cache?.lastOutputTokens || 0);
    const prevTotalTokens = Number(cache?.lastTotalTokens || 0);
    const stateOrTokensChanged =
      (currentState === 'idle' && prevState !== '' && prevState !== 'idle') ||
      (currentOutputTokens > 0 && currentOutputTokens !== prevOutputTokens) ||
      (currentTotalTokens > 0 && currentTotalTokens !== prevTotalTokens);

    const lastUpdatedAt = cache?.lsUpdatedAt || cache?.updatedAt || 0;
    const cacheAgeMs = now - lastUpdatedAt;
    const lastAttemptAgeMs = now - (cache?.lastPollAttemptAt || 0);
    const isCacheStale = (!cache || !lastUpdatedAt || cacheAgeMs >= 15000) && (!lastUpdatedAt || lastAttemptAgeMs >= 15000);

    let freshlyFetchedFromLs = false;
    let freshLsShortTerm = null;
    let freshLsWeekly = null;
    let timedOut = false;
    let shouldPersistCache = false;

    const isBucketExpired = (entry) => {
      if (!entry || typeof entry !== 'object' || !entry.reset_time) return false;
      const resetMs = new Date(entry.reset_time).getTime();
      return !isNaN(resetMs) && resetMs > 0 && resetMs <= now;
    };
    const hasFutureReset = (entry) => {
      if (!entry || typeof entry !== 'object' || !entry.reset_time) return false;
      const resetMs = new Date(entry.reset_time).getTime();
      return !isNaN(resetMs) && resetMs > now;
    };
    const activeShortBucket = (activePool && cache?.shortTerm?.[activePool])
      ? cache.shortTerm[activePool]
      : (primaryModelKey ? cache?.models?.[primaryModelKey] : null);
    const activeWeeklyBucket = activePool ? cache?.weekly?.[activePool] : null;
    const metaShortBucket = activePool ? metaQuota?.shortTerm?.[activePool] : null;
    const metaWeeklyBucket = activePool ? metaQuota?.weekly?.[activePool] : null;
    const hasExpiredActiveQuota = Boolean(
      needsQuotaOrAccount && (
        (isBucketExpired(activeShortBucket) && !hasFutureReset(metaShortBucket)) ||
        (isBucketExpired(activeWeeklyBucket) && !hasFutureReset(metaWeeklyBucket))
      )
    );

    const accountChangedInMeta = isDifferentAccount(cache?.email, metaEmail);
    const quotaWindowShiftedInMeta = Boolean(
      needsQuotaOrAccount &&
      metaQuota &&
      cache &&
      (
        hasQuotaWindowBackwardJump(cache.weekly, metaQuota.weekly, now) ||
        hasQuotaWindowBackwardJump(cache.shortTerm, metaQuota.shortTerm, now)
      )
    );

    const prevPollAttemptAt = cache?.lastPollAttemptAt || 0;
    const needsActiveModel = wantsActiveModel && isOrchestratorSession(effectiveMeta, settings, null, fallbackModel, { cache });
    const shouldUpdateForQuota = needsQuotaOrAccount && (!isMetaQuotaComplete || stateOrTokensChanged || isCacheStale || hasExpiredActiveQuota || accountChangedInMeta || quotaWindowShiftedInMeta || Boolean(cache?.needsInitialSync));
    const shouldUpdateForContext =
      (needsContextCeiling && (missingModelLimits || stateOrTokensChanged || isCacheStale)) ||
      (needsCacheHitTotal && (stateOrTokensChanged || isCacheStale)) ||
      (needsCacheHitRate && !hasMetaCurrentUsage && (stateOrTokensChanged || isCacheStale));
    const shouldUpdateForActiveModel = needsActiveModel && (stateOrTokensChanged || isCacheStale || (currentState !== '' && currentState !== 'idle'));
    const titleCacheAgeMs = now - (cachedTitleInfo.updatedAt || 0);
    const shouldUpdateForTitle = Boolean(needsLsForTitle && (!cachedTitleInfo.title || titleCacheAgeMs >= 15000 || stateOrTokensChanged || isCacheStale));
    let resolvedConversationTitle = nativeConversationTitle || cachedTitleInfo.title || '';
    if (needsCache && (shouldUpdateForQuota || shouldUpdateForContext || shouldUpdateForActiveModel || shouldUpdateForTitle || accountChangedInMeta || quotaWindowShiftedInMeta || Boolean(cache?.needsInitialSync))) {
      const missingForUpdate = (needsQuotaOrAccount && missingRequiredBuckets) || missingModelLimits || (needsLsForTitle && !cachedTitleInfo.title);
      const isUrgentUpdate = Boolean(missingForUpdate || hasExpiredActiveQuota || accountChangedInMeta || quotaWindowShiftedInMeta || cache?.needsInitialSync || !cache || !lastUpdatedAt);
      const updateOpts = {
        cachePath,
        missingRequiredBuckets: missingForUpdate,
        forceTitleRefresh: Boolean(needsLsForTitle && cachedTitleInfo.title && titleCacheAgeMs >= 15000),
        forceAccountSync: quotaWindowShiftedInMeta,
        hasExpiredQuota: hasExpiredActiveQuota,
        conversationId,
        includeConversationTitle: needsLsForTitle,
        ...(!hasExplicitQuotaWait
          ? {
              waitMs: isUrgentUpdate
                ? Math.min(250, getRemainingBudgetMs(60))
                : Math.min(90, getRemainingBudgetMs(40))
            }
          : {})
      };
      const updateRes = await triggerQuotaUpdateIfNeededAsync(cache, effectiveMeta, updateOpts);
      cache = updateRes.cache;
      effectiveCache = (isDifferentAccount(cache?.email, metaEmail) ? null : cache) || catalogReadOnlyCache;
      if (updateRes.freshlyFetchedFromLs) {
        runtimePlannerModel = await withTimeout(
          resolveCliRuntimePlannerFallbackAsync({
            homeDir: os.homedir(),
            projectPath,
            conversationId,
            meta,
            settings,
            cache: effectiveCache,
            fallbackModel
          }),
          hasExplicitWaitOverride ? 500 : Math.min(180, getRemainingBudgetMs(40)),
          runtimePlannerModel
        );
        fallbackModel = resolveEffectiveCliModel(meta, settings, effectiveCache, fallbackModel, runtimePlannerModel);
        latestFallbackModel = fallbackModel;
        ({ effectiveMeta, quotaMeta } = buildEffectiveMetas(fallbackModel, effectiveCache));
      }
      freshlyFetchedFromLs = updateRes.freshlyFetchedFromLs;
      freshLsShortTerm = updateRes.freshLsShortTerm || null;
      freshLsWeekly = updateRes.freshLsWeekly || null;
      timedOut = updateRes.timedOut;
      if (needsLsForTitle) {
        const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
        const refreshedCtx = await withTimeout(
          readJsonSafeAsync(join(homeDir, '.gemini', 'tmp', `ctx_${conversationId}.json`)),
          40,
          null
        );
        if (refreshedCtx && typeof refreshedCtx === 'object') {
          const freshCtxTitle = sanitizeConversationTitle(refreshedCtx.conversation_title);
          const freshCtxTs = Number(refreshedCtx.conversation_title_updated_at || 0) || 0;
          if (freshCtxTitle) {
            if (!resolvedConversationTitle || freshCtxTs >= (cachedTitleInfo.updatedAt || 0)) {
              resolvedConversationTitle = freshCtxTitle;
            }
          } else if ((cachedTitleInfo.source === 'ctx' || cachedTitleInfo.source === 'annotation') && freshCtxTs > (cachedTitleInfo.updatedAt || 0)) {
            resolvedConversationTitle = '';
          }
        }
      }
      if (cache && typeof cache === 'object' && cache.lastPollAttemptAt && cache.lastPollAttemptAt !== prevPollAttemptAt) {
        shouldPersistCache = true;
      }
    }
    if (resolvedConversationTitle && !nativeConversationTitle) {
      effectiveMeta = { ...effectiveMeta, conversation_title: resolvedConversationTitle };
    }
    const accountChangedAfterUpdate = isDifferentAccount(cache?.email, metaEmail);
    const polledThisTurn = Boolean(cache && typeof cache === 'object' && cache.lastPollAttemptAt && cache.lastPollAttemptAt !== prevPollAttemptAt);
    const currentTurnPollAttemptAt = polledThisTurn ? cache.lastPollAttemptAt : undefined;
    if (needsQuotaOrAccount && metaQuota) {
      if (!cache || typeof cache !== 'object' || accountChangedAfterUpdate) {
        cache = {
          models: {},
          shortTerm: mergeQuotaBuckets({}, metaQuota.shortTerm, true),
          weekly: mergeQuotaBuckets({}, metaQuota.weekly, true),
          modelPools: {},
          modelLimits: {},
          planStatus: {},
          ...(metaEmail ? { email: metaEmail } : {}),
          ...(metaPlanTier ? { planTier: metaPlanTier } : {}),
          ...(currentTurnPollAttemptAt !== undefined ? { lastPollAttemptAt: currentTurnPollAttemptAt } : {}),
          updatedAt: Date.now()
        };
      } else {
        const prevSupShort = cache.suppressedMetaQuota?.shortTerm || null;
        const prevSupWeekly = cache.suppressedMetaQuota?.weekly || null;
        const mergedShort = mergeMetaQuotaBuckets(cache.shortTerm, metaQuota.shortTerm, freshLsShortTerm, prevSupShort);
        const mergedWeekly = mergeMetaQuotaBuckets(cache.weekly, metaQuota.weekly, freshLsWeekly, prevSupWeekly);
        const nextSupShort = updateSuppressedMetaBuckets(mergedShort, metaQuota.shortTerm, freshLsShortTerm, prevSupShort);
        const nextSupWeekly = updateSuppressedMetaBuckets(mergedWeekly, metaQuota.weekly, freshLsWeekly, prevSupWeekly);
        cache.shortTerm = mergedShort;
        cache.weekly = mergedWeekly;
        if (nextSupShort || nextSupWeekly) {
          cache.suppressedMetaQuota = {
            ...(nextSupShort ? { shortTerm: nextSupShort } : {}),
            ...(nextSupWeekly ? { weekly: nextSupWeekly } : {})
          };
        } else if (cache.suppressedMetaQuota) {
          delete cache.suppressedMetaQuota;
        }
        if (metaPlanTier) cache.planTier = metaPlanTier;
        if (metaEmail) cache.email = metaEmail;
        if (cache.needsInitialSync) delete cache.needsInitialSync;
        if (freshlyFetchedFromLs || !cache.updatedAt) {
          cache.updatedAt = Date.now();
        }
      }
      effectiveCache = cache || catalogReadOnlyCache;
      shouldPersistCache = true;
    } else if (accountChangedAfterUpdate) {
      cache = {
        models: {},
        shortTerm: {},
        weekly: {},
        modelPools: {},
        modelLimits: {},
        planStatus: {},
        email: metaEmail,
        ...(metaPlanTier ? { planTier: metaPlanTier } : {}),
        ...(currentTurnPollAttemptAt !== undefined ? { lastPollAttemptAt: currentTurnPollAttemptAt } : {}),
        updatedAt: Date.now(),
        needsInitialSync: true
      };
      effectiveCache = cache;
      shouldPersistCache = true;
    }

    if (cache && typeof cache === 'object') {
      if (cache.modelPools && typeof cache.modelPools === 'object') {
        const sanitizedPools = sanitizeModelPools(cache.modelPools, cache);
        if (Array.isArray(cache.modelPools) || Object.keys(sanitizedPools).length !== Object.keys(cache.modelPools).length) {
          cache.modelPools = sanitizedPools;
          shouldPersistCache = true;
        }
      }
      if (currentState && cache.lastAgentState !== currentState) {
        cache.lastAgentState = currentState;
        shouldPersistCache = true;
      }
      if (currentOutputTokens > 0 && cache.lastOutputTokens !== currentOutputTokens) {
        cache.lastOutputTokens = currentOutputTokens;
        shouldPersistCache = true;
      }
      if (currentTotalTokens > 0 && cache.lastTotalTokens !== currentTotalTokens) {
        cache.lastTotalTokens = currentTotalTokens;
        shouldPersistCache = true;
      }
      if (primaryModelKey && cache.lastModelKey !== primaryModelKey) {
        cache.lastModelKey = primaryModelKey;
        shouldPersistCache = true;
      }
      if (missingModelLimits && !freshlyFetchedFromLs) {
        cache.lastModelLimitAttemptAt = now;
        shouldPersistCache = true;
      }
      if (shouldPersistCache) {
        let allowDiskWrite = !timedOut;
        if (timedOut && accountChangedAfterUpdate && cachePath) {
          const diskNow = await withTimeout(readJsonSafeAsync(cachePath), 60, null);
          if (diskNow && typeof diskNow === 'object' && diskNow.email && !isDifferentAccount(diskNow.email, metaEmail)) {
            cache = diskNow;
            effectiveCache = cache;
            allowDiskWrite = false;
          } else {
            allowDiskWrite = true;
          }
        }
        if (allowDiskWrite) {
          try {
            await withTimeout(writeFileAndVerifyNoBOM(cachePath, JSON.stringify(cache, null, 2)), 120, null);
          } catch (_) {}
        }
      }
      if (cache.email && isDifferentAccount(cachedAccount?.email, cache.email)) {
        cachedAccount = await manageAccountMetaCacheAsync(
          { email: cache.email, plan_tier: cache.planTier || '' },
          { allowCliLogScan: false }
        );
      }
    }

    // 解析核心資料
    const quotaInfo = resolveModelQuota(fallbackModel, effectiveCache, quotaMeta);
    const weeklyInfo = resolveWeeklyQuota(fallbackModel, effectiveCache, quotaMeta);
    const defaultContextFallback = { totalInput: 0, contextSize: 1048576, effectiveTokenCeiling: DEFAULT_COMPACTION_THRESHOLD, usedPctNum: 0, cacheHitRatePct: null, cacheHitTotalRatePct: null };
    const contextInfo = needsContext
      ? await withTimeout(
          calculateContextUsageAsync(effectiveMeta, conversationId, settings, effectiveCache, {
            allowTranscriptFallback: needsCacheHitRate,
            includeCumulativeCacheHit: needsCacheHitTotal
          }),
          hasExplicitWaitOverride ? 800 : Math.min(350, getRemainingBudgetMs(80)),
          defaultContextFallback
        )
      : defaultContextFallback;

    const timeFormat = settings?.ui?.footer?.timeFormat || settings?.ui?.timeFormat || 'smart';
    const barLength = settings?.ui?.footer?.barLength || settings?.ui?.barLength || 10;
    const labelStyle = normalizeLabelStyle(settings?.ui?.footer?.labelStyle || settings?.ui?.footer?.style || settings?.ui?.labelStyle || 'text');
    const rawItemStyles = settings?.ui?.footer?.itemStyles;

    // 併行執行更新檢查與系統探測（Bug #2 延遲最佳化），並為整體收集設硬性時限以避免極端負載下遭 CLI SIGKILL
    const gatherHardTimeoutMs = hasExplicitWaitOverride
      ? Math.max(1500, hardTimeoutMs - 1000)
      : Math.max(300, 2200 - (Date.now() - mainStartedAt));
    const emptyPrestartedProbes = {
      gitBranch: lang === 'zh-tw' ? '無版本控制' : (lang === 'zh-cn' ? '无版本控制' : (lang === 'jp' ? 'バージョン管理なし' : 'No VC')),
      vcsDirtyFlag: false,
      rssMem: Math.round(process.memoryUsage().rss / 1024 / 1024),
      pendingInputCount: 0,
      backgroundTasksCount: 0,
      subagentsCount: 0,
      artifactsCount: 0,
      probedCliVersion: { tag: '' },
      probedAppVersion: { tag: '' }
    };
    const gatherPair = await withTimeout(
      Promise.all([
        pluginUpdatePromise,
        extractMetricsAsync(
          effectiveMeta,
          lang,
          fallbackModel,
          effectiveCache,
          cachedAccount,
          quotaInfo,
          contextInfo,
          weeklyInfo,
          {
            timeFormat,
            barLength,
            termWidth,
            footerItems: footerItemsSet,
            workspacePath: projectPath,
            settings,
            runtimePlannerModel,
            prestartedProbes,
            activeModelTimeoutMs: hasExplicitWaitOverride ? 400 : Math.min(250, getRemainingBudgetMs(80)),
            skipPluginVersionResolve: needsPluginUpdate
          }
        )
      ]),
      gatherHardTimeoutMs,
      null
    );
    const pluginUpdateInfo = gatherPair ? gatherPair[0] : null;
    const metrics = gatherPair
      ? gatherPair[1]
      : await extractMetricsAsync(
          effectiveMeta,
          lang,
          fallbackModel,
          effectiveCache,
          cachedAccount,
          quotaInfo,
          contextInfo,
          weeklyInfo,
          {
            timeFormat,
            barLength,
            termWidth,
            footerItems: new Set(),
            workspacePath: projectPath,
            settings,
            runtimePlannerModel,
            prestartedProbes: Promise.resolve(emptyPrestartedProbes),
            activeModelTimeoutMs: 0,
            skipPluginVersionResolve: true,
            skipVersionProbes: true
          }
        );
    if (gatherPair) {
      await withTimeout(hookSyncPromise, 80, null);
    }

    if (gatherPair && needsPluginVersion && needsPluginUpdate) {
      let resolvedTag = pluginUpdateInfo?.installedTag || '';
      if (!resolvedTag) {
        const fallbackPlugin = await withTimeout(
          resolveInstalledPluginVersionAsync({ workspacePath: projectPath }).catch(() => null),
          100,
          null
        );
        resolvedTag = fallbackPlugin?.tag || '';
      }
      if (resolvedTag) {
        metrics.pluginVersion = resolvedTag;
      }
    }

    if (needsPluginUpdate && pluginUpdateInfo?.updateAvailable) {
      metrics.pluginUpdateAvailable = true;
      metrics.pluginUpdateCurrentTag = pluginUpdateInfo.installedTag || metrics.pluginVersion || '';
      metrics.pluginUpdateLatestTag = pluginUpdateInfo.latestTag || '';
    } else {
      metrics.pluginUpdateAvailable = false;
      metrics.pluginUpdateCurrentTag = '';
      metrics.pluginUpdateLatestTag = '';
    }

    const extraLines = [];

    const activeDict = buildI18nDict(lang, metrics, labelStyle, rawItemStyles);
    const renderer = getRenderer('standard');
    renderedAndExiting = true;
    clearTimeout(hardWatchdog);
    if (renderer) {
      renderer({
        footerItems,
        rightItems,
        activeDict,
        termWidth,
        rightEdgeWidth,
        fallbackModel,
        itemStyles: rawItemStyles,
        defaultStyle: labelStyle,
        extraLines
      });
    } else {
      renderStatusLine(footerItems, activeDict, termWidth, fallbackModel, rawItemStyles, labelStyle, extraLines, rightItems, rightEdgeWidth);
    }
  } catch (err) {
    renderedAndExiting = true;
    clearTimeout(hardWatchdog);
    try {
      const projectLogDir = join(process.cwd(), '.gemini');
      await fs.access(projectLogDir);
      await fs.writeFile(join(projectLogDir, 'hook_error.log'), `[${new Date().toISOString()}] ${err.stack || err.message}\n`, { encoding: 'utf8', flag: 'a' });
    } catch (_) {}

    let fallbackModel = 'Gemini 3.5 Flash (High)';
    if (meta?.model?.display_name) fallbackModel = meta.model.display_name;
    else if (meta?.model?.id) fallbackModel = meta.model.id;
    console.log(`? for shortcuts | ${fallbackModel}`);
  }
  renderedAndExiting = true;
  clearTimeout(hardWatchdog);
  process.exit(0);
}

if (isDirectExecution(import.meta.url, { treatEmptyArgv1AsDirect: true })) {
  main();
}
