import { buildI18nDict } from '../../skills/agy-cli-statusline/scripts/lib/metrics/i18n.mjs';
import { stripAnsi } from '../../skills/agy-cli-statusline/scripts/lib/renderers/ansi.mjs';

export const PLUGIN_UPDATE_SHORT_LABELS = Object.freeze({
  'zh-tw': '更新提醒',
  'zh-cn': '更新提醒',
  'us': 'Update',
  'jp': '更新通知'
});

const STUB_METRICS = Object.freeze({
  fallbackModel: 'Model',
  quotaColor: '',
  quotaVal: '100%',
  quotaBarVal: '[██████████]',
  countdownVal: '0m',
  quotaResetTimeVal: '00:00',
  weeklyQuotaColor: '',
  weeklyQuotaVal: '100%',
  weeklyQuotaBarVal: '[██████████]',
  weeklyCountdownVal: '0m',
  weeklyResetTimeVal: '00:00',
  contextColor: '',
  usedPct: '0%',
  contextBarVal: '[░░░░░░░░░░]',
  tokenCount: '0',
  tokenBarVal: '[░░░░░░░░░░]',
  cacheHitRateColor: '',
  cacheHitRateVal: '--',
  cacheHitRateBarVal: '[░░░░░░░░░░]',
  cacheHitTotalRateColor: '',
  cacheHitTotalRateVal: '--',
  cacheHitTotalRateBarVal: '[░░░░░░░░░░]',
  planTier: 'Free',
  accountEmail: 'a@b',
  agentState: 'idle',
  toolConfirmPending: false,
  pendingInputCount: 0,
  backgroundTasksCount: 0,
  subagentsCount: 0,
  artifactsCount: 0,
  gitBranch: 'main',
  vcsDirtyFlag: false,
  vcsDirtyLabel: 'clean',
  vcsType: 'git',
  projectName: 'proj',
  projectFullPath: '/proj',
  memUsage: '0MB',
  sandboxEnabled: false,
  sandboxStatusVal: 'off',
  cliVersion: 'v0.0.0',
  appVersion: 'v0.0.0',
  pluginVersion: 'v0.0.0',
  pluginUpdateAvailable: false,
  pluginUpdateCurrentTag: '',
  pluginUpdateLatestTag: '',
  conversationIdShort: '00000000',
  conversationTitle: '',
  agentProfileName: 'Default',
  mode: 'Default',
  isOrchestrator: false,
  activeModelName: '',
  activeModelRole: ''
});

const staticLabelCache = new Map();

/**
 * 依語系取得全部指標的靜態文字模式短標籤（自 buildI18nDict 單一真實來源解析並快取）。
 * @param {string} lang
 * @returns {Record<string, string>}
 */
export function getStaticMetricTextLabels(lang) {
  const normLang = PLUGIN_UPDATE_SHORT_LABELS[lang] ? lang : 'us';
  if (staticLabelCache.has(normLang)) {
    return staticLabelCache.get(normLang);
  }
  const dict = buildI18nDict(normLang, STUB_METRICS, 'text');
  const labels = {};
  for (const [key, rawVal] of Object.entries(dict)) {
    const plain = stripAnsi(String(rawVal ?? ''));
    const colonIdx = plain.indexOf(':');
    if (colonIdx > 0 && colonIdx < 24) {
      labels[key] = plain.slice(0, colonIdx).trim();
    }
  }
  labels['plugin-update'] = PLUGIN_UPDATE_SHORT_LABELS[normLang];
  staticLabelCache.set(normLang, labels);
  return labels;
}

/**
 * 解析編輯模式「文字樣式按鈕」顯示的精準短標籤。
 * @param {string} id
 * @param {{ editLang?: string, snapLang?: string, renderedItems?: object, shortTitle?: string, fallbackShort?: string }} opts
 * @returns {string}
 */
export function resolveMetricStyleTextLabel(id, {
  editLang = 'us',
  snapLang = 'us',
  renderedItems = null,
  shortTitle = '',
  fallbackShort = ''
} = {}) {
  if (id === 'plugin-update') {
    return PLUGIN_UPDATE_SHORT_LABELS[editLang] || PLUGIN_UPDATE_SHORT_LABELS.us;
  }
  const renderedInfo = renderedItems?.text?.[id];
  if (editLang === snapLang && renderedInfo?.label) {
    return renderedInfo.label;
  }
  const staticLabel = getStaticMetricTextLabels(editLang)[id];
  if (staticLabel) {
    return staticLabel;
  }
  return shortTitle || fallbackShort || id;
}

/**
 * 解析編輯模式 Chip 標題（支援跨語系即時切換與無更新時 plugin-update 短名）。
 * @param {string} id
 * @param {{ editLang?: string, snapLang?: string, renderedItems?: object, metricDef?: object, isBarMetric?: boolean, barSuffix?: string }} opts
 * @returns {string}
 */
export function resolveChipShortTitle(id, {
  editLang = 'us',
  snapLang = 'us',
  renderedItems = null,
  metricDef = null,
  isBarMetric = false,
  barSuffix = 'Bar'
} = {}) {
  if (id === 'plugin-update') {
    return PLUGIN_UPDATE_SHORT_LABELS[editLang] || PLUGIN_UPDATE_SHORT_LABELS.us;
  }
  const renderedInfo = renderedItems?.text?.[id];
  const baseLabel = (editLang === snapLang && renderedInfo?.label)
    ? renderedInfo.label
    : (getStaticMetricTextLabels(editLang)[id] || '');
  if (baseLabel) {
    return isBarMetric ? `${baseLabel} ${barSuffix}` : baseLabel;
  }
  return metricDef?.descriptions?.[editLang] || metricDef?.descriptions?.us || id;
}
