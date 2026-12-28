import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ADJACENT_PAIRS,
  ALL_STANDARD_METRIC_IDS,
  EMOJI_MAP,
  NERD_FONT_MAP,
  SUPPORTED_LOCALES
} from '../lib/metrics/registry.mjs';
import {
  buildI18nDict,
  formatActiveModelDisplay
} from '../lib/metrics/i18n.mjs';
import { formatOrderExpressions } from '../lib/metrics/layout-utils.mjs';
import { normalizeLabelStyle } from '../lib/core/normalize.mjs';
import { normalizeR27FooterStyles } from '../lib/core/cli-deploy.mjs';
import { getDisplayWidth } from '../lib/renderers/ansi.mjs';
import { preprocessAdjacentItems, renderStatusLine } from '../lib/renderers/standard.mjs';
import { parseOrderAndStyles } from '../configure-statusline.mjs';
import * as statuslineQuotaExports from '../statusline-quota.mjs';
import { validateCliLayoutInput } from '../../../../scripts/mcp/cli-settings-bridge.mjs';
import { StatuslineService } from '../../../../scripts/mcp/statusline-service.mjs';
import {
  BLUE_BOLD,
  CONFIGURE_SCRIPT_PATH,
  GREEN_BOLD,
  PROJECT_ROOT,
  RESET,
  makeTempHome,
  rmRfSync,
  runScript,
  runStatusline,
  stripAnsi
} from './helpers.mjs';

const sampleMetrics = {
  fallbackModel: 'Gemini 3.1 Pro',
  quotaColor: BLUE_BOLD,
  quotaVal: '100%',
  quotaBarVal: `${BLUE_BOLD}[██████████]${RESET}`,
  countdownVal: '4h 59m',
  quotaResetTimeVal: '18:30',
  weeklyQuotaColor: GREEN_BOLD,
  weeklyQuotaVal: '72%',
  weeklyQuotaBarVal: `${GREEN_BOLD}[███████░░░]${RESET}`,
  weeklyCountdownVal: '5d 12h',
  weeklyResetTimeVal: '2026/10/20 12:00',
  contextColor: BLUE_BOLD,
  usedPct: '15%',
  contextBarVal: `${BLUE_BOLD}[██░░░░░░░░]${RESET}`,
  tokenCount: `${BLUE_BOLD}12.5k${RESET}`,
  tokenBarVal: `${BLUE_BOLD}[█░░░░░░░░░]${RESET}`,
  cacheHitRatePct: 90,
  cacheHitRateColor: BLUE_BOLD,
  cacheHitRateVal: `${BLUE_BOLD}90.0%${RESET}`,
  cacheHitRateBarVal: `${BLUE_BOLD}[█████████░]${RESET}`,
  cacheHitTotalRatePct: 80,
  cacheHitTotalRateColor: BLUE_BOLD,
  cacheHitTotalRateVal: `${BLUE_BOLD}80.0%${RESET}`,
  cacheHitTotalRateBarVal: `${BLUE_BOLD}[████████░░]${RESET}`,
  planTier: 'Pro',
  accountEmail: 'dev@example.com',
  agentState: 'working',
  toolConfirmPending: true,
  pendingInputCount: 2,
  backgroundTasksCount: 1,
  subagentsCount: 3,
  artifactsCount: 4,
  gitBranch: 'main',
  vcsDirtyFlag: false,
  vcsDirtyGlyph: '',
  vcsDirtyLabel: '無變更',
  vcsType: 'git',
  projectName: 'my/proj',
  projectFullPath: '/Users/dev/my/proj',
  memUsage: '128MB',
  sandboxEnabled: true,
  sandboxStatusVal: '啟用',
  cliVersion: 'v1.2.3',
  appVersion: 'v2.34.0',
  pluginVersion: 'v2.2.2',
  pluginUpdateAvailable: true,
  pluginUpdateCurrentTag: 'v2.2.0',
  pluginUpdateLatestTag: 'v2.2.2',
  conversationIdShort: 'c4a861dd',
  conversationTitle: 'fix: statusline-nf',
  agentProfileName: 'Default',
  mode: 'Interactive',
  isOrchestrator: true,
  activeModelName: 'Gemini 4 Carbon (High)',
  activeModelRole: 'planner'
};

test('1. NERD_FONT_MAP contract: 47 keys, unique 35 BMP PUA codepoints, and statusline-quota export', () => {
  const keys = Object.keys(NERD_FONT_MAP);
  assert.equal(keys.length, 47);
  assert.deepEqual(keys.sort(), Object.keys(EMOJI_MAP).sort());
  assert.strictEqual(statuslineQuotaExports.NERD_FONT_MAP, NERD_FONT_MAP);

  const uniqueCodepoints = new Set();
  const barOnlyIds = new Set(ADJACENT_PAIRS.map(p => p.bar));
  const mergedIds = new Set(ADJACENT_PAIRS.map(p => p.merged));

  for (const id of ALL_STANDARD_METRIC_IDS) {
    const glyph = NERD_FONT_MAP[id];
    assert.equal(typeof glyph, 'string');
    assert.ok(glyph.length > 0, `NERD_FONT_MAP[${id}] must be non-empty`);
    const cp = glyph.codePointAt(0);
    assert.ok(cp >= 0xe000 && cp <= 0xf8ff, `NERD_FONT_MAP[${id}] U+${cp.toString(16)} must be in BMP PUA`);
    if (!barOnlyIds.has(id)) {
      assert.equal(uniqueCodepoints.has(cp), false, `Duplicate Nerd Font codepoint for ${id}`);
      uniqueCodepoints.add(cp);
    }
  }
  assert.equal(uniqueCodepoints.size, 35);

  for (const pair of ADJACENT_PAIRS) {
    assert.equal(NERD_FONT_MAP[pair.bar], NERD_FONT_MAP[pair.val]);
    assert.equal(NERD_FONT_MAP[pair.merged], NERD_FONT_MAP[pair.val]);
    assert.ok(mergedIds.has(pair.merged));
  }
});

test('2. normalizeLabelStyle handles nf aliases and wizard strings without emoji collision', () => {
  const nfInputs = [
    'nf',
    'NF',
    'nerd',
    'nerdfont',
    'nerd-font',
    'nerd_font',
    'nerd font',
    'Nerd Font 圖示（需終端支援 Nerd Font）（nf）',
    'Nerd Font 图标（需终端支持 Nerd Font）（nf）',
    'Nerd Font icons (requires Nerd Font in terminal) (nf)',
    'Nerd Font アイコン（Nerd Font 対応端末が必要）（nf）'
  ];
  for (const input of nfInputs) {
    assert.equal(normalizeLabelStyle(input), 'nf', `Input "${input}" must normalize to 'nf'`);
  }
  const questionsData = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'skills/agy-cli-statusline/resources/questions.json'), 'utf8'));
  for (const lang of SUPPORTED_LOCALES) {
    const nfOpt = questionsData[lang].style_options[2];
    assert.ok(nfOpt.includes('\uEE0D  '), `[${lang}] style_options[2] must include \\uEE0D sample glyph followed by two spaces`);
    assert.equal(normalizeLabelStyle(nfOpt), 'nf', `[${lang}] style_options[2] must normalize to 'nf'`);
  }
  assert.equal(normalizeLabelStyle('emoji'), 'emoji');
  assert.equal(normalizeLabelStyle('Emoji 圖示（例如：🤖 Gemini 3.1 Pro）（emoji）'), 'emoji');
  assert.equal(normalizeLabelStyle('text'), 'text');
  assert.equal(normalizeLabelStyle(undefined), 'text');
});

test('3. getDisplayWidth counts Nerd Font BMP PUA glyphs as width 1 and preserves Emoji width 2', () => {
  assert.equal(getDisplayWidth('\uEE0D'), 1);
  assert.equal(getDisplayWidth('\uF240'), 1);
  assert.equal(getDisplayWidth('\uF126'), 1);
  assert.equal(getDisplayWidth('\uEAE1'), 1);
  assert.equal(getDisplayWidth('\uF240 100%'), 6);
  assert.equal(getDisplayWidth('\uF240  100%'), 7);
  assert.equal(getDisplayWidth('🤖'), 2);
});

test('4. buildI18nDict renders all 47 keys across 4 locales in nf mode with active-model & plugin-update', () => {
  for (const lang of SUPPORTED_LOCALES) {
    const nfDict = buildI18nDict(lang, sampleMetrics, 'nf');
    for (const key of Object.keys(NERD_FONT_MAP)) {
      const rendered = stripAnsi(nfDict[key]);
      const expectedGlyph = NERD_FONT_MAP[key];
      assert.ok(rendered.startsWith(`${expectedGlyph}  `), `[${lang}] ${key} must start with Nerd Font glyph followed by two spaces`);
      assert.ok(!rendered.slice(expectedGlyph.length + 2).startsWith(' '), `[${lang}] ${key} must not have more than two spaces after glyph`);
      assert.ok(!rendered.slice(expectedGlyph.length + 2).startsWith(':'), `[${lang}] ${key} must not start with colon`);
      if (key === 'plugin-update') {
        const lines = rendered.split('\n');
        assert.equal(lines.length, 2);
        assert.ok(lines[0].startsWith(`${NERD_FONT_MAP['plugin-update']}  v2.2.0 → v2.2.2`));
        assert.ok(lines[1].startsWith('agy plugin install '));
      }
    }

    const noUpdate = buildI18nDict(lang, { ...sampleMetrics, pluginUpdateAvailable: false, pluginUpdateLatestTag: '' }, 'nf');
    assert.equal(noUpdate['plugin-update'], '');
  }

  assert.equal(stripAnsi(formatActiveModelDisplay(sampleMetrics, 'zh-tw', 'nf')), `${NERD_FONT_MAP['active-model']}  規劃者 → Gemini 4 Carbon (High)`);
  assert.equal(stripAnsi(formatActiveModelDisplay({ isOrchestrator: true, activeModelName: '' }, 'us', 'nf')), `${NERD_FONT_MAP['active-model']}  Pending`);
  assert.equal(stripAnsi(formatActiveModelDisplay({ isOrchestrator: false, activeModelName: '' }, 'zh-tw', 'nf')), `${NERD_FONT_MAP['active-model']}  關閉`);
});

test('5. Tri-state adjacent merge, conflict separation, and R27 text enforcement', () => {
  assert.deepEqual(preprocessAdjacentItems(['quota', 'quota-bar'], { quota: 'nf', 'quota-bar': 'nf' }), ['quota+bar']);
  assert.deepEqual(preprocessAdjacentItems(['quota', 'quota-bar'], { quota: 'nf', 'quota-bar': 'emoji' }), ['quota', 'quota-bar']);
  assert.deepEqual(preprocessAdjacentItems(['quota', 'quota-bar'], { quota: 'nf' }), ['quota', 'quota-bar']);

  const mixedDict = buildI18nDict('zh-tw', sampleMetrics, 'text', {
    quota: 'nf',
    'quota-bar': 'nf',
    'git-branch': 'emoji'
  });
  assert.equal(stripAnsi(mixedDict['quota+bar']), `${NERD_FONT_MAP.quota}  100% [██████████]`);
  assert.equal(stripAnsi(mixedDict['git-branch']), '🔀 main');
  assert.equal(stripAnsi(mixedDict['model-name']), '模型: Gemini 3.1 Pro');

  // R27: itemStyles: {} overrides residual global labelStyle: 'nf'
  const r27Dict = buildI18nDict('zh-tw', sampleMetrics, 'nf', {});
  assert.equal(stripAnsi(r27Dict['model-name']), '模型: Gemini 3.1 Pro');
  assert.equal(stripAnsi(r27Dict['quota+bar']), '五小時可用: 100% [██████████]');
});

test('6. renderStatusLine fallback strips leading Nerd Font glyph from model-name', () => {
  const nfDict = buildI18nDict('zh-tw', sampleMetrics, 'nf');
  const lines = renderStatusLine([], nfDict, 80);
  assert.equal(lines.length, 1);
  const plain = stripAnsi(lines[0]);
  assert.ok(plain.includes('? for shortcuts'));
  assert.ok(plain.includes('Gemini 3.1 Pro'));
  assert.ok(!plain.includes(NERD_FONT_MAP['model-name']));
});

test('7. parseOrderAndStyles supports nf prefixes without breaking n newline token', () => {
  const testIds = ['model-name', 'quota', 'context-used', 'git-branch', 'memory-usage'];

  const r1 = parseOrderAndStyles('nf:model-name, NF:quota, nf-context-used, nf_git-branch, n, nf5', testIds);
  assert.deepEqual(r1.items, ['model-name', 'quota', 'context-used', 'git-branch', 'n', 'memory-usage']);
  assert.deepEqual(r1.itemStyles, {
    'model-name': 'nf',
    quota: 'nf',
    'context-used': 'nf',
    'git-branch': 'nf',
    'memory-usage': 'nf'
  });

  const r2 = parseOrderAndStyles('nf1, nf:2, nf-3, nf_4, nf 5', testIds);
  assert.deepEqual(r2.items, testIds);
  assert.deepEqual(r2.itemStyles, {
    'model-name': 'nf',
    quota: 'nf',
    'context-used': 'nf',
    'git-branch': 'nf',
    'memory-usage': 'nf'
  });

  const r3 = parseOrderAndStyles('nf quota, ｎｆ：ｇｉｔ－ｂｒａｎｃｈ', testIds);
  assert.deepEqual(r3.items, ['quota', 'git-branch']);
  assert.deepEqual(r3.itemStyles, { quota: 'nf', 'git-branch': 'nf' });

  const r4 = parseOrderAndStyles(
    'nf: 1. 🤖 \uEE0D  目前使用的人工智慧模型名稱（model-name）, nf2. 🔋 \uF240  帳號五小時可用額度百分比（quota）',
    testIds
  );
  assert.deepEqual(r4.items, ['model-name', 'quota']);
  assert.deepEqual(r4.itemStyles, { 'model-name': 'nf', quota: 'nf' });

  // Space-separated newline `n` must NOT collide with `nf`
  const r5 = parseOrderAndStyles('e1 n nf2', testIds);
  assert.deepEqual(r5.items, ['model-name', 'n', 'quota']);
  assert.deepEqual(r5.itemStyles, { 'model-name': 'emoji', quota: 'nf' });

  const r6 = parseOrderAndStyles('nf model-name n quota', testIds);
  assert.deepEqual(r6.items, ['model-name', 'n', 'quota']);
  assert.deepEqual(r6.itemStyles, { 'model-name': 'nf' });
});

test('8. formatOrderExpressions outputs nf:, e:, and plain text forms cleanly', () => {
  const expr = formatOrderExpressions(
    ['model-name', 'quota', 'n', 'git-branch'],
    { 'model-name': 'nf', quota: 'emoji' },
    'text'
  );
  assert.equal(expr.idExpression, 'nf:model-name, e:quota, n, git-branch');
  assert.equal(expr.numericExpression, 'nf1, e6, n, 26');

  const globalNfExpr = formatOrderExpressions(['model-name', 'quota'], {}, 'nf');
  assert.equal(globalNfExpr.idExpression, 'nf:model-name, nf:quota');
  assert.equal(globalNfExpr.numericExpression, 'nf1, nf6');
});

test('9. normalizeR27FooterStyles and validateCliLayoutInput preserve tri-state styles', () => {
  assert.deepEqual(
    normalizeR27FooterStyles(['model-name', 'n', 'quota'], {}, 'nf'),
    { labelStyle: 'nf' }
  );
  assert.deepEqual(
    normalizeR27FooterStyles(['model-name', 'quota'], { 'model-name': 'text' }, 'nf'),
    { labelStyle: 'text', itemStyles: { quota: 'nf' } }
  );
  assert.deepEqual(
    normalizeR27FooterStyles(['model-name', 'quota'], { 'model-name': 'emoji' }, 'nf'),
    { labelStyle: 'text', itemStyles: { 'model-name': 'emoji', quota: 'nf' } }
  );
  assert.deepEqual(
    normalizeR27FooterStyles(['model-name', 'quota', 'git-branch'], { quota: 'nf', 'git-branch': 'emoji' }, 'text'),
    { labelStyle: 'text', itemStyles: { quota: 'nf', 'git-branch': 'emoji' } }
  );

  const validated = validateCliLayoutInput({
    lang: 'zh-tw',
    items: ['model-name', 'quota', 'git-branch'],
    labelStyle: 'nerd-font',
    itemStyles: { quota: 'nf', 'git-branch': 'emoji', 'model-name': 'text' }
  });
  assert.equal(validated.labelStyle, 'nf');
  assert.deepEqual(validated.itemStyles, { quota: 'nf', 'git-branch': 'emoji', 'model-name': 'text' });
});

test('10. CLI E2E: configure-statusline.mjs & statusline-quota.mjs support nf style and mixed itemStyles', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nf-cli-e2e-'));
  try {
    const selected = JSON.stringify([
      '🤖 目前使用的人工智慧模型名稱（model-name）',
      '🔋 帳號五小時可用額度百分比（quota）',
      '🔋 五小時可用額度長條圖（quota-bar）',
      '🔀 目前工作區專案的 Git 分支（git-branch）'
    ]);

    const resStyle = await runScript(
      CONFIGURE_SCRIPT_PATH,
      [
        '--lang', 'zh-tw',
        '--style', 'Nerd Font 圖示（需終端支援 Nerd Font）（nf）',
        '--selected', selected,
        '--order', '1,2,3,4',
        '--workspace', sandbox
      ],
      { HOME: sandbox, USERPROFILE: sandbox }
    );
    assert.equal(resStyle.code, 0, resStyle.stderr);
    const cliSettingsPath = path.join(sandbox, '.gemini', 'antigravity-cli', 'settings.json');
    const cfg1 = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(cfg1.ui.footer.labelStyle, 'nf');
    assert.equal('itemStyles' in cfg1.ui.footer, false);

    fs.mkdirSync(path.join(sandbox, '.gemini', 'tmp'), { recursive: true });
    fs.writeFileSync(
      path.join(sandbox, '.gemini', 'tmp', 'real_quota_cache.json'),
      JSON.stringify({
        updatedAt: Date.now(),
        models: {
          'gemini 3.1 pro': {
            remaining_percentage: 90,
            reset_time: new Date(Date.now() + 3600 * 1000).toISOString()
          }
        }
      }),
      'utf8'
    );
    const e2eConfiguredNf = await runStatusline(
      {
        model: { display_name: 'Gemini 3.1 Pro' },
        vcs: { type: 'git', branch: 'feat/cfg-nf', dirty: false },
        terminal_width: 140
      },
      sandbox
    );
    assert.equal(e2eConfiguredNf.code, 0);
    const plainConfiguredNf = stripAnsi(e2eConfiguredNf.stdout).trim();
    assert.ok(plainConfiguredNf.includes(`${NERD_FONT_MAP['model-name']}  Gemini 3.1 Pro`), plainConfiguredNf);
    assert.ok(plainConfiguredNf.includes(`${NERD_FONT_MAP.quota}  90% [█████████░]`), plainConfiguredNf);
    assert.ok(plainConfiguredNf.includes(`${NERD_FONT_MAP['git-branch']}  feat/cfg-nf`), plainConfiguredNf);

    const resStyleWithOverride = await runScript(
      CONFIGURE_SCRIPT_PATH,
      [
        '--lang', 'zh-tw',
        '--style', 'nf',
        '--selected', selected,
        '--order', '1,2',
        '--item-styles', JSON.stringify({ 'model-name': 'text' }),
        '--workspace', sandbox
      ],
      { HOME: sandbox, USERPROFILE: sandbox }
    );
    assert.equal(resStyleWithOverride.code, 0, resStyleWithOverride.stderr);
    const cfgOverride = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(cfgOverride.ui.footer.labelStyle, 'text');
    assert.deepEqual(cfgOverride.ui.footer.itemStyles, { quota: 'nf' });

    const resMixed = await runScript(
      CONFIGURE_SCRIPT_PATH,
      [
        '--lang', 'zh-tw',
        '--selected', selected,
        '--order', 'nf1, e2, 3, n, nf:git-branch',
        '--workspace', sandbox
      ],
      { HOME: sandbox, USERPROFILE: sandbox }
    );
    assert.equal(resMixed.code, 0, resMixed.stderr);
    const cfg2 = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(cfg2.ui.footer.labelStyle, 'text');
    assert.deepEqual(cfg2.ui.footer.items, ['model-name', 'quota', 'quota-bar', 'n', 'git-branch']);
    assert.deepEqual(cfg2.ui.footer.itemStyles, {
      'model-name': 'nf',
      quota: 'emoji',
      'git-branch': 'nf'
    });

    const homeNf = makeTempHome(
      {
        updatedAt: Date.now(),
        models: {
          'gemini 3.1 pro': {
            remaining_percentage: 90,
            reset_time: new Date(Date.now() + 3600 * 1000).toISOString()
          }
        }
      },
      {
        ui: {
          language: 'zh-tw',
          footer: {
            labelStyle: 'nf',
            items: ['model-name', 'quota', 'quota-bar', 'git-branch']
          }
        }
      }
    );
    try {
      const e2eNf = await runStatusline(
        {
          model: { display_name: 'Gemini 3.1 Pro' },
          vcs: { type: 'git', branch: 'feat/nf', dirty: false },
          terminal_width: 140
        },
        homeNf
      );
      assert.equal(e2eNf.code, 0);
      const plainNf = stripAnsi(e2eNf.stdout).trim();
      assert.ok(plainNf.includes(`${NERD_FONT_MAP['model-name']}  Gemini 3.1 Pro`));
      assert.ok(plainNf.includes(`${NERD_FONT_MAP.quota}  90% [█████████░]`));
      assert.ok(plainNf.includes(`${NERD_FONT_MAP['git-branch']}  feat/nf`));
    } finally {
      rmRfSync(homeNf);
    }

    const homeTri = makeTempHome(
      {
        updatedAt: Date.now(),
        models: {
          'gemini 3.1 pro': {
            remaining_percentage: 90,
            reset_time: new Date(Date.now() + 3600 * 1000).toISOString()
          }
        }
      },
      {
        ui: {
          language: 'zh-tw',
          footer: {
            labelStyle: 'text',
            items: ['model-name', 'quota', 'quota-bar', 'git-branch'],
            itemStyles: {
              'model-name': 'nf',
              quota: 'emoji',
              'git-branch': 'nf'
            }
          }
        }
      }
    );
    try {
      const e2eTri = await runStatusline(
        {
          model: { display_name: 'Gemini 3.1 Pro' },
          vcs: { type: 'git', branch: 'feat/tri', dirty: false },
          terminal_width: 140
        },
        homeTri
      );
      assert.equal(e2eTri.code, 0);
      const plainTri = stripAnsi(e2eTri.stdout).trim();
      assert.ok(plainTri.includes(`${NERD_FONT_MAP['model-name']}  Gemini 3.1 Pro`));
      assert.ok(plainTri.includes('🔋 90% │ 五小時可用: [█████████░]'));
      assert.ok(plainTri.includes(`${NERD_FONT_MAP['git-branch']}  feat/tri`));
    } finally {
      rmRfSync(homeTri);
    }
  } finally {
    rmRfSync(sandbox);
  }
});

test('11. Antigravity 2.0 StatuslineService renders nf items, exposes nerdFontMap, parses nf order, and syncs R27 to CLI', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nf-20-svc-'));
  try {
    const cliSettingsPath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.writeFileSync(
      cliSettingsPath,
      JSON.stringify({
        ui: { language: 'zh-tw', footer: { items: ['model-name', 'quota', 'quota-bar'], labelStyle: 'nf' } }
      }),
      'utf8'
    );

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: PROJECT_ROOT,
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ version: '1.5.15', tag: 'v1.5.15', installed: true, source: 'mock' }),
      resolveAppVersionFn: async () => ({ version: '2.34.0', tag: 'v2.34.0', installed: true, source: 'mock' }),
      collectLsTelemetryFn: async () => ({
        cache: {
          shortTerm: { gemini: { remaining_percentage: 85, reset_time: new Date(Date.now() + 4 * 3600 * 1000).toISOString() } },
          weekly: { gemini: { remaining_percentage: 95, reset_time: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString() } }
        },
        runtimeTelemetry: {
          modelDisplayName: 'Gemini 4 Neon',
          maxContextTokens: 512000,
          estimatedTokensUsed: 50000,
          tokenBreakdown: []
        },
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
      })
    });

    const { snapshot } = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw' });
    assert.equal(snapshot.layout.labelStyle, 'nf');
    assert.equal(Object.keys(snapshot.registry.nerdFontMap).length, 47);
    assert.equal(Object.keys(snapshot.renderedItems.nf).length, 47);
    assert.equal(snapshot.renderedItems.nf['model-name'].plainText, `${NERD_FONT_MAP['model-name']}  Gemini 4 Neon`);
    assert.equal(snapshot.renderedItems.nf['cli-version'].plainText, `${NERD_FONT_MAP['cli-version']}  v1.5.15`);
    assert.equal(snapshot.renderedItems.nf['app-version'].plainText, `${NERD_FONT_MAP['app-version']}  v2.34.0`);
    assert.ok(snapshot.renderedItems.nf['quota+bar'].plainText.startsWith(`${NERD_FONT_MAP.quota}  85% `));

    const parsedRes = await svc.saveConfig({
      action: 'parse-order-expression',
      orderExpression: 'nf:model-name, e:quota, n, 16'
    });
    assert.deepEqual(parsedRes.parsed.items, ['model-name', 'quota', 'n', 'context-used']);
    assert.deepEqual(parsedRes.parsed.itemStyles, { 'model-name': 'nf', quota: 'emoji' });
    assert.equal(parsedRes.orderExpressions.idExpression, 'nf:model-name, e:quota, n, context-used');

    await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'quota'], labelStyle: 'nf', itemStyles: {} }
    });
    const savedAllNf = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(savedAllNf.ui.footer.labelStyle, 'nf');
    assert.equal('itemStyles' in savedAllNf.ui.footer, false);

    await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'quota'], labelStyle: 'nf', itemStyles: { 'model-name': 'text' } }
    });
    const savedMixed = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(savedMixed.ui.footer.labelStyle, 'text');
    assert.deepEqual(savedMixed.ui.footer.itemStyles, { quota: 'nf' });
  } finally {
    rmRfSync(tmpHome);
  }
});
