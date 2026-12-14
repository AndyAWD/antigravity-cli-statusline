import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOrderAndStyles } from '../../skills/agy-cli-statusline/scripts/configure-statusline.mjs';
import { checkPluginHookSync } from '../../skills/agy-cli-statusline/scripts/diagnose-statusline.mjs';
import {
  isDeadDeployedHardcodedStatusLineCommand,
  isOutdatedCliHookSync
} from '../../skills/agy-cli-statusline/scripts/lib/core/cli-deploy.mjs';
import {
  GITHUB_LATEST_RELEASE_URL
} from '../../skills/agy-cli-statusline/scripts/lib/core/constants.mjs';
import {
  readJsonSafeAsync,
  writeFileAndVerifyNoBOM
} from '../../skills/agy-cli-statusline/scripts/lib/core/fs-utils.mjs';
import {
  normalizeLanguage,
  sanitizeConversationId
} from '../../skills/agy-cli-statusline/scripts/lib/core/normalize.mjs';
import { resolveInstalledPluginVersionAsync } from '../../skills/agy-cli-statusline/scripts/lib/core/plugin-manifest.mjs';
import { getSettingsAsync } from '../../skills/agy-cli-statusline/scripts/lib/core/settings.mjs';
import {
  computeCacheHitRatePure,
  extractModelCandidateKeys,
  isAlignedUsedPctCliVersion,
  readFallbackPluginModelLimitsAsync,
  resolveBestCumulativeUsage,
  resolveCatalogEntry,
  resolveContextMetricsPure,
  shouldPreferTranscriptUsage
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/context.mjs';
import { normalizeRawUsageFields } from '../../skills/agy-cli-statusline/scripts/lib/collectors/ls-rpc.mjs';
import {
  fetchLatestPluginReleaseAsync,
  resolvePluginUpdateByTtlAsync
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/plugin-update.mjs';
import { extractMetricsAsync } from '../../skills/agy-cli-statusline/scripts/lib/collectors/probes.mjs';
import {
  isOrchestratorModelName,
  readAppModelStateAsync,
  resolveConfiguredPlannerRef,
  resolveOrchestratorWrapperDisplayName,
  resolvePlannerCatalogModelRef,
  resolveRuntimeSessionPlannerRef
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/runtime-model.mjs';
import {
  resolveInstalledAppVersionAsync,
  resolveInstalledCliVersionAsync
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/versions.mjs';
import {
  resolveModelQuota,
  resolveWeeklyQuota
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/quota.mjs';
import { buildI18nDict } from '../../skills/agy-cli-statusline/scripts/lib/metrics/i18n.mjs';
import { normalizeRightItems } from '../../skills/agy-cli-statusline/scripts/lib/metrics/layout-utils.mjs';
import { sanitizeConversationTitle } from '../../skills/agy-cli-statusline/scripts/lib/renderers/ansi.mjs';
import {
  ADJACENT_PAIRS,
  ALL_STANDARD_METRIC_IDS,
  EMOJI_MAP,
  METRIC_CATEGORIES,
  METRICS,
  NERD_FONT_MAP,
  SUPPORTED_LOCALES
} from '../../skills/agy-cli-statusline/scripts/lib/metrics/registry.mjs';
import { parseMetricRenderPayload } from './ansi-segments.mjs';
import {
  formatOrderExpressions,
  saveCliSettingsAtomicSync,
  validateCliLayoutInput
} from './cli-settings-bridge.mjs';
import { collectLsTelemetryAsync } from './ls-telemetry.mjs';
import {
  countArtifactsInDirAsync,
  discoverRecentBrainSessionsAsync,
  readTranscriptCumulativeSummaryAsync,
  readTranscriptSummaryAsync
} from './transcript-reader.mjs';

const DEFAULT_APP_ITEMS = [
  'model-name',
  'quota',
  'quota-bar',
  'quota-reset-countdown',
  'n',
  'context-used',
  'context-used-bar',
  'token-count',
  'n',
  'git-branch',
  'vcs-dirty',
  'agent-state'
];

const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000;
const MEMORY_CACHE_TTL_MS = 15 * 1000;
const VERSION_CACHE_TTL_MS = 60 * 1000;

/**
 * 判斷本機既有的 CLI 掛鉤腳本是否過舊或內容不同步，應於「同步套用至 2.0 ＋ CLI」時自動更新。
 */
export { isOutdatedCliHookSync };

function resolveDefaultPluginRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function maskEmailAddress(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return email || '';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}*@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(5, local.length - 2))}@${domain}`;
}

function inferProductFromPath(transcriptPath = '', artifactDir = '') {
  const combined = `${transcriptPath}\n${artifactDir}`.replace(/\\/g, '/').toLowerCase();
  if (combined.includes('/.gemini/antigravity-cli/')) return 'antigravity-cli';
  if (combined.includes('/.gemini/antigravity-ide/')) return 'antigravity-ide';
  return 'antigravity';
}

async function pathExistsAsync(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  try {
    await fsPromises.access(targetPath);
    return true;
  } catch (_) {
    return false;
  }
}

async function computePureContextInfoAsync({
  runtimeTelemetry,
  transcriptSummary = null,
  transcriptCumulative = null,
  isLiveTelemetry = false,
  cache,
  fallbackModel,
  meta,
  cliSettings = {},
  conversationId = '',
  homeDir = '',
  pluginDataDir = ''
}) {
  const modelKeys = extractModelCandidateKeys(meta, fallbackModel);
  let catalogEntry = resolveCatalogEntry(modelKeys, cache?.modelLimits);
  if ((!catalogEntry || !(typeof catalogEntry.limit === 'number' && catalogEntry.limit > 0)) && modelKeys.length > 0 && homeDir) {
    const fallbackLimits = await readFallbackPluginModelLimitsAsync(homeDir, cache?.email || '').catch(() => ({}));
    const fallbackEntry = resolveCatalogEntry(modelKeys, fallbackLimits);
    if (fallbackEntry && (fallbackEntry.limit > 0 || (!catalogEntry && fallbackEntry.maxTokens > 0))) {
      catalogEntry = fallbackEntry;
    }
  }
  const telemetryCtxSize = Number(runtimeTelemetry?.contextWindowSize || 0) || 0;
  const contextSize = (catalogEntry?.maxTokens > 0)
    ? catalogEntry.maxTokens
    : (telemetryCtxSize > 0 ? telemetryCtxSize : 1048576);

  const usageObj = runtimeTelemetry?.usage;
  const usageTotalInput = usageObj
    ? (Number(usageObj.inputTokens || 0) || 0) +
      (Number(usageObj.cacheReadTokens || 0) || 0) +
      (Number(usageObj.cacheCreationTokens || 0) || 0)
    : 0;
  const totalInput = Number(runtimeTelemetry?.estimatedTokensUsed || 0) > 0
    ? Number(runtimeTelemetry.estimatedTokensUsed)
    : usageTotalInput;

  const lsHasCacheBreakdown = Boolean(usageObj && runtimeTelemetry?.hasCacheBreakdown !== false);
  const lsCacheHit = lsHasCacheBreakdown ? computeCacheHitRatePure(usageObj) : computeCacheHitRatePure(null);
  const transcriptUsage = transcriptSummary?.lastUsage || null;
  const transcriptHit = transcriptUsage ? computeCacheHitRatePure(transcriptUsage) : computeCacheHitRatePure(null);

  let useTranscript = false;
  if (isLiveTelemetry && lsCacheHit.hasData) {
    useTranscript = false;
  } else if (lsCacheHit.hasData && transcriptHit.hasData) {
    useTranscript = shouldPreferTranscriptUsage({
      transcriptUsage,
      transcriptEventTs: Number(transcriptSummary?.lastUsageTimestampMs || transcriptSummary?.mtimeMs || 0) || 0,
      transcriptCompletedAtMs: Number(transcriptSummary?.lastUsageCompletedAtMs || 0) || 0,
      transcriptEarlierUsages: Array.isArray(transcriptSummary?.earlierUsages) ? transcriptSummary.earlierUsages : [],
      cacheUsage: usageObj,
      cacheEventTs: Number(runtimeTelemetry?.usageEventAt || runtimeTelemetry?.usageEventTimestampMs || 0) || 0,
      cacheUpdatedAtMs: Number(runtimeTelemetry?.usageUpdatedAt || runtimeTelemetry?.updatedAt || 0) || 0,
      preferTranscriptOnTie: false
    });
  } else if (!lsCacheHit.hasData && transcriptHit.hasData) {
    useTranscript = true;
  }

  const resolvedCacheHit = useTranscript
    ? transcriptHit
    : (lsCacheHit.hasData ? lsCacheHit : computeCacheHitRatePure(null));
  const selectedUsage = useTranscript
    ? transcriptUsage
    : (lsCacheHit.hasData ? usageObj : (usageObj || null));
  const effectiveUsage = selectedUsage ? normalizeRawUsageFields(selectedUsage) : null;

  const cumulativeUsage = resolveBestCumulativeUsage({
    lsCumulative: runtimeTelemetry?.cumulativeUsage || null,
    transcriptCumulative: transcriptCumulative?.cumulativeUsage || null,
    isLiveLs: isLiveTelemetry
  });
  const resolvedCumulativeHit = computeCacheHitRatePure(cumulativeUsage);

  const primaryModelKey = modelKeys[0] || '';
  const convStepKey = primaryModelKey || '_default';
  const stepStatePath = pluginDataDir ? path.join(pluginDataDir, 'context_step_state.json') : '';
  const stepState = stepStatePath ? ((await readJsonSafeAsync(stepStatePath)) || {}) : {};
  const convRemembered = Number(stepState?.conversations?.[conversationId]?.[convStepKey] || 0) || 0;
  const modelRemembered = primaryModelKey ? (Number(stepState?.modelCeilings?.[primaryModelKey] || 0) || 0) : 0;

  const rawAlignedPct = Number(runtimeTelemetry?.usedPercentage || 0) || 0;
  const rawAlignedVersion = typeof runtimeTelemetry?.usedPercentageVersion === 'string'
    ? runtimeTelemetry.usedPercentageVersion.trim()
    : '';
  const rawAlignedModel = typeof runtimeTelemetry?.usedPercentageModel === 'string'
    ? runtimeTelemetry.usedPercentageModel.trim()
    : '';
  const canUseAlignedCliPct = Boolean(
    rawAlignedPct > 0 &&
    isAlignedUsedPctCliVersion(rawAlignedVersion) &&
    (!rawAlignedModel || modelKeys.length === 0 || modelKeys.includes(rawAlignedModel))
  );

  const resolved = resolveContextMetricsPure({
    totalInput,
    contextSize,
    ...(canUseAlignedCliPct ? { usedPctNum: rawAlignedPct, cliVersion: rawAlignedVersion } : {}),
    settings: cliSettings,
    env: process.env,
    modelKeys,
    catalogEntry,
    runtimeMaxContextTokens: runtimeTelemetry?.maxContextTokens || 0,
    runtimeModelKeys: [
      runtimeTelemetry?.modelDisplayName,
      runtimeTelemetry?.model
    ],
    convRemembered,
    modelRemembered
  });

  if (stepStatePath && resolved.stepUpdate) {
    const { needConvSave, needModelSave, stepped, persistModelCeiling } = resolved.stepUpdate;
    try {
      const nextState = {
        version: 1,
        modelCeilings: { ...(stepState.modelCeilings || {}) },
        conversations: { ...(stepState.conversations || {}) }
      };
      if (needConvSave && conversationId) {
        nextState.conversations[conversationId] = {
          ...(nextState.conversations[conversationId] || {}),
          [convStepKey]: stepped,
          updatedAt: Date.now()
        };
      }
      if (needModelSave && primaryModelKey) {
        nextState.modelCeilings[primaryModelKey] = persistModelCeiling;
      }
      await writeFileAndVerifyNoBOM(stepStatePath, JSON.stringify(nextState, null, 2));
    } catch (_) {}
  }

  return {
    totalInput: resolved.totalInput,
    contextSize: resolved.contextSize,
    effectiveTokenCeiling: resolved.effectiveTokenCeiling,
    usedPctNum: resolved.usedPctNum,
    tokenPctNum: resolved.tokenPctNum,
    cacheHitRatePct: resolvedCacheHit.cacheHitRatePct,
    cacheReadTokens: resolvedCacheHit.cacheReadTokens,
    uncachedInputTokens: resolvedCacheHit.uncachedInputTokens,
    cacheCreationTokens: resolvedCacheHit.cacheCreationTokens,
    effectiveUsage,
    cacheHitTotalRatePct: resolvedCumulativeHit.cacheHitRatePct,
    cumulativeUsage
  };
}

const MAX_TRANSCRIPT_CUMULATIVE_CACHE = 20;

export class StatuslineService {
  constructor(options = {}) {
    this.homeDir = options.homeDir || os.homedir();
    this.pluginRootDir = options.pluginRootDir || resolveDefaultPluginRoot();
    this.pluginDataDir = options.pluginDataDir ||
      (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) ||
      path.join(this.homeDir, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline');
    this.collectLsTelemetryFn = options.collectLsTelemetryFn || collectLsTelemetryAsync;
    this.fetchReleaseFn = options.fetchReleaseFn || fetchLatestPluginReleaseAsync;
    this.resolveCliVersionFn = options.resolveCliVersionFn || resolveInstalledCliVersionAsync;
    this.resolveAppVersionFn = options.resolveAppVersionFn || resolveInstalledAppVersionAsync;
    this.env = options.env;
    this.execFn = options.execFn;
    this._memoryCache = { at: 0, value: 0 };
    this._versionCache = { at: 0, cliVersion: '', appVersion: '' };
    this._transcriptCumulativeCache = new Map();
  }

  async _readTranscriptCumulativeCachedAsync(conversationId, transcriptPath) {
    if (!transcriptPath || typeof transcriptPath !== 'string') return null;
    const key = conversationId || transcriptPath;
    const prevState = this._transcriptCumulativeCache.get(key) || null;
    const res = await readTranscriptCumulativeSummaryAsync(transcriptPath, prevState);
    if (res && key) {
      this._transcriptCumulativeCache.delete(key);
      this._transcriptCumulativeCache.set(key, {
        path: res.path,
        byteOffset: res.byteOffset,
        settledCumulativeUsage: res.settledCumulativeUsage,
        cumulativeUsage: res.cumulativeUsage
      });
      if (this._transcriptCumulativeCache.size > MAX_TRANSCRIPT_CUMULATIVE_CACHE) {
        const oldestKey = this._transcriptCumulativeCache.keys().next().value;
        if (oldestKey) this._transcriptCumulativeCache.delete(oldestKey);
      }
    }
    return res;
  }

  async _resolveInstalledVersionsAsync(forceRefresh = false) {
    const nowMs = Date.now();
    if (!forceRefresh && this._versionCache.at > 0 && (nowMs - this._versionCache.at) < VERSION_CACHE_TTL_MS) {
      return {
        cliVersion: this._versionCache.cliVersion,
        appVersion: this._versionCache.appVersion
      };
    }
    const probeOpts = {
      homeDir: this.homeDir,
      execTimeoutMs: 1500,
      ...(this.env !== undefined ? { env: this.env } : {}),
      ...(this.execFn ? { execFn: this.execFn } : {})
    };
    const [cliRes, appRes] = await Promise.all([
      Promise.resolve(this.resolveCliVersionFn(probeOpts)).catch(() => ({ tag: '' })),
      Promise.resolve(this.resolveAppVersionFn(probeOpts)).catch(() => ({ tag: '' }))
    ]);
    const cliVersion = cliRes?.tag || '';
    const appVersion = appRes?.tag || '';
    this._versionCache = { at: nowMs, cliVersion, appVersion };
    return { cliVersion, appVersion };
  }

  async _readPanelPreferencesAsync() {
    const p = path.join(this.pluginDataDir, 'panel-preferences.json');
    const [saved, st] = await Promise.all([
      readJsonSafeAsync(p),
      fsPromises.stat(p).catch(() => null)
    ]);
    const rawLang = (typeof saved?.langOverride === 'string' && saved.langOverride.trim())
      ? normalizeLanguage(saved.langOverride)
      : '';
    const langOverride = SUPPORTED_LOCALES.includes(rawLang) ? rawLang : '';
    const layoutSource = saved?.layoutSource === 'panel-only' ? 'panel-only' : '';
    return {
      version: 1,
      hasCustomLayout: Boolean(saved?.hasCustomLayout),
      layout: saved?.layout ? validateCliLayoutInput(saved.layout) : null,
      layoutSource,
      langOverride,
      prefsMtimeMs: (st && Number.isFinite(st.mtimeMs)) ? Math.round(st.mtimeMs) : 0,
      viewDensity: saved?.viewDensity === 'strip' ? 'strip' : 'cards',
      autoRefreshSec: [0, 5, 15, 30].includes(Number(saved?.autoRefreshSec)) ? Number(saved.autoRefreshSec) : 15,
      maskEmail: Boolean(saved?.maskEmail)
    };
  }

  async _collectKnownWorkspacesAsync() {
    const appSessionsPath = path.join(this.pluginDataDir, 'sessions.json');
    const cliSessionsPath = path.join(
      this.homeDir,
      '.gemini',
      'antigravity-cli',
      'plugin_data',
      'antigravity-cli-statusline',
      'sessions.json'
    );
    const [sessionsData, cliSessionsData] = await Promise.all([
      readJsonSafeAsync(appSessionsPath),
      path.resolve(cliSessionsPath) !== path.resolve(appSessionsPath)
        ? readJsonSafeAsync(cliSessionsPath)
        : Promise.resolve(null)
    ]);
    const knownWorkspaces = [];
    for (const sourceData of [sessionsData, cliSessionsData]) {
      for (const sess of Object.values(sourceData?.sessions || {})) {
        if (!sess || typeof sess !== 'object') continue;
        if (Array.isArray(sess.workspacePaths)) {
          for (const wp of sess.workspacePaths) {
            if (typeof wp === 'string' && wp.trim()) knownWorkspaces.push(wp);
          }
        }
        if (typeof sess.cwd === 'string' && sess.cwd.trim()) {
          knownWorkspaces.push(sess.cwd);
        }
      }
    }
    return knownWorkspaces;
  }

  async _writePanelPreferencesAsync(prefs) {
    const p = path.join(this.pluginDataDir, 'panel-preferences.json');
    const { prefsMtimeMs: _mtime, ...persisted } = prefs;
    await writeFileAndVerifyNoBOM(p, JSON.stringify(persisted, null, 2));
  }

  async _resolveUpdateInfoAsync({ installedVersion, forceCheck = false }) {
    return resolvePluginUpdateByTtlAsync({
      installedVersion,
      homeDir: this.homeDir,
      pluginDataDir: this.pluginDataDir,
      cachePath: path.join(this.pluginDataDir, 'update_cache.json'),
      ttlMs: UPDATE_CACHE_TTL_MS,
      forceCheck,
      releaseUrl: GITHUB_LATEST_RELEASE_URL,
      timeoutMs: 1500,
      fetchReleaseFn: this.fetchReleaseFn
    });
  }

  async getDashboardSnapshot({
    conversationId = '',
    metaConversationId = '',
    forceRefresh = false,
    checkUpdate = false,
    hostLocale = ''
  } = {}) {
    const appSessionsPath = path.join(this.pluginDataDir, 'sessions.json');
    const cliSessionsPath = path.join(
      this.homeDir,
      '.gemini',
      'antigravity-cli',
      'plugin_data',
      'antigravity-cli-statusline',
      'sessions.json'
    );
    const shouldLoadCliSessions = path.resolve(cliSessionsPath) !== path.resolve(appSessionsPath);

    const settingsSentinelDir = path.join(this.homeDir, '.gemini', '__no_workspace_sentinel__');

    const [
      panelPrefs,
      baseCliSettings,
      hookSessionsData,
      cliHookSessionsData,
      brainSessions,
      installedPlugin,
      installedVersions,
      appModelState
    ] = await Promise.all([
      this._readPanelPreferencesAsync(),
      getSettingsAsync({ cwd: settingsSentinelDir }, { homeDir: this.homeDir }),
      readJsonSafeAsync(appSessionsPath),
      shouldLoadCliSessions ? readJsonSafeAsync(cliSessionsPath) : Promise.resolve(null),
      discoverRecentBrainSessionsAsync(this.homeDir, 15),
      resolveInstalledPluginVersionAsync({ pluginDir: this.pluginRootDir, homeDir: this.homeDir }),
      this._resolveInstalledVersionsAsync(forceRefresh),
      readAppModelStateAsync(this.homeDir)
    ]);
    const {
      selectedModel: appSelectedModel,
      orchestratorModel: appOrchestratorModel,
      orchestratorExecutorModel: appOrchestratorExecutorModel
    } = appModelState;

    // 合併 Hook 對話與磁碟 brain/ 掃描對話
    const sessionMap = new Map();
    for (const bs of brainSessions) {
      sessionMap.set(bs.conversationId, {
        conversationId: bs.conversationId,
        workspacePaths: [],
        cwd: '',
        transcriptPath: bs.transcriptPath,
        artifactDirectoryPath: bs.artifactDirectoryPath,
        modelName: '',
        agentState: 'idle',
        lastHookEvent: '',
        lastHookAt: '',
        updatedAt: bs.updatedAt,
        product: bs.product || 'antigravity',
        hasLocalFiles: true,
        source: 'brain'
      });
    }
    const hookMap = {};
    for (const [sourceProductHint, sourceData] of [
      ['antigravity-cli', cliHookSessionsData],
      ['', hookSessionsData]
    ]) {
      const rawMap = sourceData?.sessions;
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue;
      for (const [id, hs] of Object.entries(rawMap)) {
        if (!hs || typeof hs !== 'object') continue;
        const prevHs = hookMap[id];
        if (!prevHs || Number(hs.updatedAt || 0) >= Number(prevHs.updatedAt || 0)) {
          hookMap[id] = { ...hs, _sourceProductHint: sourceProductHint };
        }
      }
    }
    await Promise.all(Object.entries(hookMap).map(async ([id, hsWithHint]) => {
      if (!hsWithHint || typeof hsWithHint !== 'object') return;
      const { _sourceProductHint, ...hs } = hsWithHint;
      const prev = sessionMap.get(id) || {};
      const inferred = inferProductFromPath(hs.transcriptPath, hs.artifactDirectoryPath);
      const product = prev.product ||
        (inferred !== 'antigravity' ? inferred : (_sourceProductHint || inferred));
      const hasLocalFiles = prev.hasLocalFiles ||
        await pathExistsAsync(hs.transcriptPath) ||
        await pathExistsAsync(hs.artifactDirectoryPath);
      sessionMap.set(id, {
        ...prev,
        ...hs,
        conversationId: id,
        product,
        hasLocalFiles,
        source: 'hook'
      });
    }));

    const isSubagentSession = (s) => Boolean(s?.isSubagent || (s?.rootConversationId && s.rootConversationId !== s.conversationId));
    const sessions = [...sessionMap.values()]
      .sort((a, b) => {
        const subDiff = (isSubagentSession(a) ? 1 : 0) - (isSubagentSession(b) ? 1 : 0);
        if (subDiff !== 0) return subDiff;
        return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
      })
      .slice(0, 15);

    const explicitId = sanitizeConversationId(conversationId) || sanitizeConversationId(metaConversationId);
    const latestId = sanitizeConversationId(hookSessionsData?.latestConversationId || '');
    const isAutoFollow = !explicitId;

    const makeFallbackSession = (id) => ({
      conversationId: id,
      workspacePaths: [],
      cwd: '',
      transcriptPath: '',
      artifactDirectoryPath: '',
      modelName: '',
      agentState: 'idle',
      lastHookEvent: '',
      lastHookAt: '',
      updatedAt: 0,
      product: 'antigravity',
      hasLocalFiles: false
    });

    const autoCandidates = [];
    if (isAutoFollow) {
      const seenIds = new Set();
      const pushCandidate = (s) => {
        if (!s || !s.conversationId || seenIds.has(s.conversationId)) return;
        seenIds.add(s.conversationId);
        autoCandidates.push(s);
      };
      let newestAppUpdatedAt = 0;
      for (const s of sessions) {
        if (!isSubagentSession(s) && s.product === 'antigravity' && s.hasLocalFiles) {
          newestAppUpdatedAt = Math.max(newestAppUpdatedAt, Number(s.updatedAt || 0));
        }
      }
      const latestEntry = latestId ? sessionMap.get(latestId) : null;
      if (
        latestEntry &&
        !isSubagentSession(latestEntry) &&
        latestEntry.product === 'antigravity' &&
        Number(latestEntry.updatedAt || 0) >= newestAppUpdatedAt
      ) {
        pushCandidate(latestEntry);
      }
      for (const s of sessions) {
        if (!isSubagentSession(s) && s.product === 'antigravity' && s.hasLocalFiles) pushCandidate(s);
      }
      for (const s of sessions) {
        if (!isSubagentSession(s) && s.product === 'antigravity') pushCandidate(s);
      }
      if (latestEntry && !isSubagentSession(latestEntry)) pushCandidate(latestEntry);
      for (const s of sessions) {
        if (!isSubagentSession(s)) pushCandidate(s);
      }
      for (const s of sessions) pushCandidate(s);
    }

    let activeSession = null;
    if (explicitId) {
      if (sessionMap.has(explicitId)) {
        activeSession = sessionMap.get(explicitId);
      } else {
        const appBrainDir = path.join(this.homeDir, '.gemini', 'antigravity', 'brain', explicitId);
        const cliBrainDir = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'brain', explicitId);
        const cliCtxFile = path.join(this.homeDir, '.gemini', 'tmp', `ctx_${explicitId}.json`);
        const [hasAppBrain, hasCliBrain, hasCliCtx] = await Promise.all([
          pathExistsAsync(appBrainDir),
          pathExistsAsync(cliBrainDir),
          pathExistsAsync(cliCtxFile)
        ]);
        const inferredExplicitProduct = (!hasAppBrain && (hasCliBrain || hasCliCtx)) ? 'antigravity-cli' : 'antigravity';
        const brainDir = inferredExplicitProduct === 'antigravity-cli' ? (hasCliBrain ? cliBrainDir : '') : (hasAppBrain ? appBrainDir : '');
        activeSession = {
          ...makeFallbackSession(explicitId),
          product: inferredExplicitProduct,
          artifactDirectoryPath: brainDir,
          transcriptPath: brainDir ? path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl') : '',
          hasLocalFiles: Boolean(brainDir)
        };
      }
    } else {
      activeSession = autoCandidates[0] || (latestId ? makeFallbackSession(latestId) : makeFallbackSession(''));
    }

    const panelLayout = panelPrefs.hasCustomLayout ? panelPrefs.layout : null;
    const prelimLayout = panelLayout || baseCliSettings?.ui?.footer;
    const configuredSides = [prelimLayout?.items, prelimLayout?.rightItems].filter(Array.isArray);
    const prelimHasTitle = configuredSides.length
      ? configuredSides.some(items => items.includes('conversation-title'))
      : DEFAULT_APP_ITEMS.includes('conversation-title');

    const probeSessionAsync = (sess) => Promise.all([
      this.collectLsTelemetryFn({
        homeDir: this.homeDir,
        pluginDataDir: this.pluginDataDir,
        conversationId: sess.conversationId || '',
        includeConversationTitle: prelimHasTitle,
        sessionProduct: sess.product || 'antigravity'
      }),
      readTranscriptSummaryAsync(sess.transcriptPath),
      countArtifactsInDirAsync(sess.artifactDirectoryPath),
      this._readTranscriptCumulativeCachedAsync(sess.conversationId || '', sess.transcriptPath)
    ]);

    const updatePromise = this._resolveUpdateInfoAsync({
      installedVersion: installedPlugin.version,
      forceCheck: checkUpdate
    });

    let [[lsResult, transcriptSummary, artifactsCount, transcriptCumulative], updateInfo] = await Promise.all([
      probeSessionAsync(activeSession),
      updatePromise
    ]);

    // 自動追蹤模式：若首選為已銷毀／子代理幽靈對話（LS 404 且無本地檔案與脈絡），自動跳轉下一個有效 2.0 對話
    const ghostIds = new Set();
    if (
      isAutoFollow &&
      lsResult.conversationNotFound &&
      !lsResult.runtimeTelemetry &&
      !transcriptSummary.exists &&
      autoCandidates.length > 1
    ) {
      ghostIds.add(activeSession.conversationId);
      const maxFallbackTries = Math.min(autoCandidates.length, 4);
      for (let idx = 1; idx < maxFallbackTries; idx++) {
        const cand = autoCandidates[idx];
        const [candLs, candTr, candArt, candTrCum] = await probeSessionAsync(cand);
        const isGhost = Boolean(candLs.conversationNotFound && !candLs.runtimeTelemetry && !candTr.exists);
        if (isGhost) {
          ghostIds.add(cand.conversationId);
          continue;
        }
        activeSession = cand;
        lsResult = candLs;
        transcriptSummary = candTr;
        artifactsCount = candArt;
        transcriptCumulative = candTrCum;
        break;
      }
    }

    // 無工作區防洩漏（不退回 process.cwd() / PLUGIN_ROOT）
    const rawWorkspace = (Array.isArray(activeSession.workspacePaths) && activeSession.workspacePaths[0]) ||
      activeSession.cwd || '';
    const resolvedRoot = path.resolve(this.pluginRootDir);
    const hasWorkspace = Boolean(rawWorkspace && path.resolve(rawWorkspace) !== resolvedRoot);
    const projectPath = hasWorkspace ? rawWorkspace : '';
    const cliSettings = hasWorkspace
      ? await getSettingsAsync({ cwd: projectPath }, { homeDir: this.homeDir })
      : baseCliSettings;

    // 決定有效排版與語系（首次智慧繼承 CLI settings.json，嚴格遵守 CLI R27 itemStyles 語意）
    const rawCliItems = Array.isArray(cliSettings?.ui?.footer?.items) ? cliSettings.ui.footer.items : [];
    const cliRightItems = normalizeRightItems(cliSettings?.ui?.footer?.rightItems, rawCliItems);
    const cliHasLeftMetric = rawCliItems.some(x => typeof x === 'string' && x.trim() !== '' && x.trim().toLowerCase() !== 'n' && x.trim().toLowerCase() !== 'newline');
    const cliHasFooter = cliHasLeftMetric || cliRightItems.length > 0;
    const rawCliItemStyles = cliSettings?.ui?.footer?.itemStyles;
    const cliHasSparseItemStyles = Boolean(rawCliItemStyles && typeof rawCliItemStyles === 'object' && !Array.isArray(rawCliItemStyles));
    const inheritedLabelStyle = cliHasSparseItemStyles
      ? 'text'
      : (cliSettings?.ui?.footer?.labelStyle || 'text');
    const cliLayout = validateCliLayoutInput({
      lang: cliSettings?.ui?.language || normalizeLanguage(hostLocale || 'zh-tw'),
      items: cliHasFooter ? (Array.isArray(cliSettings?.ui?.footer?.items) ? cliSettings.ui.footer.items : []) : DEFAULT_APP_ITEMS,
      rightItems: cliHasFooter ? cliRightItems : [],
      itemStyles: cliHasSparseItemStyles ? rawCliItemStyles : {},
      labelStyle: inheritedLabelStyle,
      timeFormat: cliSettings?.ui?.footer?.timeFormat || 'smart',
      barLength: cliSettings?.ui?.footer?.barLength || 10
    });

    const cliCfgCandidates = [
      path.join(this.homeDir, '.gemini', 'settings.json'),
      path.join(this.homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
      ...(hasWorkspace ? [path.join(projectPath, '.gemini', 'settings.json')] : [])
    ];
    const cliStats = await Promise.all(cliCfgCandidates.map(p => fsPromises.stat(p).catch(() => null)));
    let cliSettingsMtimeMs = 0;
    for (const st of cliStats) {
      if (st && Number.isFinite(st.mtimeMs) && st.mtimeMs > cliSettingsMtimeMs) {
        cliSettingsMtimeMs = Math.round(st.mtimeMs);
      }
    }

    const shouldUnlockLegacyCustomLayout = Boolean(
      panelPrefs.hasCustomLayout &&
      panelPrefs.layout &&
      panelPrefs.layoutSource !== 'panel-only' &&
      cliHasFooter &&
      cliSettingsMtimeMs > panelPrefs.prefsMtimeMs
    );
    const effectiveHasCustomLayout = Boolean(
      panelPrefs.hasCustomLayout &&
      panelPrefs.layout &&
      !shouldUnlockLegacyCustomLayout
    );

    const activeLayout = effectiveHasCustomLayout
      ? validateCliLayoutInput(panelPrefs.layout)
      : (panelPrefs.langOverride
          ? validateCliLayoutInput({ ...cliLayout, lang: panelPrefs.langOverride })
          : cliLayout);

    if (
      (activeLayout.items.includes('conversation-title') || (activeLayout.rightItems || []).includes('conversation-title')) &&
      !prelimHasTitle &&
      activeSession.conversationId &&
      !(typeof lsResult?.conversationTitle === 'string' && lsResult.conversationTitle.trim())
    ) {
      const titleProbe = await this.collectLsTelemetryFn({
        homeDir: this.homeDir,
        pluginDataDir: this.pluginDataDir,
        conversationId: activeSession.conversationId,
        includeConversationTitle: true,
        titleOnly: true,
        sessionProduct: activeSession.product || 'antigravity'
      }).catch(() => null);
      if (typeof titleProbe?.conversationTitle === 'string' && titleProbe.conversationTitle.trim()) {
        lsResult = { ...lsResult, conversationTitle: titleProbe.conversationTitle.trim() };
      }
    }

    const isAppProduct = (activeSession.product || 'antigravity') === 'antigravity';
    const isCurrentAppSession = isAppProduct && (
      isAutoFollow ||
      !latestId ||
      activeSession.conversationId === latestId
    );
    const effectiveAppSelectedModel = isCurrentAppSession ? appSelectedModel : '';
    const effectiveAppOrchestratorModel = isCurrentAppSession ? appOrchestratorModel : '';
    const effectiveAppExecutorModel = isCurrentAppSession ? appOrchestratorExecutorModel : '';
    let effectiveSettings = cliSettings;
    if (isAppProduct && cliSettings && typeof cliSettings === 'object') {
      const { model: _ignoredCliModel, orchestrator: _ignoredCliOrchestrator, ...restCliSettings } = cliSettings;
      effectiveSettings = restCliSettings;
      if (effectiveAppOrchestratorModel || effectiveAppExecutorModel) {
        effectiveSettings = {
          ...effectiveSettings,
          orchestrator: {
            ...(effectiveAppOrchestratorModel ? { planner: effectiveAppOrchestratorModel } : {}),
            ...(effectiveAppExecutorModel ? { executor: effectiveAppExecutorModel } : {})
          }
        };
      }
    }

    const { cache, runtimeTelemetry, runtimeTelemetrySource, telemetryStatus } = lsResult;
    const runtimePlannerModel = resolveRuntimeSessionPlannerRef({
      session: activeSession,
      transcript: transcriptSummary,
      appModelState: isAppProduct ? appModelState : null,
      settingsTimestampMs: isAppProduct ? 0 : cliSettingsMtimeMs,
      cache
    });

    const appOrchWrapperName = resolveOrchestratorWrapperDisplayName(effectiveAppSelectedModel, cache, {
      appOrchestratorModel: effectiveAppOrchestratorModel,
      runtimePlannerModel
    });
    const hookOrchWrapperName = (!effectiveAppSelectedModel || isOrchestratorModelName(effectiveAppSelectedModel, cache))
      ? resolveOrchestratorWrapperDisplayName(activeSession.modelName, cache, {
          settings: effectiveAppSelectedModel ? null : effectiveSettings,
          appOrchestratorModel: effectiveAppOrchestratorModel,
          runtimePlannerModel
        })
      : '';
    const cliLatestId = sanitizeConversationId(cliHookSessionsData?.latestConversationId || '');
    const isCliOrchestratorSession = !isAppProduct &&
      typeof effectiveSettings?.model === 'string' &&
      isOrchestratorModelName(effectiveSettings.model, cache) &&
      (
        !cliLatestId ||
        activeSession.conversationId === cliLatestId ||
        activeSession.agentState === 'working' ||
        Boolean(transcriptSummary?.hasOrchestratorSignal) ||
        !activeSession.modelName
      );
    const cliSettingsOrchWrapperName = (!appOrchWrapperName && !hookOrchWrapperName && isCliOrchestratorSession)
      ? resolveOrchestratorWrapperDisplayName(effectiveSettings.model, cache, {
          settings: effectiveSettings,
          runtimePlannerModel
        })
      : '';
    const wrapperDisplayName = appOrchWrapperName || hookOrchWrapperName || cliSettingsOrchWrapperName;
    const wrapperModelId = appOrchWrapperName
      ? effectiveAppSelectedModel
      : (hookOrchWrapperName ? activeSession.modelName : (cliSettingsOrchWrapperName ? effectiveSettings.model : ''));

    const fallbackModel = wrapperDisplayName ||
      runtimeTelemetry?.modelDisplayName ||
      activeSession.modelName ||
      'Gemini';

    const derivedState = activeSession.lastHookEvent === 'Stop'
      ? activeSession.agentState
      : (transcriptSummary.exists ? transcriptSummary.derivedAgentState : (activeSession.agentState || 'idle'));

    const staticWrapperName = wrapperModelId ? resolveOrchestratorWrapperDisplayName(wrapperModelId, cache) : '';
    const didOverrideWrapper = Boolean(wrapperDisplayName && wrapperDisplayName !== staticWrapperName);
    const activePlannerRef = (
      isAppProduct
        ? resolveConfiguredPlannerRef(null, effectiveSettings, effectiveAppOrchestratorModel)
        : resolveConfiguredPlannerRef(null, effectiveSettings, '', wrapperModelId || effectiveSettings?.model || '')
    ) || runtimePlannerModel;
    const plannerCatalogRef = didOverrideWrapper ? resolvePlannerCatalogModelRef(activePlannerRef, cache) : '';

    const resolvedConversationTitle =
      sanitizeConversationTitle(lsResult?.conversationTitle) ||
      sanitizeConversationTitle(activeSession.conversationTitle);

    const meta = {
      conversation_id: activeSession.conversationId || '',
      ...(resolvedConversationTitle ? { conversation_title: resolvedConversationTitle } : {}),
      model: didOverrideWrapper
        ? {
            id: fallbackModel,
            display_name: fallbackModel,
            name: plannerCatalogRef || wrapperModelId || fallbackModel
          }
        : {
            id: wrapperModelId || runtimeTelemetry?.model || fallbackModel,
            display_name: fallbackModel
          },
      agent_state: derivedState,
      artifact_count: artifactsCount,
      ...(hasWorkspace ? { cwd: projectPath, project: { path: projectPath } } : {})
    };
    const quotaMeta = didOverrideWrapper
      ? { ...meta, model: { id: fallbackModel, display_name: fallbackModel } }
      : meta;

    const quotaInfo = resolveModelQuota(fallbackModel, cache, quotaMeta);
    const weeklyInfo = resolveWeeklyQuota(fallbackModel, cache, quotaMeta);
    const contextInfo = await computePureContextInfoAsync({
      runtimeTelemetry,
      transcriptSummary,
      transcriptCumulative,
      isLiveTelemetry: runtimeTelemetrySource !== undefined
        ? runtimeTelemetrySource === 'live'
        : telemetryStatus?.source === 'live',
      cache,
      fallbackModel,
      meta,
      cliSettings,
      conversationId: activeSession.conversationId || '',
      homeDir: this.homeDir,
      pluginDataDir: this.pluginDataDir
    });

    // 控制只對啟用中指標做昂貴探針（避免無工作區誤掃、避免 Windows 頻繁開 PowerShell）
    const activeItemsSet = new Set([
      ...activeLayout.items,
      ...(Array.isArray(activeLayout.rightItems) ? activeLayout.rightItems : [])
    ].filter(x => x !== 'n'));
    if (!hasWorkspace) {
      activeItemsSet.delete('git-branch');
      activeItemsSet.delete('vcs-dirty');
      activeItemsSet.delete('subagents');
    }

    const nowMs = Date.now();
    const skipFreshMemory = !forceRefresh && activeItemsSet.has('memory-usage') && (nowMs - this._memoryCache.at) < MEMORY_CACHE_TTL_MS;
    const probeItemsSet = new Set(activeItemsSet);
    if (skipFreshMemory) probeItemsSet.delete('memory-usage');

    const metrics = await extractMetricsAsync(
      meta,
      activeLayout.lang,
      fallbackModel,
      cache,
      { email: cache?.email || '', planTier: cache?.planTier || '' },
      quotaInfo,
      contextInfo,
      weeklyInfo,
      {
        homeDir: this.homeDir,
        pluginDataDir: this.pluginDataDir,
        settings: effectiveSettings,
        runtimePlannerModel,
        hookSession: activeSession,
        runtimeTelemetry,
        transcriptSummary,
        appSelectedModel: effectiveAppSelectedModel,
        timeFormat: activeLayout.timeFormat,
        barLength: activeLayout.barLength,
        maxTitleWidth: 60,
        footerItems: probeItemsSet,
        workspacePath: projectPath,
        cliVersion: installedVersions.cliVersion,
        appVersion: installedVersions.appVersion,
        skipVersionProbes: true,
        pluginVersion: installedPlugin.tag || `v${installedPlugin.version}`,
        pluginUpdateAvailable: updateInfo.updateAvailable,
        pluginUpdateCurrentTag: updateInfo.installedTag,
        pluginUpdateLatestTag: updateInfo.latestTag,
        ...(this.execFn ? { execFn: this.execFn } : {})
      }
    );

    if (activeItemsSet.has('memory-usage')) {
      if (skipFreshMemory) {
        metrics.rssMem = this._memoryCache.value;
        metrics.memUsage = `${this._memoryCache.value}MB`;
      } else {
        this._memoryCache = { at: nowMs, value: metrics.rssMem };
      }
    }

    if (!hasWorkspace) {
      const noneStr = activeLayout.lang === 'zh-tw'
        ? '無'
        : (activeLayout.lang === 'zh-cn' ? '无' : (activeLayout.lang === 'jp' ? 'なし' : 'N/A'));
      metrics.projectName = noneStr;
      metrics.projectFullPath = noneStr;
    }

    if (panelPrefs.maskEmail && metrics.accountEmail) {
      metrics.accountEmail = maskEmailAddress(metrics.accountEmail);
    }

    const textDict = buildI18nDict(activeLayout.lang, metrics, 'text');
    const emojiDict = buildI18nDict(activeLayout.lang, metrics, 'emoji');
    const nfDict = buildI18nDict(activeLayout.lang, metrics, 'nf');

    const renderedItems = { text: {}, emoji: {}, nf: {} };
    for (const key of Object.keys(textDict)) {
      renderedItems.text[key] = parseMetricRenderPayload(textDict[key]);
      renderedItems.emoji[key] = parseMetricRenderPayload(emojiDict[key]);
      renderedItems.nf[key] = parseMetricRenderPayload(nfDict[key]);
    }

    const hookSync = checkPluginHookSync({
      home: this.homeDir,
      currentPluginDir: this.pluginRootDir,
      workspacePath: projectPath
    });

    const visibleSessions = sessions.filter(
      s => !ghostIds.has(s.conversationId) &&
        (!isSubagentSession(s) || s.conversationId === activeSession.conversationId || s.conversationId === explicitId)
    );

    const snapshot = {
      layout: activeLayout,
      cliLayout,
      hasCustomLayout: effectiveHasCustomLayout,
      panelPrefs: {
        viewDensity: panelPrefs.viewDensity,
        autoRefreshSec: panelPrefs.autoRefreshSec,
        maskEmail: panelPrefs.maskEmail
      },
      session: {
        conversationId: activeSession.conversationId || '',
        conversationTitle: resolvedConversationTitle,
        isAutoFollow,
        product: activeSession.product || 'antigravity',
        hasWorkspace,
        projectPath,
        agentState: derivedState,
        lastHookEvent: activeSession.lastHookEvent || '',
        lastHookAt: activeSession.lastHookAt || '',
        stepCount: transcriptSummary.stepCount,
        lastToolName: transcriptSummary.lastToolName,
        lastToolSummary: transcriptSummary.lastToolSummary,
        lastError: transcriptSummary.lastError
      },
      sessions: visibleSessions.map(s => ({
        conversationId: s.conversationId,
        product: s.product || 'antigravity',
        workspacePath: (Array.isArray(s.workspacePaths) && s.workspacePaths[0]) || s.cwd || '',
        modelName: s.modelName || '',
        agentState: s.agentState || 'idle',
        updatedAt: s.updatedAt || 0
      })),
      telemetryStatus,
      quotas: {
        shortTerm: {
          remainingPct: Math.round(quotaInfo.remaining_percentage ?? 100),
          resetTime: quotaInfo.reset_time || '',
          refreshesIn: quotaInfo.refreshes_in || ''
        },
        weekly: {
          remainingPct: Math.round(weeklyInfo.remaining_percentage ?? 100),
          resetTime: weeklyInfo.reset_time || '',
          refreshesIn: weeklyInfo.refreshes_in || ''
        }
      },
      context: {
        usedPct: Number(contextInfo.usedPctNum.toFixed(1)),
        tokenPct: Number(contextInfo.tokenPctNum.toFixed(1)),
        totalInput: contextInfo.totalInput,
        effectiveCeiling: contextInfo.effectiveTokenCeiling,
        contextSize: contextInfo.contextSize,
        cacheHitRate: (typeof contextInfo.cacheHitRatePct === 'number' && Number.isFinite(contextInfo.cacheHitRatePct))
          ? Number(contextInfo.cacheHitRatePct.toFixed(1))
          : null,
        cacheHitTotalRate: (typeof contextInfo.cacheHitTotalRatePct === 'number' && Number.isFinite(contextInfo.cacheHitTotalRatePct))
          ? Number(contextInfo.cacheHitTotalRatePct.toFixed(1))
          : null,
        cacheReadTokens: contextInfo.cacheReadTokens,
        uncachedInputTokens: contextInfo.uncachedInputTokens,
        cacheCreationTokens: contextInfo.cacheCreationTokens,
        usage: contextInfo.effectiveUsage || null,
        cumulativeUsage: contextInfo.cumulativeUsage || null,
        tokenBreakdown: runtimeTelemetry?.tokenBreakdown || []
      },
      renderedItems,
      updateInfo,
      hookSync: {
        status: hookSync.status,
        pluginVersion: hookSync.pluginVersion,
        hookVersion: hookSync.hookVersion,
        needsAutoUpdate: isOutdatedCliHookSync(hookSync)
      },
      registry: {
        supportedLocales: SUPPORTED_LOCALES,
        categories: METRIC_CATEGORIES,
        metrics: METRICS,
        adjacentPairs: ADJACENT_PAIRS,
        emojiMap: EMOJI_MAP,
        nerdFontMap: NERD_FONT_MAP
      },
      orderExpressions: formatOrderExpressions(
        activeLayout.items,
        activeLayout.itemStyles,
        activeLayout.labelStyle,
        ALL_STANDARD_METRIC_IDS,
        activeLayout.rightItems
      )
    };

    return {
      snapshot,
      plainText: this.formatPlainTextSummary(snapshot)
    };
  }

  formatPlainTextSummary(snapshot) {
    const s = snapshot.session;
    const q = snapshot.quotas;
    const c = snapshot.context;
    const model = snapshot.renderedItems?.text?.['model-name']?.valueText || 'Unknown';
    const branch = snapshot.renderedItems?.text?.['git-branch']?.valueText || 'N/A';
    let cacheHitLine = '';
    if (typeof c.cacheHitRate === 'number') {
      cacheHitLine = ` | Cache Hit: ${c.cacheHitRate.toFixed(1)}%`;
      if (typeof c.cacheHitTotalRate === 'number') {
        cacheHitLine += ` (Total: ${c.cacheHitTotalRate.toFixed(1)}%)`;
      }
    } else if (typeof c.cacheHitTotalRate === 'number') {
      cacheHitLine = ` | Total Cache Hit: ${c.cacheHitTotalRate.toFixed(1)}%`;
    }
    return [
      `Model: ${model}`,
      `Quota (5h / 7d): ${q.shortTerm.remainingPct}% / ${q.weekly.remainingPct}%`,
      `Context: ${c.usedPct}% (${c.totalInput} / ${c.effectiveCeiling})${cacheHitLine}`,
      `Workspace: ${s.hasWorkspace ? s.projectPath : 'None'} (Git: ${branch})`,
      `Agent State: ${s.agentState} | Steps: ${s.stepCount} | Plugin: v${snapshot.updateInfo.installedVersion}`,
      `Telemetry Source: ${snapshot.telemetryStatus.source}`
    ].join('\n');
  }

  async saveConfig({
    action = 'save-panel',
    layout = null,
    panelPrefs = null,
    deployHooks = undefined,
    orderExpression = '',
    workspacePath = ''
  } = {}) {
    if (action === 'parse-order-expression') {
      const parsed = parseOrderAndStyles(String(orderExpression || ''), ALL_STANDARD_METRIC_IDS);
      return {
        parsed,
        orderExpressions: formatOrderExpressions(
          parsed.items,
          parsed.itemStyles,
          'text',
          ALL_STANDARD_METRIC_IDS,
          parsed.rightItems
        )
      };
    }

    const currentPrefs = await this._readPanelPreferencesAsync();
    const nextPrefs = { ...currentPrefs };
    if (panelPrefs && typeof panelPrefs === 'object') {
      if (panelPrefs.viewDensity === 'strip' || panelPrefs.viewDensity === 'cards') {
        nextPrefs.viewDensity = panelPrefs.viewDensity;
      }
      if ([0, 5, 15, 30].includes(Number(panelPrefs.autoRefreshSec))) {
        nextPrefs.autoRefreshSec = Number(panelPrefs.autoRefreshSec);
      }
      if (typeof panelPrefs.maskEmail === 'boolean') {
        nextPrefs.maskEmail = panelPrefs.maskEmail;
      }
    }

    if (action === 'reset-from-cli') {
      nextPrefs.hasCustomLayout = false;
      nextPrefs.layout = null;
      nextPrefs.layoutSource = '';
      nextPrefs.langOverride = '';
      await this._writePanelPreferencesAsync(nextPrefs);
      return { ok: true, action };
    }

    if (action === 'save-lang') {
      const rawLang = typeof layout?.lang === 'string' ? normalizeLanguage(layout.lang) : '';
      const nextLang = SUPPORTED_LOCALES.includes(rawLang) ? rawLang : 'zh-tw';
      if (nextPrefs.hasCustomLayout && nextPrefs.layout) {
        nextPrefs.layout = validateCliLayoutInput({ ...nextPrefs.layout, lang: nextLang });
      } else {
        nextPrefs.hasCustomLayout = false;
        nextPrefs.layout = null;
        nextPrefs.layoutSource = '';
        nextPrefs.langOverride = nextLang;
      }
      await this._writePanelPreferencesAsync(nextPrefs);
      return { ok: true, action, lang: nextLang };
    }

    if (action === 'save-prefs') {
      await this._writePanelPreferencesAsync(nextPrefs);
      return { ok: true, action };
    }

    const validatedLayout = validateCliLayoutInput(layout || nextPrefs.layout || {});

    let cliSyncResult = null;
    if (action === 'save-both') {
      const knownWorkspaces = await this._collectKnownWorkspacesAsync();
      const hookSyncBefore = checkPluginHookSync({
        home: this.homeDir,
        currentPluginDir: this.pluginRootDir,
        workspacePath
      });
      const explicitDeploy = typeof deployHooks === 'boolean' ? deployHooks : undefined;
      const shouldAutoUpdateHooks = explicitDeploy === undefined && isOutdatedCliHookSync(hookSyncBefore);
      const effectiveDeployHooks = explicitDeploy === true || shouldAutoUpdateHooks;

      let shouldHealDeadStatusLine = false;
      if (effectiveDeployHooks && explicitDeploy !== false) {
        const hooksDir = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'hooks');
        const candidateSettingsPaths = [
          path.join(this.homeDir, '.gemini', 'settings.json'),
          path.join(this.homeDir, '.gemini', 'antigravity-cli', 'settings.json')
        ];
        if (workspacePath && typeof workspacePath === 'string' && workspacePath.trim()) {
          candidateSettingsPaths.push(path.join(workspacePath.trim(), '.gemini', 'settings.json'));
        }
        const layerSettings = await Promise.all(candidateSettingsPaths.map(p => readJsonSafeAsync(p)));
        for (const layerObj of layerSettings) {
          const existingSl = (layerObj?.statusLine && typeof layerObj.statusLine === 'object')
            ? layerObj.statusLine
            : null;
          if (
            existingSl &&
            existingSl.enabled !== false &&
            isDeadDeployedHardcodedStatusLineCommand(existingSl.command, hooksDir)
          ) {
            shouldHealDeadStatusLine = true;
            break;
          }
        }
      }

      const syncOut = saveCliSettingsAtomicSync({
        homeDir: this.homeDir,
        pluginRootDir: this.pluginRootDir,
        workspacePath,
        knownWorkspaces,
        config: validatedLayout,
        deployHooks: effectiveDeployHooks,
        updateStatusLine: explicitDeploy === true,
        healDeadStatusLineOnly: explicitDeploy !== true && shouldHealDeadStatusLine
      });
      cliSyncResult = {
        ...syncOut,
        hooksAutoUpdated: shouldAutoUpdateHooks,
        hookSyncBefore: {
          status: hookSyncBefore.status,
          pluginVersion: hookSyncBefore.pluginVersion,
          hookVersion: hookSyncBefore.hookVersion
        }
      };

      const anyCliUpdated = Array.isArray(syncOut.results) && syncOut.results.some(r => r && r.updated);
      if (anyCliUpdated) {
        nextPrefs.hasCustomLayout = false;
        nextPrefs.layout = null;
        nextPrefs.layoutSource = '';
        nextPrefs.langOverride = '';
      } else {
        nextPrefs.hasCustomLayout = true;
        nextPrefs.layout = validatedLayout;
        nextPrefs.layoutSource = 'panel-only';
        nextPrefs.langOverride = '';
      }
      await this._writePanelPreferencesAsync(nextPrefs);
    } else {
      nextPrefs.hasCustomLayout = true;
      nextPrefs.layout = validatedLayout;
      nextPrefs.layoutSource = 'panel-only';
      nextPrefs.langOverride = '';
      await this._writePanelPreferencesAsync(nextPrefs);
    }

    return {
      ok: true,
      action,
      layout: validatedLayout,
      orderExpressions: formatOrderExpressions(
        validatedLayout.items,
        validatedLayout.itemStyles,
        validatedLayout.labelStyle,
        ALL_STANDARD_METRIC_IDS,
        validatedLayout.rightItems
      ),
      cliSyncResult
    };
  }
}
