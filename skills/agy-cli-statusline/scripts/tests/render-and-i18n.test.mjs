import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import assert from 'assert';
import { test } from 'node:test';
import {
  buildI18nDict,
  preprocessAdjacentItems,
  renderStatusLine,
  stripAnsi,
  getDisplayWidth,
  normalizeLabelStyle,
  EMOJI_MAP,
  NERD_FONT_MAP,
  getGitBranch,
  getGitDirty,
  resolveTerminalWidth,
  PLUGIN_REPO_URL
} from '../statusline-quota.mjs';
import { buildRightColumnCells } from '../lib/renderers/standard.mjs';
import { resolveRightEdgeWidth } from '../lib/core/settings.mjs';
import {
  GREEN,
  RED,
  YELLOW,
  getSandboxColor,
  sanitizeConversationTitle,
  truncateToDisplayWidth
} from '../lib/renderers/ansi.mjs';
import {
  runStatusline,
  makeTempHome,
  BLUE_BOLD,
  GREEN_BOLD,
  RESET
} from './helpers.mjs';

// R26 / R27 與 sandbox-status 共用之 i18n 夾具
const dummyMetrics = {
  fallbackModel: 'Gemini 3.5 Flash',
  quotaColor: '\x1b[38;2;87;202;255m',
  quotaVal: '88%',
  contextColor: '\x1b[38;2;92;219;109m',
  usedPct: '15.2%',
  memUsage: '50MB',
  tokenCount: '12.5k / 1.0M',
  countdownVal: '3h 10m',
  weeklyQuotaColor: '\x1b[38;2;87;202;255m',
  weeklyQuotaVal: '90%',
  weeklyCountdownVal: '4d 11h',
  mode: 'Default',
  quotaResetTimeVal: '15:50',
  weeklyResetTimeVal: '2026/10/20 10:50',
  quotaBarVal: '[████████░░]',
  weeklyQuotaBarVal: '[█████████░]',
  contextBarVal: '[█░░░░░░░░░]',
  tokenBarVal: '[██░░░░░░░░]',
  cacheHitRatePct: 90,
  cacheHitRateColor: '\x1b[38;2;87;202;255m',
  cacheHitRateVal: '90.0%',
  cacheHitRateBarVal: '[█████████░]',
  gitBranch: 'main',
  projectName: 'project',
  projectFullPath: '/path/project',
  planTier: 'Pro',
  accountEmail: 'user@example.com',
  agentState: 'idle',
  toolConfirmPending: false,
  pendingInputCount: 0,
  backgroundTasksCount: 0,
  subagentsCount: 0,
  artifactsCount: 0,
  vcsDirtyFlag: false,
  vcsDirtyGlyph: '✓',
  vcsDirtyLabel: 'clean',
  vcsType: 'git',
  sandboxEnabled: false,
  sandboxStatusVal: 'off',
  cliVersion: 'v1.7.0',
  pluginVersion: 'v1.11.4',
  conversationIdShort: '12345678',
  agentProfileName: 'Default'
};

test('narrow terminal uses the same live and cached widths without canvas inversion', () => {
  const widths = (w, cache = {}) => [
    resolveTerminalWidth({ terminal_width: w }, cache),
    resolveRightEdgeWidth({ terminal_width: w }, cache)
  ];
  assert.deepStrictEqual(widths(55), [50, 51]);
  assert.deepStrictEqual(widths(80, { terminalWidth: 55 }), [50, 51]);
  assert.deepStrictEqual(widths(0, { terminalWidth: 55 }), [50, 51]);
  assert.deepStrictEqual(widths(80, { terminalWidth: '150' }), [65, 74]);
  for (let w = 12; w <= 240; w++) {
    const [left, canvas] = widths(w);
    assert.ok(left <= canvas, `Left width ${left} must not exceed canvas ${canvas} for terminal width ${w}`);
  }
});

test('a leading full-width block does not shift the left wrap index', () => {
  const leftA = 'a'.repeat(39);
  const leftB = 'b'.repeat(39);
  const dict = { update: 'Update notice\ninstall command', a: leftA, b: leftB, r1: 'rightOne', r2: 'rightTwo' };
  const lines = renderStatusLine(['update', 'a', 'b'], dict, 86, undefined, undefined, 'text', [], ['r1', 'r2'], 90)
    .map(stripAnsi);
  assert.strictEqual(lines.length, 4);
  assert.deepStrictEqual(lines.slice(0, 2), ['Update notice', 'install command']);
  assert.match(lines[2], /^a+ +│ rightOne$/);
  assert.match(lines[3], /^b+ +│ rightTwo$/);
});

test('a left-side n,n spacer does not consume the next right cell', () => {
  const dict = { a: 'A', b: 'B', r1: 'rightOne', r2: 'rightTwo' };
  const lines = renderStatusLine(['a', 'n', 'n', 'b'], dict, 80, undefined, undefined, 'text', [], ['r1', 'r2'], 90)
    .map(stripAnsi);
  assert.strictEqual(lines.length, 3);
  assert.match(lines[0], /^A +│ rightOne$/);
  assert.strictEqual(lines[1].trim(), '');
  assert.match(lines[2], /^B +│ rightTwo$/);
});

test('right-side multiline indicators render verbatim at the bottom after ordinary cells', () => {
  const command = 'agy plugin install fixture';
  const dict = { a: 'A', r1: 'rightOne', 'plugin-update': `Update notice\n${command}`, help: 'Help\nDetailed help' };
  for (const width of [90, 30]) {
    const lines = renderStatusLine(['a'], dict, width, undefined, undefined, 'text', [], ['plugin-update', 'r1', 'help'], width)
      .map(stripAnsi);
    assert.strictEqual(lines.slice(0, -4).filter(line => line.includes('rightOne')).length, 1);
    assert.deepStrictEqual(lines.slice(-4), ['Update notice', command, 'Help', 'Detailed help']);
  }
  const rightOnly = renderStatusLine([], dict, 90, undefined, undefined, 'text', [], ['plugin-update'], 90).map(stripAnsi);
  assert.deepStrictEqual(rightOnly, ['Update notice', command]);
});

test('a left row too wide to pair leaves the next right cell available when wrapping', () => {
  const dict = { large: 'X'.repeat(85), a: 'a'.repeat(39), b: 'b'.repeat(39), r1: 'rightOne' };
  const lines = renderStatusLine(['large', 'n', 'a', 'b'], dict, 86, undefined, undefined, 'text', [], ['r1'], 90)
    .map(stripAnsi);
  assert.strictEqual(lines.length, 3);
  assert.strictEqual(lines[0], dict.large);
  assert.match(lines[1], /^a+ +│ rightOne$/);
  assert.strictEqual(lines[2], dict.b);
});

test('CLI pure-right startup uses the 55-column width persisted by its live predecessor', async () => {
  const home = makeTempHome({}, {
    ui: { language: 'us', footer: { labelStyle: 'emoji', items: [], rightItems: ['pending-input'] } }
  });
  try {
    const live = await runStatusline({ terminal_width: 55, pending_input_count: 2 }, home);
    const startup = await runStatusline({ terminal_width: 80, pending_input_count: 2 }, home);
    assert.strictEqual(live.code, 0, live.stderr);
    assert.strictEqual(startup.code, 0, startup.stderr);
    const line = stripAnsi(live.stdout).trimEnd();
    assert.ok(line.endsWith('│ 📥 2'), line);
    assert.strictEqual(getDisplayWidth(line), 51);
    assert.strictEqual(stripAnsi(startup.stdout).trimEnd(), line);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('pure-right layout on narrow terminal keeps vertical alignment whenever right column fits canvas', () => {
  const dict = {
    'pending-input': '待處理輸入: 2',
    'background-tasks': '背景任務: 1',
    'quota+bar': '剩餘額度: 100% [██████████]'
  };
  const leftW = resolveTerminalWidth({ terminal_width: 60 }, {});
  const canvasW = resolveRightEdgeWidth({ terminal_width: 60 }, {});
  const lines = renderStatusLine(
    [],
    dict,
    leftW,
    'Gemini',
    undefined,
    'text',
    [],
    ['pending-input', 'background-tasks', 'quota', 'quota-bar'],
    canvasW
  ).map(stripAnsi);
  assert.strictEqual(lines.length, 3);
  const dividerCols = lines.map(l => getDisplayWidth(l.slice(0, l.lastIndexOf('│'))));
  assert.strictEqual(new Set(dividerCols).size, 1, `All pure-right rows must align │, got ${JSON.stringify(dividerCols)}`);
  assert.strictEqual(getDisplayWidth(lines[2]), canvasW);
  assert.ok(lines[0].endsWith('│ 待處理輸入: 2'));
  assert.ok(lines[1].endsWith('│ 背景任務: 1'));
  assert.ok(lines[2].endsWith('│ 剩餘額度: 100% [██████████]'));

  // Ultra-narrow canvas smaller than rightBlockWidth still degrades safely without negative padding
  const ultraNarrow = renderStatusLine(
    [],
    dict,
    20,
    'Gemini',
    undefined,
    'text',
    [],
    ['pending-input', 'quota', 'quota-bar'],
    20
  ).map(stripAnsi);
  assert.ok(ultraNarrow.some(l => l.includes('待處理輸入: 2')));
  assert.ok(ultraNarrow.some(l => l.includes('剩餘額度: 100% [██████████]')));
});

test('R8, R16-R30 render, i18n, right column, Nerd Font mix, and cache-hit-total gating suite', async () => {
  console.log("=== Running render-and-i18n.test.mjs (R8, R16-R30) ===");
    // ----------------------------------------------------
    // Test Case R8: Simplified Chinese (zh-cn) rendering (all 26 indicators)
    // Justification: Verifies that zh-cn renders correct metric labels, status values, and fallback strings across all 26 indicators.
    // ----------------------------------------------------
    console.log("\n[Test R8] Verifying Simplified Chinese (zh-cn) rendering for all 26 indicators...");
    const mockCacheR8 = {
      shortTerm: {
        gemini: {
          remaining_percentage: 88,
          refreshes_in: '3h'
        }
      },
      weekly: {
        gemini: {
          remaining_percentage: 75,
          refreshes_in: '5d 2h'
        }
      },
      planTier: 'Google AI Pro',
      email: 'test@example.com',
      updatedAt: Date.now()
    };
    const all26Items = [
      "model-name", "quota", "context-used", "memory-usage", "token-count",
      "quota-reset-countdown", "quota-weekly", "quota-weekly-countdown", "git-branch",
      "project-path", "project-full-path", "plan-tier", "account-email", "agent-state",
      "tool-confirmation", "pending-input", "background-tasks", "subagents", "artifacts",
      "vcs-dirty", "vcs-type", "sandbox-status", "cli-version", "conversation-id",
      "agent-profile", "mode"
    ];
    const settingsR8 = {
      ui: {
        language: "zh-cn",
        footer: {
          items: all26Items
        }
      }
    };
    const metaR8 = {
      model: { display_name: "Gemini 3.5 Flash" },
      terminal_width: 1000,
      version: "1.7.0",
      conversation_id: "test-conv-12345678",
      vcs: { dirty: false, branch: "main", type: "git" },
      context_window: { total_input_tokens: 1500, context_window_size: 1000000, used_percentage: 0.15 },
      agent_state: "idle",
      mode: "default"
    };

    const homeR8 = makeTempHome(mockCacheR8, settingsR8);
    try {
      const resR8 = await runStatusline(metaR8, homeR8);
      console.log("R8 Output:", JSON.stringify(resR8.stdout));

      const expectedR8Labels = [
        "模型:", "五小时可用:", "上下文用量:", "内存:", "令牌数:",
        "五小时倒数:", "七日内可用:", "七日内倒数:", "分支:",
        "项目:", "完整路径:", "订阅计划:", "账号:", "代理状态:",
        "工具待确认:", "待处理输入:", "后台任务:", "子代理:", "产出文件:",
        "版控状态:", "版控类型:", "沙箱状态:", "Agy CLI 版本:", "对话编号:",
        "代理角色:", "模式:"
      ];
      const missingLabels = expectedR8Labels.filter(item => !resR8.stdout.includes(item));
      if (resR8.code === 0 && missingLabels.length === 0) {
        console.log("✅ R8 passed! (All 26 Simplified Chinese zh-cn indicators rendered correctly)");
      } else {
        console.error(`❌ R8 failed! Missing labels: ${JSON.stringify(missingLabels)}. Output: ${JSON.stringify(resR8.stdout)}`);
        testsPassed = false;
      }
    } finally {
      try { rmSync(homeR8, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }


    // ----------------------------------------------------
    // Test Case R16: Fallback when ui.footer.items is empty array [] (dino bug reproduction)
    // ----------------------------------------------------
    console.log("\n[Test R16] Verifying fallback mode when ui.footer.items is empty array [] (dino config)...");
    const settingsR16 = {
      ui: {
        language: "zh-tw",
        footer: {
          theme: "dino",
          items: []
        }
      }
    };
    const metaR16 = {
      model: { display_name: "Gemini 3.8 Flash (High)" },
      terminal_width: 80
    };
    const homeR16 = makeTempHome({}, settingsR16);
    try {
      const resR16 = await runStatusline(metaR16, homeR16);
      console.log("R16 Output:", JSON.stringify(resR16.stdout));
      const plainR16 = stripAnsi(resR16.stdout).trim();

      assert.strictEqual(resR16.code, 0);
      assert.ok(plainR16.length > 0, "Output must NOT be empty string");
      assert.ok(plainR16.startsWith("? for shortcuts"), "Output must start with '? for shortcuts'");
      assert.ok(plainR16.includes("Gemini 3.8 Flash (High)"), "Output must contain fallback model name");
      console.log("✅ R16 passed! (Empty items array successfully triggered fallback mode instead of empty output)");
    } finally {
      try { rmSync(homeR16, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R17: Fallback when ui.footer.items is null or missing
    // ----------------------------------------------------
    console.log("\n[Test R17] Verifying fallback mode when ui.footer.items is null/missing...");
    const settingsR17 = {
      ui: {
        language: "zh-tw",
        footer: {}
      }
    };
    const metaR17 = {
      model: { display_name: "Gemini 3.5 Pro" },
      terminal_width: 80
    };
    const homeR17 = makeTempHome({}, settingsR17);
    try {
      const resR17 = await runStatusline(metaR17, homeR17);
      console.log("R17 Output:", JSON.stringify(resR17.stdout));
      const plainR17 = stripAnsi(resR17.stdout).trim();

      assert.strictEqual(resR17.code, 0);
      assert.ok(plainR17.length > 0, "Output must NOT be empty string");
      assert.ok(plainR17.startsWith("? for shortcuts"), "Output must start with '? for shortcuts'");
      assert.ok(plainR17.includes("Gemini 3.5 Pro"), "Output must contain fallback model name");
      console.log("✅ R17 passed! (Missing items successfully triggered fallback mode)");
    } finally {
      try { rmSync(homeR17, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R18: renderStatusLine defense against empty array / invalid items
    // ----------------------------------------------------
    console.log("\n[Test R18] Verifying renderStatusLine never returns empty array or blank line...");
    const emptyLines1 = renderStatusLine([], {}, 80, 'Test-Model');
    assert.strictEqual(emptyLines1.length, 1, "renderStatusLine([]) must return 1 fallback line");
    assert.ok(stripAnsi(emptyLines1[0]).includes('? for shortcuts'), "renderStatusLine([]) must contain '? for shortcuts'");
    assert.ok(stripAnsi(emptyLines1[0]).includes('Test-Model'), "renderStatusLine([]) must contain fallback model name");

    const emptyLines2 = renderStatusLine(['nonexistent-metric'], {}, 80, 'Fallback-Model-2');
    assert.strictEqual(emptyLines2.length, 1, "renderStatusLine with unknown items must return 1 fallback line");
    assert.ok(stripAnsi(emptyLines2[0]).includes('Fallback-Model-2'), "renderStatusLine must contain fallback model name");
    // ----------------------------------------------------
    // Test Case R19: renderStatusLine defense against newline-only or null items
    // ----------------------------------------------------
    console.log("\n[Test R19] Verifying renderStatusLine defense against newline-only, null, or undefined items...");
    const emptyLines3 = renderStatusLine(['n', 'newline'], {}, 80, 'Fallback-Model-3');
    assert.strictEqual(emptyLines3.length, 1, "renderStatusLine with only newlines must return 1 fallback line");
    assert.ok(stripAnsi(emptyLines3[0]).includes('? for shortcuts'), "renderStatusLine with only newlines must contain '? for shortcuts'");
    assert.ok(stripAnsi(emptyLines3[0]).includes('Fallback-Model-3'), "renderStatusLine must contain fallback model name");

    const emptyLines4 = renderStatusLine([null, undefined, ''], {}, 80, 'Fallback-Model-4');
    assert.strictEqual(emptyLines4.length, 1, "renderStatusLine with null/undefined items must return 1 fallback line");
    assert.ok(stripAnsi(emptyLines4[0]).includes('Fallback-Model-4'), "renderStatusLine must contain fallback model name");

    // Also test rawModel label stripping when fallbackModel is omitted
    const emptyLines5 = renderStatusLine([], { 'model-name': '\u001b[37m模型:\u001b[0m \u001b[1mGemini 3.5 Pro\u001b[0m' }, 80);
    assert.strictEqual(emptyLines5.length, 1);
    assert.ok(stripAnsi(emptyLines5[0]).includes('Gemini 3.5 Pro'), "renderStatusLine must extract raw model name without label");
    assert.ok(!stripAnsi(emptyLines5[0]).includes('模型:'), "renderStatusLine must NOT include '模型:' label in shortcuts line");
    console.log("✅ R19 passed! (renderStatusLine safely handles newline-only, null, and extracts raw model cleanly)");

    // ----------------------------------------------------
    // Test Case R20: E2E fallback when items is a string or non-array (e.g. items: 'dino')
    // ----------------------------------------------------
    console.log("\n[Test R20] Verifying E2E fallback mode when items is non-array string/object...");
    const settingsR20 = {
      ui: {
        language: "zh-tw",
        footer: {
          theme: "custom-theme",
          items: "dino"
        }
      }
    };
    const metaR20 = {
      model: { display_name: "Gemini 3.8 Pro" },
      terminal_width: 80
    };
    const homeR20 = makeTempHome({}, settingsR20);
    try {
      const resR20 = await runStatusline(metaR20, homeR20);
      console.log("R20 Output:", JSON.stringify(resR20.stdout));
      const plainR20 = stripAnsi(resR20.stdout).trim();

      assert.strictEqual(resR20.code, 0);
      assert.ok(plainR20.length > 0, "Output must NOT be empty string");
      assert.ok(plainR20.startsWith("? for shortcuts"), "Output must start with '? for shortcuts'");
      assert.ok(plainR20.includes("Gemini 3.8 Pro"), "Output must contain fallback model name");
      console.log("✅ R20 passed! (Non-array items string successfully triggered fallback mode)");
    } finally {
      try { rmSync(homeR20, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R21: Unit test for Emoji labelStyle, EMOJI_MAP (all 32 + 4 merged keys), and getDisplayWidth
    // ----------------------------------------------------
    console.log("\n[Test R21] Verifying normalizeLabelStyle, getDisplayWidth with emojis, and buildI18nDict('emoji')...");
    assert.strictEqual(normalizeLabelStyle('text'), 'text');
    assert.strictEqual(normalizeLabelStyle('emoji'), 'emoji');
    assert.strictEqual(normalizeLabelStyle('nf'), 'nf');
    assert.strictEqual(normalizeLabelStyle('Nerd Font 圖示（需終端支援 Nerd Font）（nf）'), 'nf');
    assert.strictEqual(normalizeLabelStyle('Emoji 圖示（例如：🤖 Gemini 3.1 Pro）（emoji）'), 'emoji');
    assert.strictEqual(normalizeLabelStyle('文字標籤（例如：模型: Gemini 3.1 Pro）（text）'), 'text');
    assert.strictEqual(normalizeLabelStyle(undefined), 'text');

    // Display width checks for surrogate-pair emojis, Nerd Font PUA glyphs, and variation selectors
    assert.strictEqual(getDisplayWidth('🤖'), 2, '🤖 should have display width 2');
    assert.strictEqual(getDisplayWidth(NERD_FONT_MAP['model-name']), 1, 'Nerd Font BMP PUA glyph should have display width 1');
    assert.strictEqual(getDisplayWidth('🔋 100%'), 7, '🔋 (2) + space (1) + 100% (4) = 7');
    assert.strictEqual(getDisplayWidth('⏳ 4h 30m'), 9, '⏳ (2) + space (1) + 4h 30m (6) = 9');

    const mockMetricsR21 = {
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
      pluginVersion: 'v1.11.4',
      pluginUpdateAvailable: true,
      pluginUpdateCurrentTag: 'v1.11.0',
      pluginUpdateLatestTag: 'v1.12.0',
      conversationIdShort: 'c4a861dd',
      conversationTitle: 'statusline-setup',
      agentProfileName: 'Default',
      mode: 'Interactive',
      isOrchestrator: true,
      activeModelName: 'Gemini 4 Carbon (High)',
      activeModelRole: 'planner'
    };

    for (const lang of ['zh-tw', 'zh-cn', 'us', 'jp']) {
      const emojiDict = buildI18nDict(lang, mockMetricsR21, 'emoji');
      const allKeys = Object.keys(EMOJI_MAP);
      assert.strictEqual(allKeys.length, 47, 'EMOJI_MAP must contain 41 metrics + 6 merged bar keys (47 total)');

      for (const key of allKeys) {
        const rendered = stripAnsi(emojiDict[key]);
        const expectedEmoji = EMOJI_MAP[key];
        assert.ok(
          rendered.startsWith(`${expectedEmoji} `),
          `[${lang}] Metric "${key}" in emoji mode must start with "${expectedEmoji} ", got: "${rendered}"`
        );
        const afterPrefix = rendered.slice(`${expectedEmoji} `.length);
        assert.ok(
          !afterPrefix.startsWith(':'),
          `[${lang}] Metric "${key}" in emoji mode must NOT have a colon after emoji, got: "${rendered}"`
        );
        if (key === 'plugin-update') {
          const lines = rendered.split('\n');
          assert.strictEqual(lines.length, 2, `[${lang}] plugin-update in emoji mode must have 2 lines`);
          assert.strictEqual(lines[1], `agy plugin install ${PLUGIN_REPO_URL}`, `[${lang}] plugin-update line 2 must be install command without !`);
        }
      }

      const noUpdateTextDict = buildI18nDict(lang, { ...mockMetricsR21, pluginUpdateAvailable: false, pluginUpdateLatestTag: '' }, 'text');
      const noUpdateEmojiDict = buildI18nDict(lang, { ...mockMetricsR21, pluginUpdateAvailable: false, pluginUpdateLatestTag: '' }, 'emoji');
      assert.strictEqual(noUpdateTextDict['plugin-update'], '', `[${lang}] plugin-update text must be empty when no update`);
      assert.strictEqual(noUpdateEmojiDict['plugin-update'], '', `[${lang}] plugin-update emoji must be empty when no update`);
    }

    // 驗證 renderStatusLine 對多行區塊與頭尾空白行修剪行為
    const blockDict = buildI18nDict('zh-tw', mockMetricsR21, 'text');
    const noUpdateDict = buildI18nDict('zh-tw', { ...mockMetricsR21, pluginUpdateAvailable: false, pluginUpdateLatestTag: '' }, 'text');
    const trimmedTail = renderStatusLine(['model-name', 'n', 'n', 'plugin-update'], noUpdateDict, 120);
    assert.strictEqual(trimmedTail.length, 1, 'No-update plugin-update with trailing n,n must trim trailing blank lines');
    assert.strictEqual(stripAnsi(trimmedTail[0]), '模型: Gemini 3.1 Pro');

    const trimmedHead = renderStatusLine(['plugin-update', 'n', 'n', 'model-name'], noUpdateDict, 120);
    assert.strictEqual(trimmedHead.length, 1, 'No-update plugin-update with leading n,n must trim leading blank lines');
    assert.strictEqual(stripAnsi(trimmedHead[0]), '模型: Gemini 3.1 Pro');

    const midUpdateLines = renderStatusLine(['model-name', 'plugin-update', 'mode'], blockDict, 40);
    assert.strictEqual(midUpdateLines.length, 4, 'Middle plugin-update must render 2 dedicated lines between model-name and mode without width wrapping');
    assert.strictEqual(stripAnsi(midUpdateLines[0]), '模型: Gemini 3.1 Pro');
    assert.ok(stripAnsi(midUpdateLines[1]).includes('狀態列有新版本可用'));
    assert.strictEqual(stripAnsi(midUpdateLines[2]), `agy plugin install ${PLUGIN_REPO_URL}`);
    assert.strictEqual(stripAnsi(midUpdateLines[3]), '模式: Interactive');

    const onlyNoUpdateFallback = renderStatusLine(['plugin-update'], noUpdateDict, 80, 'Fallback-Only-Update');
    assert.strictEqual(onlyNoUpdateFallback.length, 1);
    assert.ok(stripAnsi(onlyNoUpdateFallback[0]).includes('? for shortcuts'));
    assert.ok(stripAnsi(onlyNoUpdateFallback[0]).includes('Fallback-Only-Update'));

    // Verify localized status values are preserved in emoji mode
    const zhTwEmojiDict = buildI18nDict('zh-tw', mockMetricsR21, 'emoji');
    assert.strictEqual(stripAnsi(zhTwEmojiDict['agent-state']), '⚡ 執行中');
    assert.strictEqual(stripAnsi(zhTwEmojiDict['tool-confirmation']), '🔔 待確認');
    assert.strictEqual(stripAnsi(zhTwEmojiDict['vcs-dirty']), '🔍 無變更');
    assert.strictEqual(stripAnsi(zhTwEmojiDict['sandbox-status']), '🛡️ 啟用');
    assert.strictEqual(stripAnsi(zhTwEmojiDict['agent-profile']), '🪪 Default');
    assert.strictEqual(stripAnsi(zhTwEmojiDict['quota+bar']), '🔋 100% [██████████]');

    // Verify renderStatusLine fallback rawModel extraction works with emoji dict
    const fallbackEmojiLines = renderStatusLine([], zhTwEmojiDict, 80);
    assert.strictEqual(fallbackEmojiLines.length, 1);
    assert.ok(stripAnsi(fallbackEmojiLines[0]).includes('Gemini 3.1 Pro'));
    assert.ok(!stripAnsi(fallbackEmojiLines[0]).includes('🤖'), 'Fallback shortcuts line should strip 🤖 prefix from model-name');
    console.log("✅ R21 passed! (All 47 emoji mappings across 41 metrics + 6 merged bars and localized status values verified)");

    // ----------------------------------------------------
    // Test Case R22: E2E test with ui.footer.labelStyle = "emoji"
    // ----------------------------------------------------
    console.log("\n[Test R22] Verifying E2E execution with ui.footer.labelStyle = 'emoji'...");
    const settingsR22 = {
      ui: {
        language: "zh-tw",
        footer: {
          labelStyle: "emoji",
          items: [
            "model-name",
            "quota",
            "quota-bar",
            "git-branch",
            "vcs-dirty",
            "tool-confirmation"
          ]
        }
      }
    };
    const cacheR22 = {
      updatedAt: Date.now(),
      accountEmail: "dev@example.com",
      planTier: "Pro",
      models: {
        "gemini 3.1 pro": {
          remaining_percentage: 90,
          reset_time: new Date(Date.now() + 3600 * 1000).toISOString()
        }
      }
    };
    const metaR22 = {
      model: { display_name: "Gemini 3.1 Pro" },
      vcs: { type: "git", branch: "feat/emoji", dirty: false },
      has_tool_confirmation: false,
      terminal_width: 120
    };
    const homeR22 = makeTempHome(cacheR22, settingsR22);
    try {
      const resR22 = await runStatusline(metaR22, homeR22);
      console.log("R22 Output:", JSON.stringify(resR22.stdout));
      const plainR22 = stripAnsi(resR22.stdout).trim();

      assert.strictEqual(resR22.code, 0);
      assert.ok(plainR22.includes("🤖 Gemini 3.1 Pro"), "Must render model with 🤖 and no colon");
      assert.ok(plainR22.includes("🔋 90% [█████████░]"), "Must render merged quota+bar with 🔋 and no colon");
      assert.ok(plainR22.includes("🔀 feat/emoji"), "Must render git-branch with 🔀 and no colon");
      assert.ok(plainR22.includes("🔍 無變更"), "Must render vcs-dirty with 🔍 and localized value");
      assert.ok(plainR22.includes("🔔 無"), "Must render tool-confirmation with 🔔 and localized value");
      assert.ok(!plainR22.includes("模型:"), "Must NOT contain text label '模型:'");
      assert.ok(!plainR22.includes("五小時可用:"), "Must NOT contain text label '五小時可用:'");
      console.log("✅ R22 passed! (E2E Emoji statusline rendered cleanly)");
    } finally {
      try { rmSync(homeR22, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // =========================================================================
    // Test R23: getDisplayWidth accuracy for block elements, box drawing & checkmarks
    // =========================================================================
    console.log("Running Test R23: getDisplayWidth accuracy for block elements & quota line wrapping...");
    assert.strictEqual(getDisplayWidth("█"), 1, "Block element █ must have display width 1");
    assert.strictEqual(getDisplayWidth("░"), 1, "Block element ░ must have display width 1");
    assert.strictEqual(getDisplayWidth("│"), 1, "Box drawing │ must have display width 1");
    assert.strictEqual(getDisplayWidth("✓"), 1, "Checkmark ✓ must have display width 1");
    assert.strictEqual(getDisplayWidth("✗"), 1, "Cross ✗ must have display width 1");
    assert.strictEqual(getDisplayWidth("[█████████░]"), 12, "10-char progress bar with brackets must have display width 12");
    assert.strictEqual(getDisplayWidth("脈絡用量"), 8, "4 CJK chars must have display width 8");
    assert.strictEqual(getDisplayWidth("🤖"), 2, "Emoji must have display width 2");

    // Verify the exact 4-item quota row from the user's bug report fits within 120 columns (termWidth for 135-col terminal)
    const quotaRowLine1 = "脈絡用量: 0.0% [░░░░░░░░░░] │ 權杖數: 0 / 1.0M [░░░░░░░░░░] │ 五小時倒數: 3h 52m │ 五小時重置: 2026/10/16 01:09";
    const quotaRowLine2 = "五小時可用: 88% [████████░░] │ 七日內可用: 94% [█████████░] │ 七日內倒數: 5d 17h │ 七日內重置: 2026/10/21 14:47";
    assert.ok(getDisplayWidth(quotaRowLine1) <= 120, `Quota line 1 width (${getDisplayWidth(quotaRowLine1)}) must fit in 120 cols`);
    assert.ok(getDisplayWidth(quotaRowLine2) <= 120, `Quota line 2 width (${getDisplayWidth(quotaRowLine2)}) must fit in 120 cols`);
    console.log("✅ R23 passed! (getDisplayWidth accurately counts 1-col symbols and prevents premature wrapping)");

    // =========================================================================
    // Test R24: getGitDirty & getGitBranch do NOT retry fallback binaries when git succeeds or exits non-ENOENT
    // =========================================================================
    console.log("Running Test R24: getGitDirty clean repo & getGitBranch non-repo single invocation...");
    let dirtyCalls = 0;
    const mockCleanGitExec = async (cmd) => {
      dirtyCalls++;
      return { stdout: "", ok: true, notFound: false };
    };
    const isDirtyClean = await getGitDirty({ vcs: { type: "git" } }, mockCleanGitExec);
    assert.strictEqual(isDirtyClean, false, "Clean repo should return false for dirty");
    assert.strictEqual(dirtyCalls, 1, "Clean repo must invoke git status only once (no fallback path retries)");

    let branchCalls = 0;
    const mockNonGitExec = async (cmd) => {
      branchCalls++;
      return { stdout: "", ok: false, notFound: false }; // git found, but non-zero exit (e.g. not a git repo)
    };
    const branchRes = await getGitBranch('zh-tw', '/tmp', mockNonGitExec);
    assert.strictEqual(branchRes, "無版本控制", "Non-git repo should return '無版本控制'");
    assert.strictEqual(branchCalls, 1, "Must only run git branch --show-current once with PATH git without probing fallback binaries");
    console.log("✅ R24 passed! (Subprocess fallback storm eliminated)");

    // =========================================================================
    // Test R25: resolveTerminalWidth & E2E startup terminal_width fallback from account cache
    // =========================================================================
    console.log("Running Test R25: resolveTerminalWidth & E2E startup width stability...");
    assert.strictEqual(resolveTerminalWidth({ terminal_width: 140 }, { terminalWidth: 160 }), 125, "Explicit width > 80 uses meta.terminal_width - 15");
    assert.strictEqual(resolveTerminalWidth({ terminal_width: 80 }, { terminalWidth: 150 }), 135, "Default 80 width at startup falls back to cached terminalWidth - 15");
    assert.strictEqual(resolveTerminalWidth({}, { terminalWidth: 150 }), 135, "Missing terminal_width falls back to cached terminalWidth - 15");
    assert.strictEqual(resolveTerminalWidth({ terminal_width: 80 }, {}), 65, "Uncached 80 width preserves 80 - 15 = 65");

    // E2E verify: First run with terminal_width=150 caches width; second run with terminal_width=80 (conversation start) keeps 2-line quota block
    const settingsR25 = {
      ui: {
        language: "zh-tw",
        footer: {
          items: [
            "context-used", "context-used-bar", "token-count", "token-count-bar", "quota-countdown", "quota-reset-time", "n",
            "quota", "quota-bar", "quota-weekly", "quota-weekly-bar", "quota-weekly-countdown", "quota-weekly-reset-time"
          ],
          barLength: 10,
          timeFormat: "smart"
        }
      }
    };
    const cacheR25 = {
      shortTerm: {
        gemini: {
          remaining_percentage: 88,
          reset_time: new Date(Date.now() + (232 * 60 - 30) * 1000).toISOString(),
          refreshes_in: "3h 52m"
        }
      },
      weekly: {
        gemini: {
          remaining_percentage: 94,
          reset_time: new Date(Date.now() + ((5 * 24 + 17) * 3600 - 30) * 1000).toISOString(),
          refreshes_in: "5d 17h"
        }
      },
      updatedAt: Date.now()
    };
    const homeR25 = makeTempHome(cacheR25, settingsR25);
    try {
      // Step 1: Normal session with 150-col terminal caches terminalWidth=150
      await runStatusline({
        model: { display_name: "Gemini 3.5 Flash (High)" },
        context_window: { total_input_tokens: 50000, context_window_size: 1000000, used_percentage: 5 },
        terminal_width: 150
      }, homeR25);

      // Step 2: Simulate new conversation start where CLI initially passes terminal_width: 80 and 0 context tokens
      const metaR25Start = {
        model: { display_name: "Gemini 3.5 Flash (High)" },
        context_window: { total_input_tokens: 0, context_window_size: 1000000, used_percentage: 0 },
        terminal_width: 80
      };
      const resR25 = await runStatusline(metaR25Start, homeR25);
      const plainR25Lines = stripAnsi(resR25.stdout).trim().split("\n");
      assert.strictEqual(resR25.code, 0);
      assert.strictEqual(plainR25Lines.length, 2, `Expected 2 lines for quota block at conversation start, got ${plainR25Lines.length}:\n${plainR25Lines.join("\n")}`);
      console.log("✅ R25 passed! (Initial conversation startup maintains stable 2-line quota layout)");
    } finally {
      try { rmSync(homeR25, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // =========================================================================
    // Test R26: Verifying itemStyles, style conflict in adjacent items (no merge on conflict, merge when matched)
    // =========================================================================
    console.log("\n[Test R26] Verifying itemStyles, style conflict in adjacent items & E2E rendering...");
    
    // 1. preprocessAdjacentItems with itemStyles
    // Case A: Style conflict (quota is emoji, quota-bar is text / default) -> DO NOT MERGE
    assert.deepStrictEqual(
      preprocessAdjacentItems(['quota', 'quota-bar'], { quota: 'emoji' }),
      ['quota', 'quota-bar'],
      'Style conflict (emoji vs text) must NOT merge into quota+bar'
    );
    assert.deepStrictEqual(
      preprocessAdjacentItems(['quota', 'quota-bar'], { 'quota-bar': 'emoji' }),
      ['quota', 'quota-bar'],
      'Style conflict (text vs emoji) must NOT merge into quota+bar'
    );

    // Case B: Same style (both emoji) -> DO MERGE
    assert.deepStrictEqual(
      preprocessAdjacentItems(['quota', 'quota-bar'], { quota: 'emoji', 'quota-bar': 'emoji' }),
      ['quota+bar'],
      'Matching emoji styles must merge into quota+bar'
    );

    // Case C: Same style (both text / empty itemStyles) -> DO MERGE
    assert.deepStrictEqual(
      preprocessAdjacentItems(['quota', 'quota-bar'], {}),
      ['quota+bar'],
      'Default matching text styles must merge into quota+bar'
    );

    // Case D: Other adjacent pairs with conflict
    assert.deepStrictEqual(
      preprocessAdjacentItems(['context-used', 'context-used-bar'], { 'context-used': 'emoji' }),
      ['context-used', 'context-used-bar'],
      'Context bar conflict must NOT merge'
    );
    assert.deepStrictEqual(
      preprocessAdjacentItems(['quota-weekly', 'quota-weekly-bar'], { 'quota-weekly': 'emoji' }),
      ['quota-weekly', 'quota-weekly-bar'],
      'Weekly quota bar conflict must NOT merge'
    );
    assert.deepStrictEqual(
      preprocessAdjacentItems(['token-count', 'token-count-bar'], { 'token-count-bar': 'emoji' }),
      ['token-count', 'token-count-bar'],
      'Token count bar conflict must NOT merge'
    );
    assert.deepStrictEqual(
      preprocessAdjacentItems(['quota', 'quota-bar'], { quota: 'nf', 'quota-bar': 'nf' }),
      ['quota+bar'],
      'Matching nf styles must merge into quota+bar'
    );
    assert.deepStrictEqual(
      preprocessAdjacentItems(['quota', 'quota-bar'], { quota: 'nf', 'quota-bar': 'emoji' }),
      ['quota', 'quota-bar'],
      'Style conflict (nf vs emoji) must NOT merge into quota+bar'
    );

    const nfDictR26 = buildI18nDict('zh-tw', dummyMetrics, 'nf');
    assert.strictEqual(stripAnsi(nfDictR26['quota+bar']), `${NERD_FONT_MAP.quota}  88% [████████░░]`);

    // 2. buildI18nDict with itemStyles
    const dictR26 = buildI18nDict('zh-tw', dummyMetrics, 'text', { quota: 'emoji' });
    const plainQuotaR26 = stripAnsi(dictR26['quota']);
    const plainBarR26 = stripAnsi(dictR26['quota-bar']);
    const plainModelR26 = stripAnsi(dictR26['model-name']);

    assert.ok(plainQuotaR26.includes('🔋 88%'), 'Quota with emoji style must render 🔋 88%');
    assert.ok(!plainQuotaR26.includes('五小時可用:'), 'Quota with emoji style must not have text label');
    assert.ok(plainBarR26.includes('五小時可用: [████████░░]'), 'Quota-bar without emoji style must default to text label');
    assert.ok(plainModelR26.includes('模型: Gemini 3.5 Flash'), 'Model without emoji style must default to text label');

    // 2b. buildI18nDict when both paired items are emoji -> MUST render with emoji prefix
    const dictR26Both = buildI18nDict('zh-tw', dummyMetrics, 'text', {
      'quota': 'emoji',
      'quota-bar': 'emoji',
      'context-used': 'emoji',
      'context-used-bar': 'emoji',
      'quota-weekly': 'emoji',
      'quota-weekly-bar': 'emoji',
      'token-count': 'emoji',
      'token-count-bar': 'emoji'
    });
    const plainQuotaBarBoth = stripAnsi(dictR26Both['quota+bar']);
    const plainContextBarBoth = stripAnsi(dictR26Both['context-used+bar']);
    const plainWeeklyBarBoth = stripAnsi(dictR26Both['quota-weekly+bar']);
    const plainTokenBarBoth = stripAnsi(dictR26Both['token-count+bar']);

    assert.ok(plainQuotaBarBoth.includes('🔋 88% [████████░░]'), 'Merged quota+bar when both are emoji must render 🔋');
    assert.ok(!plainQuotaBarBoth.includes('五小時可用:'), 'Merged quota+bar with emoji must not contain text label');
    assert.ok(plainContextBarBoth.includes('🧠 15.2% [█░░░░░░░░░]'), 'Merged context-used+bar when both are emoji must render 🧠');
    assert.ok(plainWeeklyBarBoth.includes('📅 90% [█████████░]'), 'Merged quota-weekly+bar when both are emoji must render 📅');
    assert.ok(plainTokenBarBoth.includes('💰 12.5k / 1.0M [██░░░░░░░░]'), 'Merged token-count+bar when both are emoji must render 💰');

    // 3. E2E execution with itemStyles
    // 3a. Style conflict test: quota=emoji, quota-bar=text -> separate
    const settingsR26 = {
      ui: {
        language: "zh-tw",
        footer: {
          items: [
            "model-name",
            "quota",
            "quota-bar",
            "git-branch"
          ],
          itemStyles: {
            "quota": "emoji",
            "git-branch": "emoji"
          }
        }
      }
    };
    const cacheR26 = {
      updatedAt: Date.now(),
      accountEmail: "dev@example.com",
      planTier: "Pro",
      models: {
        "gemini 3.1 pro": {
          remaining_percentage: 90,
          reset_time: new Date(Date.now() + 3600 * 1000).toISOString()
        }
      }
    };
    const metaR26 = {
      model: { display_name: "Gemini 3.1 Pro" },
      vcs: { type: "git", branch: "feat/styles", dirty: false },
      terminal_width: 140
    };
    const homeR26 = makeTempHome(cacheR26, settingsR26);
    try {
      const resR26 = await runStatusline(metaR26, homeR26);
      const plainR26 = stripAnsi(resR26.stdout).trim();
      console.log("R26 Output:", JSON.stringify(resR26.stdout));

      assert.strictEqual(resR26.code, 0);
      assert.ok(plainR26.includes("模型: Gemini 3.1 Pro"), "model-name without override must be text");
      assert.ok(plainR26.includes("🔋 90%"), "quota with emoji override must be emoji");
      assert.ok(plainR26.includes("五小時可用: [█████████░]"), "quota-bar without override must be text");
      assert.ok(plainR26.includes("🔀 feat/styles"), "git-branch with emoji override must be emoji");
      assert.ok(plainR26.includes("🔋 90% │ 五小時可用: [█████████░]"), "Style conflict must prevent merge and render as two separate blocks");
      console.log("✅ R26 style conflict separation passed!");
    } finally {
      try { rmSync(homeR26, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // 3b. Matching emoji test: both quota and quota-bar are emoji -> merged with 🔋
    const settingsR26Merged = {
      ui: {
        language: "zh-tw",
        footer: {
          items: [
            "model-name",
            "quota",
            "quota-bar",
            "git-branch"
          ],
          itemStyles: {
            "quota": "emoji",
            "quota-bar": "emoji",
            "git-branch": "emoji"
          }
        }
      }
    };
    const homeR26Merged = makeTempHome(cacheR26, settingsR26Merged);
    try {
      const resR26Merged = await runStatusline(metaR26, homeR26Merged);
      const plainR26Merged = stripAnsi(resR26Merged.stdout).trim();
      console.log("R26 Merged Output:", JSON.stringify(resR26Merged.stdout));

      assert.strictEqual(resR26Merged.code, 0);
      assert.ok(plainR26Merged.includes("模型: Gemini 3.1 Pro"), "model-name without override must be text");
      assert.ok(plainR26Merged.includes("🔋 90% [█████████░]"), "Both quota and quota-bar with emoji override must merge into 🔋 90% [█████████░]");
      assert.ok(!plainR26Merged.includes("五小時可用:"), "Merged emoji bar must not contain text label");
      assert.ok(plainR26Merged.includes("🔀 feat/styles"), "git-branch with emoji override must be emoji");
      console.log("✅ R26 matching emoji merged passed!");
    } finally {
      try { rmSync(homeR26Merged, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // =========================================================================
    // Test R27: All pure numbers / skipped sorting with itemStyles: {} and residual labelStyle: "emoji"
    // MUST strictly enforce text style across all indicators (Defects 1 & 2 regression test)
    // =========================================================================
    console.log("\n[Test R27] Verifying pure numbers / skipped sorting (itemStyles: {}) with residual labelStyle: 'emoji' enforces text style...");

    // 1. Unit test: buildI18nDict with itemStyles: {} and global labelStyle: 'emoji'
    const dictR27 = buildI18nDict('zh-tw', dummyMetrics, 'emoji', {});
    const baseTextDict = buildI18nDict('zh-tw', dummyMetrics, 'text');
    for (const key of Object.keys(baseTextDict)) {
      const rendered = stripAnsi(dictR27[key]);
      const expectedText = stripAnsi(baseTextDict[key]);
      assert.strictEqual(
        rendered,
        expectedText,
        `Metric "${key}" with itemStyles: {} must strictly match base text dict, got: "${rendered}"`
      );
      if (EMOJI_MAP[key]) {
        assert.ok(
          !rendered.startsWith(EMOJI_MAP[key]),
          `Metric "${key}" must NOT start with emoji "${EMOJI_MAP[key]}" when itemStyles is {}`
        );
      }
    }

    // 2. Unit test: preprocessAdjacentItems with itemStyles: {} and defaultStyle: 'emoji'
    const mergedR27 = preprocessAdjacentItems(['quota', 'quota-bar'], {}, 'emoji');
    assert.deepStrictEqual(
      mergedR27,
      ['quota+bar'],
      'preprocessAdjacentItems with itemStyles: {} and defaultStyle: "emoji" must resolve items to "text" and merge'
    );

    // 2b. Unit test: preprocessAdjacentItems with 2nd argument as defaultStyle string 'emoji'
    const mergedStringStyle = preprocessAdjacentItems(['quota', 'quota-bar'], 'emoji');
    assert.deepStrictEqual(
      mergedStringStyle,
      ['quota+bar'],
      'preprocessAdjacentItems with 2nd argument as string "emoji" must correctly treat it as defaultStyle'
    );

    // 2c. Unit test: Array defense for itemStyles in buildI18nDict and preprocessAdjacentItems
    const arrayGuardDict = buildI18nDict('zh-tw', dummyMetrics, 'emoji', []);
    assert.strictEqual(
      stripAnsi(arrayGuardDict['model-name']),
      '🤖 Gemini 3.5 Flash',
      'buildI18nDict with itemStyles as array [] must NOT be treated as sparse style object'
    );
    const arrayGuardMerged = preprocessAdjacentItems(['quota', 'quota-bar'], []);
    assert.deepStrictEqual(
      arrayGuardMerged,
      ['quota+bar'],
      'preprocessAdjacentItems with array [] itemStyles must safely merge without throwing'
    );

    // 3. E2E test: settings containing residual labelStyle: "emoji" and itemStyles: {}
    const settingsR27 = {
      ui: {
        language: "zh-tw",
        footer: {
          labelStyle: "emoji", // residual old setting
          itemStyles: {},      // Step 4 pure numbers generates empty sparse dictionary
          items: [
            "model-name",
            "quota",
            "quota-bar",
            "git-branch",
            "vcs-dirty",
            "tool-confirmation"
          ]
        }
      }
    };
    const cacheR27 = {
      updatedAt: Date.now(),
      accountEmail: "dev@example.com",
      planTier: "Pro",
      models: {
        "gemini 3.1 pro": {
          remaining_percentage: 90,
          reset_time: new Date(Date.now() + 3600 * 1000).toISOString()
        }
      }
    };
    const metaR27 = {
      model: { display_name: "Gemini 3.1 Pro" },
      vcs: { type: "git", branch: "feat/pure-numbers", dirty: false },
      has_tool_confirmation: false,
      terminal_width: 140
    };
    const homeR27 = makeTempHome(cacheR27, settingsR27);
    try {
      const resR27 = await runStatusline(metaR27, homeR27);
      const plainR27 = stripAnsi(resR27.stdout).trim();
      console.log("R27 Output:", JSON.stringify(resR27.stdout));

      assert.strictEqual(resR27.code, 0);
      assert.ok(plainR27.includes("模型: Gemini 3.1 Pro"), "Must render text label '模型:'");
      assert.ok(plainR27.includes("五小時可用: 90% [█████████░]"), "Must render merged quota+bar with text label '五小時可用:'");
      assert.ok(plainR27.includes("分支: feat/pure-numbers"), "Must render text label '分支:'");
      assert.ok(plainR27.includes("版控狀態: 無變更"), "Must render text label '版控狀態:'");
      assert.ok(plainR27.includes("工具待確認: 無"), "Must render text label '工具待確認:'");

      // Verify no emoji prefixes leaked into the statusline
      assert.ok(!plainR27.includes("🤖"), "Must NOT contain robot emoji");
      assert.ok(!plainR27.includes("🔋"), "Must NOT contain battery emoji");
      assert.ok(!plainR27.includes("🔀"), "Must NOT contain branch emoji");
      assert.ok(!plainR27.includes("🔍"), "Must NOT contain dirty emoji");
      assert.ok(!plainR27.includes("🔔"), "Must NOT contain bell emoji");
      console.log("✅ R27 pure numbers text enforcement passed!");
    } finally {
      try { rmSync(homeR27, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // 4. Backward compatibility E2E test: legacy settings with labelStyle: "emoji" and NO itemStyles key
    const settingsLegacy = {
      ui: {
        language: "zh-tw",
        footer: {
          labelStyle: "emoji",
          items: ["model-name", "quota", "quota-bar", "git-branch"]
        }
      }
    };
    const homeLegacy = makeTempHome(cacheR27, settingsLegacy);
    try {
      const resLegacy = await runStatusline(metaR27, homeLegacy);
      const plainLegacy = stripAnsi(resLegacy.stdout).trim();
      console.log("Legacy Emoji Output:", JSON.stringify(resLegacy.stdout));

      assert.strictEqual(resLegacy.code, 0);
      assert.ok(plainLegacy.includes("🤖 Gemini 3.1 Pro"), "Legacy config without itemStyles must preserve emoji mode");
      assert.ok(plainLegacy.includes("🔋 90% [█████████░]"), "Legacy config must preserve merged emoji bar");
      assert.ok(plainLegacy.includes("🔀 feat/pure-numbers"), "Legacy config must preserve emoji branch");
      console.log("✅ Legacy emoji backward compatibility passed!");
    } finally {
      try { rmSync(homeLegacy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R28: conversation-title metric (#46) i18n, sanitization, truncation & CLI E2E
    // ----------------------------------------------------
    console.log("\n[Test R28] Verifying conversation-title rendering, hiding, sanitization, truncation, and CLI E2E...");
    const expectedTextByLocale = {
      'zh-tw': '對話標題: statusline-setup',
      'zh-cn': '对话标题: statusline-setup',
      'us': 'Session: statusline-setup',
      'jp': '会話タイトル: statusline-setup'
    };
    const expectedEmptyTextByLocale = {
      'zh-tw': '對話標題: 無',
      'zh-cn': '对话标题: 无',
      'us': 'Session: None',
      'jp': '会話タイトル: なし'
    };
    const expectedEmptyEmojiByLocale = {
      'zh-tw': '📝 無',
      'zh-cn': '📝 无',
      'us': '📝 None',
      'jp': '📝 なし'
    };
    for (const lang of ['zh-tw', 'zh-cn', 'us', 'jp']) {
      const textDict = buildI18nDict(lang, mockMetricsR21, 'text');
      const emojiDict = buildI18nDict(lang, mockMetricsR21, 'emoji');
      assert.strictEqual(stripAnsi(textDict['conversation-title']), expectedTextByLocale[lang], `${lang} text label mismatch`);
      assert.strictEqual(stripAnsi(emojiDict['conversation-title']), '📝 statusline-setup', `${lang} emoji label mismatch`);

      const emptyMetrics = { ...mockMetricsR21, conversationTitle: '' };
      const emptyTextRaw = buildI18nDict(lang, emptyMetrics, 'text')['conversation-title'];
      const emptyEmojiRaw = buildI18nDict(lang, emptyMetrics, 'emoji')['conversation-title'];
      assert.strictEqual(stripAnsi(emptyTextRaw), expectedEmptyTextByLocale[lang], `${lang} empty title must render localized None in text mode`);
      assert.strictEqual(stripAnsi(emptyEmojiRaw), expectedEmptyEmojiByLocale[lang], `${lang} empty title must render localized None in emoji mode`);
      assert.ok(emptyTextRaw.includes('\x1b[90m'), `${lang} empty title text must use gray ANSI color`);
      assert.ok(emptyEmojiRaw.includes('\x1b[90m'), `${lang} empty title emoji must use gray ANSI color`);
    }

    const colonMetrics = { ...mockMetricsR21, conversationTitle: 'fix: auth bug' };
    assert.strictEqual(
      stripAnsi(buildI18nDict('us', colonMetrics, 'emoji')['conversation-title']),
      '📝 fix: auth bug',
      'Emoji conversation-title must remain intact when title contains a colon'
    );

    // Empty title renders gray None cleanly instead of disappearing
    const dictWithEmptyTitle = buildI18nDict('us', { ...mockMetricsR21, conversationTitle: '', pluginUpdateAvailable: false }, 'emoji');
    const renderedEmptyTitle = stripAnsi(renderStatusLine(['model-name', 'conversation-title', 'git-branch'], dictWithEmptyTitle));
    assert.ok(renderedEmptyTitle.includes('🤖'), 'Must still render model-name');
    assert.ok(renderedEmptyTitle.includes('📝 None'), `Must render gray None for unset conversation-title, got: ${renderedEmptyTitle}`);

    // Middle row containing only empty plugin-update collapses cleanly without blank line
    const collapsedLines = renderStatusLine(['model-name', 'n', 'plugin-update', 'n', 'git-branch'], dictWithEmptyTitle);
    assert.strictEqual(collapsedLines.length, 2, 'Empty middle row containing only unset plugin-update must collapse cleanly');
    assert.ok(stripAnsi(collapsedLines[0]).includes('🤖'));
    assert.ok(stripAnsi(collapsedLines[1]).includes('🔀'));

    // Explicit double-newline (n, n) preserves an intentional blank separator line
    const explicitBlankLines = renderStatusLine(['model-name', 'n', 'n', 'git-branch'], dictWithEmptyTitle);
    assert.strictEqual(explicitBlankLines.length, 3, 'Explicit n,n must preserve blank separator line');
    assert.strictEqual(stripAnsi(explicitBlankLines[1]).trim(), '');

    // Sanitization & width truncation
    assert.strictEqual(
      sanitizeConversationTitle('\x1b[31m\n  \r\nFirst\x07\tTitle  \nSecond Line'),
      'First Title',
      'sanitizeConversationTitle must strip ANSI, pick first non-empty line, and replace control chars'
    );
    assert.strictEqual(
      sanitizeConversationTitle('   \n\t  '),
      '',
      'sanitizeConversationTitle must return empty string for whitespace-only input'
    );
    assert.strictEqual(
      truncateToDisplayWidth('abcdef', 6),
      'abcdef',
      'truncateToDisplayWidth must keep strings fitting within maxWidth'
    );
    assert.strictEqual(
      truncateToDisplayWidth('abcdefgh', 6),
      'abcd…',
      'truncateToDisplayWidth must truncate ASCII cleanly respecting display width of ellipsis'
    );
    assert.ok(getDisplayWidth(truncateToDisplayWidth('abcdefgh', 6)) <= 6);
    const cjkTruncated = truncateToDisplayWidth('繁體中文標題測試', 7);
    assert.strictEqual(cjkTruncated, '繁體…', 'truncateToDisplayWidth must respect CJK double-width chars');
    assert.ok(getDisplayWidth(cjkTruncated) <= 7);
    const emojiTruncated = truncateToDisplayWidth('🚀🔥開發紀錄', 7);
    assert.ok(getDisplayWidth(emojiTruncated) <= 7, 'truncateToDisplayWidth must not exceed maxWidth with emoji clusters');
    assert.ok(emojiTruncated.endsWith('…'));
    assert.ok(!/[\uD800-\uDBFF]$/.test(emojiTruncated.slice(0, -1)), 'Must not split surrogate pairs');

    // CLI E2E with meta.conversation_title present and absent
    const settingsR28 = {
      ui: {
        language: 'us',
        footer: {
          labelStyle: 'text',
          itemStyles: { 'conversation-title': 'emoji' },
          items: ['model-name', 'conversation-title', 'git-branch']
        }
      }
    };
    const homeR28 = makeTempHome(cacheR27, settingsR28);
    try {
      const resWithTitle = await runStatusline({
        model: { display_name: 'Gemini 3.1 Pro' },
        vcs: { type: 'git', branch: 'main', dirty: false },
        conversation_title: 'fix: statusline title 🚀',
        terminal_width: 140
      }, homeR28);
      const plainWithTitle = stripAnsi(resWithTitle.stdout).trim();
      assert.strictEqual(resWithTitle.code, 0);
      assert.ok(plainWithTitle.includes('📝 fix: statusline title 🚀'), `Expected conversation-title in CLI output, got: ${plainWithTitle}`);

      const resWithoutTitle = await runStatusline({
        model: { display_name: 'Gemini 3.1 Pro' },
        vcs: { type: 'git', branch: 'main', dirty: false },
        terminal_width: 140
      }, homeR28);
      const plainWithoutTitle = stripAnsi(resWithoutTitle.stdout).trim();
      assert.strictEqual(resWithoutTitle.code, 0);
      assert.ok(plainWithoutTitle.includes('📝 None'), `Unset conversation_title must render 📝 None in CLI E2E, got: ${plainWithoutTitle}`);

      // zh-tw text mode renders 對話標題: 無 when unset
      const homeR28ZhTw = makeTempHome(cacheR27, {
        ui: {
          language: 'zh-tw',
          footer: { labelStyle: 'text', items: ['model-name', 'conversation-title'] }
        }
      });
      try {
        const resZhTwEmpty = await runStatusline({
          model: { display_name: 'Gemini 3.1 Pro' },
          terminal_width: 140
        }, homeR28ZhTw);
        assert.strictEqual(resZhTwEmpty.code, 0);
        assert.ok(stripAnsi(resZhTwEmpty.stdout).includes('對話標題: 無'), `Expected 對話標題: 無, got: ${stripAnsi(resZhTwEmpty.stdout)}`);
      } finally {
        try { rmSync(homeR28ZhTw, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
      }

      // Fallback from ~/.gemini/antigravity-cli/annotations/<id>.pbtxt (including octal UTF-8 escapes)
      const pbtxtConvId = 'conv-r28-pbtxt-fallback';
      const cliAnnDir = join(homeR28, '.gemini', 'antigravity-cli', 'annotations');
      mkdirSync(cliAnnDir, { recursive: true });
      writeFileSync(
        join(cliAnnDir, `${pbtxtConvId}.pbtxt`),
        'title:"\\345\\260\\215\\350\\251\\261標題測試"  plan_execute:true\n',
        'utf8'
      );
      const resPbtxtTitle = await runStatusline({
        conversation_id: pbtxtConvId,
        model: { display_name: 'Gemini 3.1 Pro' },
        vcs: { type: 'git', branch: 'main', dirty: false },
        terminal_width: 140
      }, homeR28);
      assert.strictEqual(resPbtxtTitle.code, 0);
      assert.ok(stripAnsi(resPbtxtTitle.stdout).includes('📝 對話標題測試'), `Expected pbtxt fallback title, got: ${stripAnsi(resPbtxtTitle.stdout)}`);

      // Fallback from ctx_<id>.json / sessions.json / context_cache.json when meta.conversation_title is absent
      const titleConvId = 'conv-r28-cache-fallback';
      const ctxTitlePath = join(homeR28, '.gemini', 'tmp', `ctx_${titleConvId}.json`);
      writeFileSync(ctxTitlePath, JSON.stringify({
        conversation_title: 'Title From Ctx Cache',
        conversation_title_updated_at: Date.now()
      }), 'utf8');
      const resCtxTitle = await runStatusline({
        conversation_id: titleConvId,
        model: { display_name: 'Gemini 3.1 Pro' },
        vcs: { type: 'git', branch: 'main', dirty: false },
        terminal_width: 140
      }, homeR28);
      assert.strictEqual(resCtxTitle.code, 0);
      assert.ok(stripAnsi(resCtxTitle.stdout).includes('📝 Title From Ctx Cache'), `Expected ctx fallback title, got: ${stripAnsi(resCtxTitle.stdout)}`);

      // Newer sessions.json title overrides older ctx title
      const sessTitleDir = join(homeR28, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline');
      mkdirSync(sessTitleDir, { recursive: true });
      writeFileSync(ctxTitlePath, JSON.stringify({
        conversation_title: 'Older Ctx Title',
        conversation_title_updated_at: Date.now() - 10000
      }), 'utf8');
      writeFileSync(join(sessTitleDir, 'sessions.json'), JSON.stringify({
        sessions: {
          [titleConvId]: {
            conversationTitle: 'Newer Hook Session Title',
            updatedAt: Date.now()
          }
        }
      }), 'utf8');
      const resSessTitle = await runStatusline({
        conversation_id: titleConvId,
        model: { display_name: 'Gemini 3.1 Pro' },
        vcs: { type: 'git', branch: 'main', dirty: false },
        terminal_width: 140
      }, homeR28);
      assert.strictEqual(resSessTitle.code, 0);
      assert.ok(stripAnsi(resSessTitle.stdout).includes('📝 Newer Hook Session Title'), `Expected newer sessions.json title, got: ${stripAnsi(resSessTitle.stdout)}`);

      console.log("✅ R28 conversation-title tests passed!");
    } finally {
      try { rmSync(homeR28, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R29: cache-hit & cache-hit-total i18n, auto-merge, color tiers & no-data fallback
    // ----------------------------------------------------
    console.log("\n[Test R29] Verifying cache-hit and cache-hit-total metrics, auto-merge, 4 locales, color tiers, and gray fallback...");
    const mergedDefault = preprocessAdjacentItems(['model-name', 'cache-hit', 'cache-hit-bar'], {}, 'text');
    assert.deepStrictEqual(mergedDefault, ['model-name', 'cache-hit+bar'], 'Adjacent cache-hit + cache-hit-bar with same style must auto-merge');

    const mergedTotalDefault = preprocessAdjacentItems(['model-name', 'cache-hit-total', 'cache-hit-total-bar'], {}, 'text');
    assert.deepStrictEqual(mergedTotalDefault, ['model-name', 'cache-hit-total+bar'], 'Adjacent cache-hit-total + cache-hit-total-bar with same style must auto-merge');

    const splitConflict = preprocessAdjacentItems(
      ['model-name', 'cache-hit', 'cache-hit-bar'],
      { 'cache-hit': 'text', 'cache-hit-bar': 'emoji' },
      'text'
    );
    assert.deepStrictEqual(
      splitConflict,
      ['model-name', 'cache-hit', 'cache-hit-bar'],
      'Conflicting itemStyles on cache-hit and cache-hit-bar must NOT auto-merge'
    );

    const splitTotalConflict = preprocessAdjacentItems(
      ['model-name', 'cache-hit-total', 'cache-hit-total-bar'],
      { 'cache-hit-total': 'text', 'cache-hit-total-bar': 'emoji' },
      'text'
    );
    assert.deepStrictEqual(
      splitTotalConflict,
      ['model-name', 'cache-hit-total', 'cache-hit-total-bar'],
      'Conflicting itemStyles on cache-hit-total and cache-hit-total-bar must NOT auto-merge'
    );

    const mockCacheHitR29 = {
      ...mockMetricsR21,
      cacheHitRatePct: 94.4,
      cacheHitRateColor: BLUE_BOLD,
      cacheHitRateVal: `${BLUE_BOLD}94.4%${RESET}`,
      cacheHitRateBarVal: `${BLUE_BOLD}[█████████░]${RESET}`,
      cacheHitTotalRatePct: 80.0,
      cacheHitTotalRateColor: BLUE_BOLD,
      cacheHitTotalRateVal: `${BLUE_BOLD}80.0%${RESET}`,
      cacheHitTotalRateBarVal: `${BLUE_BOLD}[████████░░]${RESET}`
    };
    const expectedTextLabelsR29 = {
      'zh-tw': '單輪快取命中: 94.4% [█████████░]',
      'zh-cn': '单轮缓存命中: 94.4% [█████████░]',
      'us': 'Turn Cache Hit: 94.4% [█████████░]',
      'jp': '直近キャッシュ命中: 94.4% [█████████░]'
    };
    const expectedTotalTextLabelsR29 = {
      'zh-tw': '累計快取命中: 80.0% [████████░░]',
      'zh-cn': '累计缓存命中: 80.0% [████████░░]',
      'us': 'Total Cache Hit: 80.0% [████████░░]',
      'jp': '累計キャッシュ命中: 80.0% [████████░░]'
    };
    for (const [lang, expectedMerged] of Object.entries(expectedTextLabelsR29)) {
      const textDict = buildI18nDict(lang, mockCacheHitR29, 'text');
      assert.strictEqual(stripAnsi(textDict['cache-hit+bar']), expectedMerged, `[${lang}] text mode cache-hit+bar mismatch`);
      assert.strictEqual(stripAnsi(textDict['cache-hit-total+bar']), expectedTotalTextLabelsR29[lang], `[${lang}] text mode cache-hit-total+bar mismatch`);
      const emojiDict = buildI18nDict(lang, mockCacheHitR29, 'emoji');
      assert.strictEqual(stripAnsi(emojiDict['cache-hit+bar']), '🎯 94.4% [█████████░]', `[${lang}] emoji mode cache-hit+bar mismatch`);
      assert.strictEqual(stripAnsi(emojiDict['cache-hit-total+bar']), '📊 80.0% [████████░░]', `[${lang}] emoji mode cache-hit-total+bar mismatch`);
    }

    const noDataMetricsR29 = {
      ...mockMetricsR21,
      cacheHitRatePct: null,
      cacheHitRateColor: '',
      cacheHitRateVal: '',
      cacheHitRateBarVal: '',
      cacheHitTotalRatePct: null,
      cacheHitTotalRateColor: '',
      cacheHitTotalRateVal: '',
      cacheHitTotalRateBarVal: ''
    };
    for (const lang of ['zh-tw', 'zh-cn', 'us', 'jp']) {
      const noDataDict = buildI18nDict(lang, noDataMetricsR29, 'text');
      assert.ok(noDataDict['cache-hit'].includes('\x1b[90m'), `[${lang}] missing cache data must use GRAY color for --`);
      assert.ok(stripAnsi(noDataDict['cache-hit']).endsWith('--'), `[${lang}] missing cache data must render --`);
      assert.ok(noDataDict['cache-hit+bar'].includes('\x1b[90m'), `[${lang}] missing cache data bar must use GRAY color`);
      assert.ok(stripAnsi(noDataDict['cache-hit+bar']).endsWith('-- [░░░░░░░░░░]'), `[${lang}] missing cache data merged item must render -- [░░░░░░░░░░]`);
      assert.ok(noDataDict['cache-hit-total'].includes('\x1b[90m'), `[${lang}] missing total cache data must use GRAY color for --`);
      assert.ok(stripAnsi(noDataDict['cache-hit-total']).endsWith('--'), `[${lang}] missing total cache data must render --`);
      assert.ok(noDataDict['cache-hit-total+bar'].includes('\x1b[90m'), `[${lang}] missing total cache data bar must use GRAY color`);
      assert.ok(stripAnsi(noDataDict['cache-hit-total+bar']).endsWith('-- [░░░░░░░░░░]'), `[${lang}] missing total cache data merged item must render -- [░░░░░░░░░░]`);
    }

    const homeR29 = makeTempHome({}, {
      ui: {
        language: 'us',
        footer: {
          labelStyle: 'text',
          items: ['cache-hit', 'cache-hit-bar']
        }
      }
    });
    const homeR29Both = makeTempHome({}, {
      ui: {
        language: 'us',
        footer: {
          labelStyle: 'text',
          items: ['cache-hit', 'cache-hit-bar', 'cache-hit-total', 'cache-hit-total-bar']
        }
      }
    });
    try {
      const tierCases = [
        { label: 'blue >=75%', usage: { input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 100 }, ansi: '\x1b[38;2;87;202;255m', pctStr: '80.0%' },
        { label: 'green >=50%', usage: { input_tokens: 300, cache_read_input_tokens: 600, cache_creation_input_tokens: 100 }, ansi: '\x1b[38;2;92;219;109m', pctStr: '60.0%' },
        { label: 'yellow >=25%', usage: { input_tokens: 600, cache_read_input_tokens: 300, cache_creation_input_tokens: 100 }, ansi: '\x1b[38;2;255;212;39m', pctStr: '30.0%' },
        { label: 'red <25%', usage: { input_tokens: 800, cache_read_input_tokens: 100, cache_creation_input_tokens: 100 }, ansi: '\x1b[38;2;255;125;175m', pctStr: '10.0%' }
      ];
      for (const [idx, tc] of tierCases.entries()) {
        const res = await runStatusline({
          conversation_id: `r29-tier-${idx}`,
          model: { display_name: 'Gemini 3.1 Pro' },
          context_window: { context_window_size: 1000000, current_usage: tc.usage },
          terminal_width: 140
        }, homeR29);
        assert.strictEqual(res.code, 0, `${tc.label}: statusline exited non-zero`);
        assert.ok(res.stdout.includes(tc.ansi), `${tc.label}: expected ANSI color ${JSON.stringify(tc.ansi)} in ${JSON.stringify(res.stdout)}`);
        assert.ok(stripAnsi(res.stdout).includes(`Turn Cache Hit: ${tc.pctStr}`), `${tc.label}: expected Turn Cache Hit: ${tc.pctStr}`);
      }

      // E2E simultaneous single-turn + cumulative accumulation across two distinct turns
      const resBoth1 = await runStatusline({
        conversation_id: 'r29-both',
        model: { display_name: 'Gemini 3.1 Pro' },
        context_window: { context_window_size: 1000000, current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 } },
        terminal_width: 160
      }, homeR29Both);
      assert.strictEqual(resBoth1.code, 0);
      assert.ok(stripAnsi(resBoth1.stdout).includes('Turn Cache Hit: 90.0%'), `Turn 1 Turn Cache Hit mismatch: ${stripAnsi(resBoth1.stdout)}`);
      assert.ok(stripAnsi(resBoth1.stdout).includes('Total Cache Hit: 90.0%'), `Turn 1 Total Cache Hit mismatch: ${stripAnsi(resBoth1.stdout)}`);

      const resBoth2 = await runStatusline({
        conversation_id: 'r29-both',
        model: { display_name: 'Gemini 3.1 Pro' },
        context_window: { context_window_size: 1000000, current_usage: { input_tokens: 500, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } },
        terminal_width: 160
      }, homeR29Both);
      assert.strictEqual(resBoth2.code, 0);
      assert.ok(stripAnsi(resBoth2.stdout).includes('Turn Cache Hit: 50.0%'), `Turn 2 Turn Cache Hit mismatch: ${stripAnsi(resBoth2.stdout)}`);
      assert.ok(stripAnsi(resBoth2.stdout).includes('Total Cache Hit: 70.0%'), `Turn 2 Total Cache Hit mismatch: ${stripAnsi(resBoth2.stdout)}`);

      const resNoData = await runStatusline({
        conversation_id: 'r29-no-data',
        model: { display_name: 'Gemini 3.1 Pro' },
        terminal_width: 140
      }, homeR29);
      assert.strictEqual(resNoData.code, 0);
      assert.ok(resNoData.stdout.includes('\x1b[90m'), 'No-data E2E output must use GRAY color');
      assert.ok(stripAnsi(resNoData.stdout).includes('Turn Cache Hit: -- [░░░░░░░░░░]'), `Expected Turn Cache Hit: -- [░░░░░░░░░░], got: ${stripAnsi(resNoData.stdout)}`);
      console.log("✅ R29 cache-hit & cache-hit-total tests passed!");
    } finally {
      try { rmSync(homeR29, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
      try { rmSync(homeR29Both, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R30: Right-aligned vertical column layout (ui.footer.rightItems) + NF / cache-hit-total
    // ----------------------------------------------------
    console.log("\n[Test R30] Verifying right-aligned vertical column layout, alignment, NF/cache-hit-total, edge cases, and E2E probe gating...");
    assert.strictEqual(resolveRightEdgeWidth({ terminal_width: 150 }, {}), 144, 'resolveRightEdgeWidth >80 must return width - 6');
    assert.strictEqual(resolveRightEdgeWidth({ terminal_width: 80 }, { terminalWidth: 150 }), 144, 'resolveRightEdgeWidth at startup 80 must fall back to cached terminalWidth - 6');
    assert.strictEqual(resolveRightEdgeWidth({ terminal_width: 80 }, {}), 74, 'resolveRightEdgeWidth uncached 80 must return 74');
    // Genuine narrow terminals (<80) MUST ignore stale wide cached terminalWidth!
    assert.strictEqual(resolveTerminalWidth({ terminal_width: 60 }, { terminalWidth: 150 }), 54, 'Narrow <80 terminal must NOT fall back to stale wide cache');
    assert.strictEqual(resolveTerminalWidth({ terminal_width: 36 }, { terminalWidth: 150 }), 32, 'Ultra-narrow <40 terminal must NOT clamp above actual terminal width');
    assert.strictEqual(resolveRightEdgeWidth({ terminal_width: 60 }, { terminalWidth: 150 }), 56, 'Narrow <80 rightEdgeWidth must ignore stale wide cache');
    assert.strictEqual(resolveRightEdgeWidth({ terminal_width: 36 }, { terminalWidth: 150 }), 32, 'Ultra-narrow <40 rightEdgeWidth must not exceed actual width');

    const emojiDictR30 = buildI18nDict('zh-cn', mockMetricsR21, 'emoji');
    const nfDictR30 = buildI18nDict('zh-cn', mockMetricsR21, 'nf');
    const rightCounters = ['pending-input', 'background-tasks', 'subagents', 'artifacts'];
    const leftMultiRow = [
      'model-name', 'agent-profile', 'agent-state', 'n',
      'context-used', 'context-used-bar', 'token-count', 'token-count-bar', 'n',
      'project-path', 'git-branch', 'vcs-dirty', 'n',
      'conversation-id', 'sandbox-status', 'tool-confirmation', 'n',
      'memory-usage', 'cli-version'
    ];

    // 1. Standard 5-left x 4-right vertical column: divider │ must sit at identical column across rows 0..3
    const composedR30 = renderStatusLine(
      leftMultiRow,
      emojiDictR30,
      100,
      'Gemini 3.1 Pro',
      undefined,
      'emoji',
      [],
      rightCounters,
      110
    );
    assert.strictEqual(composedR30.length, 5, `Expected 5 lines (5 left rows, 4 right cells), got ${composedR30.length}`);
    const expectedRightTexts = ['📥 2', '🔄 1', '👥 3', '📄 4'];
    const dividerCols = [];
    for (let r = 0; r < 4; r++) {
      const plain = stripAnsi(composedR30[r]);
      assert.ok(plain.endsWith(`│ ${expectedRightTexts[r]}`), `Row ${r} must end with "│ ${expectedRightTexts[r]}", got: ${JSON.stringify(plain)}`);
      assert.strictEqual(getDisplayWidth(plain), 110, `Row ${r} must align flush to canvas width 110, got ${getDisplayWidth(plain)}`);
      const lastBarIdx = plain.lastIndexOf('│');
      dividerCols.push(getDisplayWidth(plain.slice(0, lastBarIdx)));
    }
    assert.strictEqual(new Set(dividerCols).size, 1, `Right-column vertical divider must align at one exact column, got: ${JSON.stringify(dividerCols)}`);
    assert.ok(!stripAnsi(composedR30[4]).includes('📄'), 'Row 4 (beyond 4 right items) must render left-only');

    // 1b. Fixed alignment shares a divider position even for the wider fifth cell.
    const columnAligned5 = renderStatusLine(
      leftMultiRow,
      emojiDictR30,
      100,
      'Gemini 3.1 Pro',
      undefined,
      'emoji',
      [],
      [...rightCounters, 'tool-confirmation'],
      110
    );
    assert.strictEqual(columnAligned5.length, 5);
    const col5Dividers = columnAligned5.map(l => {
      const p = stripAnsi(l);
      return getDisplayWidth(p.slice(0, p.lastIndexOf('│')));
    });
    assert.strictEqual(new Set(col5Dividers).size, 1, `Single-column layout must align all 5 vertical dividers │ at one exact column, got: ${JSON.stringify(col5Dividers)}`);
    assert.ok(stripAnsi(columnAligned5[4]).includes('│ 🔔 待确认'), `Row 4 must render tool-confirmation, got: ${stripAnsi(columnAligned5[4])}`);
    assert.strictEqual(getDisplayWidth(stripAnsi(columnAligned5[4])), 110, 'Widest cell row (🔔 待确认) reaches canvasWidth 110');

    // 1c. Nerd Font right column with double-space spacing and mixed left styles keeps divider │ fixed
    const nfMixedDict = buildI18nDict('zh-tw', mockMetricsR21, 'text', {
      'model-name': 'emoji',
      'pending-input': 'nf',
      'cache-hit-total': 'nf',
      'cache-hit-total-bar': 'nf'
    });
    const nfRightLines = renderStatusLine(
      ['model-name', 'n', 'git-branch'],
      nfMixedDict,
      100,
      'Gemini 3.1 Pro',
      { 'model-name': 'emoji', 'pending-input': 'nf', 'cache-hit-total': 'nf', 'cache-hit-total-bar': 'nf' },
      'text',
      [],
      ['pending-input', 'cache-hit-total', 'cache-hit-total-bar'],
      110
    );
    assert.strictEqual(nfRightLines.length, 2);
    assert.ok(stripAnsi(nfRightLines[0]).endsWith(`│ ${NERD_FONT_MAP['pending-input']}  2`));
    assert.ok(stripAnsi(nfRightLines[1]).endsWith(`│ ${NERD_FONT_MAP['cache-hit-total']}  80.0% [████████░░]`));
    const nfDividers = nfRightLines.map(l => {
      const p = stripAnsi(l);
      return getDisplayWidth(p.slice(0, p.lastIndexOf('│')));
    });
    assert.strictEqual(new Set(nfDividers).size, 1, `NF right column divider must stay aligned, got: ${JSON.stringify(nfDividers)}`);

    // 2. More right items than left rows -> pads blank left space cleanly to keep column straight
    const moreRightLines = renderStatusLine(['model-name'], emojiDictR30, 80, 'Gemini 3.1 Pro', undefined, 'emoji', [], rightCounters, 90);
    assert.strictEqual(moreRightLines.length, 4, 'Must expand to 4 lines when right column has 4 items and left has 1 row');
    for (let r = 0; r < 4; r++) {
      const plain = stripAnsi(moreRightLines[r]);
      assert.ok(plain.endsWith(`│ ${expectedRightTexts[r]}`), `Extra right row ${r} must align with right cell`);
      assert.strictEqual(getDisplayWidth(plain), 90, `Extra right row ${r} must align to canvas width 90`);
    }

    // 3. Full-width multi-line block (plugin-update) must NOT have right column cells appended to install command
    const updateRightLines = renderStatusLine(
      ['model-name', 'plugin-update', 'mode'],
      emojiDictR30,
      90,
      'Gemini 3.1 Pro',
      undefined,
      'emoji',
      [],
      ['pending-input', 'background-tasks'],
      96
    );
    const plainUpdateRight = updateRightLines.map(l => stripAnsi(l));
    assert.ok(plainUpdateRight[0].endsWith('│ 📥 2'), 'Row 0 gets first right cell');
    assert.ok(plainUpdateRight[1].includes('v1.11.0') && !plainUpdateRight[1].includes('🔄'), 'Update notice line 1 must stay clean without right cell');
    assert.strictEqual(plainUpdateRight[2], `agy plugin install ${PLUGIN_REPO_URL}`, 'Install command line must NEVER be polluted with right column cell');
    assert.ok(plainUpdateRight[3].endsWith('│ 🔄 1'), 'Second right cell continues cleanly on row after plugin-update');

    // 4. Right column explicit 'n' spacer skips row 0 and starts right cells on row 1
    const spacedRightLines = renderStatusLine(
      ['model-name', 'n', 'git-branch', 'n', 'memory-usage'],
      emojiDictR30,
      80,
      'Gemini 3.1 Pro',
      undefined,
      'emoji',
      [],
      ['n', 'pending-input', 'background-tasks', 'n'],
      90
    );
    assert.strictEqual(spacedRightLines.length, 3);
    assert.ok(!stripAnsi(spacedRightLines[0]).includes('📥'), 'Row 0 skipped by leading n spacer in rightItems');
    assert.ok(stripAnsi(spacedRightLines[1]).endsWith('│ 📥 2'), 'Row 1 receives first right cell');
    assert.ok(stripAnsi(spacedRightLines[2]).endsWith('│ 🔄 1'), 'Row 2 receives second right cell');

    // 5. Right-only layout (empty left items) renders right column without fallback
    const rightOnlyLines = renderStatusLine([], emojiDictR30, 80, 'Fallback-RightOnly', undefined, 'emoji', [], ['pending-input', 'artifacts'], 80);
    assert.strictEqual(rightOnlyLines.length, 2);
    assert.ok(!stripAnsi(rightOnlyLines[0]).includes('? for shortcuts'), 'Right-only layout must not trigger shortcuts fallback');
    assert.strictEqual(getDisplayWidth(stripAnsi(rightOnlyLines[0])), 80);
    assert.ok(stripAnsi(rightOnlyLines[0]).endsWith('│ 📥 2'));
    assert.ok(stripAnsi(rightOnlyLines[1]).endsWith('│ 📄 4'));

    // 6. Oversized single left line skips right cell collision instead of overflowing terminal width
    const oversizedDict = {
      ...emojiDictR30,
      'project-full-path': `📍 ${'a'.repeat(75)}`
    };
    const collisionLines = renderStatusLine(
      ['project-full-path', 'n', 'memory-usage'],
      oversizedDict,
      80,
      'Gemini 3.1 Pro',
      undefined,
      'emoji',
      [],
      ['pending-input'],
      80
    );
    assert.strictEqual(collisionLines.length, 2);
    assert.ok(!stripAnsi(collisionLines[0]).includes('📥'), 'Oversized left row must not collide with right cell');
    assert.ok(stripAnsi(collisionLines[1]).endsWith('│ 📥 2'), 'Right cell must flow cleanly to next fitting row');

    // 7. Ultra-narrow terminal graceful fallback stacks right items inline below left
    const textDictR30 = buildI18nDict('zh-cn', mockMetricsR21, 'text');
    const narrowFallback = renderStatusLine(
      ['model-name'],
      textDictR30,
      30,
      'Gemini 3.1 Pro',
      undefined,
      'text',
      [],
      ['pending-input', 'background-tasks'],
      30
    );
    assert.ok(narrowFallback.length >= 2, 'Ultra-narrow terminal must degrade gracefully by stacking right items below');
    assert.strictEqual(stripAnsi(narrowFallback[0]), '模型: Gemini 3.1 Pro', 'Narrow fallback row 0 must render left-only without crushed right column');
    assert.ok(narrowFallback.slice(1).map(stripAnsi).join('\n').includes('待处理输入: 2'));
    assert.ok(narrowFallback.slice(1).map(stripAnsi).join('\n').includes('后台任务: 1'));

    // 8. Adjacent bar pair merges cleanly inside buildRightColumnCells (including cache-hit-total & nf)
    const mergedRightCells = buildRightColumnCells(['quota', 'quota-bar'], emojiDictR30, undefined, 'emoji');
    assert.strictEqual(mergedRightCells.length, 1);
    assert.strictEqual(stripAnsi(mergedRightCells[0]), '🔋 100% [██████████]');
    const mergedTotalNf = buildRightColumnCells(['cache-hit-total', 'cache-hit-total-bar'], nfDictR30, undefined, 'nf');
    assert.strictEqual(mergedTotalNf.length, 1);
    assert.strictEqual(stripAnsi(mergedTotalNf[0]), `${NERD_FONT_MAP['cache-hit-total']}  80.0% [████████░░]`);
    const splitTotalNfConflict = buildRightColumnCells(
      ['cache-hit-total', 'cache-hit-total-bar'],
      nfMixedDict,
      { 'cache-hit-total': 'nf', 'cache-hit-total-bar': 'text' },
      'text'
    );
    assert.strictEqual(splitTotalNfConflict.length, 2, 'Style conflict on right-side cache-hit-total pair must split cells');

    // 9. E2E statusline-quota.mjs with rightItems activates counter probes and renders side-by-side
    const homeR30 = makeTempHome({}, {
      ui: {
        language: 'zh-cn',
        footer: {
          labelStyle: 'text',
          items: ['model-name', 'n', 'git-branch', 'n', 'memory-usage', 'n', 'cli-version'],
          rightItems: ['pending-input', 'background-tasks', 'subagents', 'artifacts'],
          itemStyles: {
            'model-name': 'emoji',
            'git-branch': 'emoji',
            'memory-usage': 'emoji',
            'cli-version': 'emoji',
            'pending-input': 'emoji',
            'background-tasks': 'emoji',
            'subagents': 'emoji',
            'artifacts': 'emoji'
          }
        }
      }
    });
    try {
      const resR30 = await runStatusline({
        model: { display_name: 'Gemini 4 Neon (XHigh)' },
        vcs: { type: 'git', branch: 'feat/right-col', dirty: false },
        version: '1.5.22',
        pending_input_count: 2,
        task_count: 3,
        subagents: [{ name: 'r1', status: 'running' }],
        artifact_count: 4,
        terminal_width: 140
      }, homeR30);
      assert.strictEqual(resR30.code, 0, `R30 E2E failed: ${resR30.stderr}`);
      const e2eLines = stripAnsi(resR30.stdout).replace(/\r\n/g, '\n').trimEnd().split('\n');
      assert.strictEqual(e2eLines.length, 4, `Expected 4 E2E lines, got ${e2eLines.length}:\n${e2eLines.join('\n')}`);
      assert.ok(e2eLines[0].includes('🤖 Gemini 4 Neon (XHigh)') && e2eLines[0].endsWith('│ 📥 2'), `Line 0 mismatch: ${e2eLines[0]}`);
      assert.ok(e2eLines[1].includes('🔀 feat/right-col') && e2eLines[1].endsWith('│ 🔄 3'), `Line 1 mismatch: ${e2eLines[1]}`);
      assert.ok(e2eLines[2].includes('💾 ') && e2eLines[2].endsWith('│ 👥 1'), `Line 2 mismatch: ${e2eLines[2]}`);
      assert.ok(e2eLines[3].includes('🚀 v1.5.22') && e2eLines[3].endsWith('│ 📄 4'), `Line 3 mismatch: ${e2eLines[3]}`);
      const e2eCols = e2eLines.map(l => getDisplayWidth(l.slice(0, l.lastIndexOf('│'))));
      assert.strictEqual(new Set(e2eCols).size, 1, `All 4 E2E right-column dividers must align at same column, got: ${JSON.stringify(e2eCols)}`);
      assert.strictEqual(getDisplayWidth(e2eLines[0]), 134, '140-col terminal rightEdgeWidth must align to 134 cols');

      // 10. E2E narrow window resize AFTER wide window cached (140 -> 45 cols):
      // Horizontal lines must wrap and right column items must degrade below instead of disappearing!
      const homeR30Narrow = makeTempHome({}, {
        ui: {
          language: 'zh-cn',
          footer: {
            labelStyle: 'text',
            items: ['model-name', 'agent-profile', 'agent-state', 'mode', 'n', 'memory-usage', 'cli-version'],
            rightItems: ['pending-input', 'background-tasks', 'subagents', 'artifacts', 'account-email'],
            itemStyles: {
              'model-name': 'emoji',
              'agent-profile': 'emoji',
              'agent-state': 'emoji',
              'mode': 'emoji',
              'memory-usage': 'emoji',
              'cli-version': 'emoji',
              'pending-input': 'emoji',
              'background-tasks': 'emoji',
              'subagents': 'emoji',
              'artifacts': 'emoji',
              'account-email': 'emoji'
            }
          }
        }
      });
      try {
        // First run wide (150 cols) to populate account_meta_cache.json with terminalWidth: 150
        await runStatusline({
          model: { display_name: 'Gemini 4 Neon (XHigh)' },
          email: 'dev@example.com',
          version: '1.5.22',
          pending_input_count: 2,
          task_count: 3,
          subagents: [{ name: 'r1', status: 'running' }],
          artifact_count: 4,
          terminal_width: 150
        }, homeR30Narrow);

        // Now shrink window to ultra-narrow 42 cols!
        const resNarrow = await runStatusline({
          model: { display_name: 'Gemini 4 Neon (XHigh)' },
          email: 'dev@example.com',
          version: '1.5.22',
          pending_input_count: 2,
          task_count: 3,
          subagents: [{ name: 'r1', status: 'running' }],
          artifact_count: 4,
          terminal_width: 42
        }, homeR30Narrow);
        assert.strictEqual(resNarrow.code, 0, `R30 Narrow E2E failed: ${resNarrow.stderr}`);
        const narrowPlain = stripAnsi(resNarrow.stdout).replace(/\r\n/g, '\n').trimEnd();
        const narrowLines = narrowPlain.split('\n');
        assert.ok(narrowLines.length >= 4, `Narrow 42-col terminal must wrap left rows and stack right items below, got ${narrowLines.length} lines:\n${narrowPlain}`);
        for (const nl of narrowLines) {
          assert.ok(getDisplayWidth(nl) <= 42, `Every line in 42-col narrow terminal must stay <= 42 cols (got ${getDisplayWidth(nl)}): ${nl}`);
        }
        assert.ok(narrowPlain.includes('📥 2'), 'Right item pending-input must remain visible in narrow fallback');
        assert.ok(narrowPlain.includes('🔄 3'), 'Right item background-tasks must remain visible in narrow fallback');
        assert.ok(narrowPlain.includes('👥 1'), 'Right item subagents must remain visible in narrow fallback');
        assert.ok(narrowPlain.includes('📄 4'), 'Right item artifacts must remain visible in narrow fallback');
        assert.ok(narrowPlain.includes('📧 dev@example.com'), 'Right item account-email must remain visible in narrow fallback');
      } finally {
        try { rmSync(homeR30Narrow, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
      }

      // 11. E2E right-only cache-hit-total with nf style activates needsCacheHitTotal across turns
      const homeR30CacheNf = makeTempHome({}, {
        ui: {
          language: 'us',
          footer: {
            labelStyle: 'text',
            items: ['model-name'],
            rightItems: ['cache-hit-total', 'cache-hit-total-bar'],
            itemStyles: {
              'cache-hit-total': 'nf',
              'cache-hit-total-bar': 'nf'
            }
          }
        }
      });
      try {
        const resT1 = await runStatusline({
          conversation_id: 'r30-right-total-nf',
          model: { display_name: 'Gemini 4 Neon' },
          context_window: { context_window_size: 1000000, current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 } },
          terminal_width: 140
        }, homeR30CacheNf);
        assert.strictEqual(resT1.code, 0, resT1.stderr);
        const lineT1 = stripAnsi(resT1.stdout).trimEnd();
        assert.ok(lineT1.endsWith(`│ ${NERD_FONT_MAP['cache-hit-total']}  90.0% [█████████░]`), lineT1);

        const resT2 = await runStatusline({
          conversation_id: 'r30-right-total-nf',
          model: { display_name: 'Gemini 4 Neon' },
          context_window: { context_window_size: 1000000, current_usage: { input_tokens: 500, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } },
          terminal_width: 140
        }, homeR30CacheNf);
        assert.strictEqual(resT2.code, 0, resT2.stderr);
        const lineT2 = stripAnsi(resT2.stdout).trimEnd();
        assert.ok(lineT2.endsWith(`│ ${NERD_FONT_MAP['cache-hit-total']}  70.0% [███████░░░]`), lineT2);
      } finally {
        try { rmSync(homeR30CacheNf, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
      }

      console.log("✅ R30 right-aligned vertical column tests passed!");
    } finally {
      try { rmSync(homeR30, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

  console.log("\n🎉 All render-and-i18n.test.mjs (R8, R16-R30) tests passed successfully!");
});

test('sandbox-status uses binary GREEN/RED colors and localized on/off text across 4 locales and 3 styles', () => {
  assert.strictEqual(getSandboxColor(true), GREEN);
  assert.strictEqual(getSandboxColor(false), RED);
  assert.strictEqual(getSandboxColor(undefined), RED);
  assert.notStrictEqual(getSandboxColor(true), YELLOW);
  assert.notStrictEqual(getSandboxColor(false), YELLOW);

  const expected = {
    'zh-tw': { label: '沙盒狀態:', on: '啟用', off: '關閉' },
    'zh-cn': { label: '沙箱状态:', on: '启用', off: '关闭' },
    'us': { label: 'Sandbox:', on: 'on', off: 'off' },
    'jp': { label: 'サンドボックス:', on: 'オン', off: 'オフ' }
  };

  for (const [lang, exp] of Object.entries(expected)) {
    const onMetrics = { ...dummyMetrics, sandboxEnabled: true, sandboxStatusVal: exp.on };
    const offMetrics = { ...dummyMetrics, sandboxEnabled: false, sandboxStatusVal: exp.off };

    const textOn = buildI18nDict(lang, onMetrics, 'text')['sandbox-status'];
    const textOff = buildI18nDict(lang, offMetrics, 'text')['sandbox-status'];
    assert.ok(textOn.includes(GREEN) && !textOn.includes(YELLOW), `[${lang}] text on must use GREEN`);
    assert.ok(textOff.includes(RED) && !textOff.includes(YELLOW), `[${lang}] text off must use RED`);
    assert.strictEqual(stripAnsi(textOn), `${exp.label} ${exp.on}`);
    assert.strictEqual(stripAnsi(textOff), `${exp.label} ${exp.off}`);

    const emojiOn = buildI18nDict(lang, onMetrics, 'emoji')['sandbox-status'];
    const emojiOff = buildI18nDict(lang, offMetrics, 'emoji')['sandbox-status'];
    assert.ok(emojiOn.includes(GREEN), `[${lang}] emoji on must use GREEN`);
    assert.ok(emojiOff.includes(RED), `[${lang}] emoji off must use RED`);
    assert.strictEqual(stripAnsi(emojiOn), `${EMOJI_MAP['sandbox-status']} ${exp.on}`);
    assert.strictEqual(stripAnsi(emojiOff), `${EMOJI_MAP['sandbox-status']} ${exp.off}`);

    const nfOn = buildI18nDict(lang, onMetrics, 'nf')['sandbox-status'];
    const nfOff = buildI18nDict(lang, offMetrics, 'nf')['sandbox-status'];
    assert.ok(nfOn.includes(GREEN), `[${lang}] nf on must use GREEN`);
    assert.ok(nfOff.includes(RED), `[${lang}] nf off must use RED`);
    assert.strictEqual(stripAnsi(nfOn), `${NERD_FONT_MAP['sandbox-status']}  ${exp.on}`);
    assert.strictEqual(stripAnsi(nfOff), `${NERD_FONT_MAP['sandbox-status']}  ${exp.off}`);
  }
});
