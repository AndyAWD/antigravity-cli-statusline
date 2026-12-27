import { writeFileSync, readFileSync, mkdirSync, rmSync, mkdtempSync, symlinkSync, copyFileSync } from 'fs';
import { join } from 'path';
import os from 'os';
import http from 'http';
import { spawn } from 'child_process';
import assert from 'assert';
import {
  formatAbsoluteResetTime,
  renderBarGraph,
  buildI18nDict,
  preprocessAdjacentItems,
  renderStatusLine,
  stripAnsi,
  parseMetaQuota,
  mergeQuotaBuckets,
  formatResetTime,
  STEP_UP_INTERMEDIATE_THRESHOLD,
  parseCeilingValue,
  extractModelCandidateKeys,
  computeSteppedCeiling,
  calculateContextUsageAsync,
  extractMetricsAsync,
  triggerQuotaUpdateIfNeededAsync
} from '../statusline-quota.mjs';
import { manageAccountMetaCacheAsync } from '../lib/collectors/account.mjs';
import {
  normalizeUsageSnapshot,
  extractMetaCurrentUsage,
  computeCacheHitRatePure,
  isAlignedUsedPctCliVersion,
  inferCeilingFromAlignedUsedPct,
  readFallbackPluginModelLimitsAsync,
  resolveContextMetricsPure
} from '../lib/collectors/context.mjs';
import {
  EXPIRED_RESET_GRACE_MS,
  mergeMetaQuotaBuckets,
  normalizeResolvedQuotaEntry,
  resolveModelQuota,
  resolveQuotaPool,
  resolveWeeklyQuota
} from '../lib/collectors/quota.mjs';
import { readLatestTranscriptUsageAsync } from '../lib/collectors/runtime-model.mjs';
import {
  runStatusline,
  makeTempHome,
  withHomeEnv,
  SCRIPT_PATH,
  FETCH_SCRIPT_PATH,
  SCRIPTS_DIR,
  copyDirRecursiveSync,
  BLUE_BOLD,
  GREEN_BOLD,
  YELLOW,
  WHITE,
  RESET
} from './helpers.mjs';

async function main() {
  console.log("=== Running quota-and-context.test.mjs (R1-R7, R9-R15, R28-R33, R35-R40) ===");

  let testsPassed = true;

  try {
    // ----------------------------------------------------
    // Test Case R1: Weekly countdown renders
    // Justification: Verifies that weekly reset countdown displays in BLUE+BOLD for a Gemini model.
    // ----------------------------------------------------
    console.log("\n[Test R1] Verifying weekly countdown rendering...");
    const mockCacheR1 = {
      weekly: {
        gemini: {
          remaining_percentage: 90.07,
          reset_time: new Date(Date.now() + ((4 * 24 + 11) * 3600 - 30) * 1000).toISOString(),
          refreshes_in: '4d 11h'
        }
      },
      updatedAt: Date.now()
    };
    const settingsR1 = {
      ui: {
        language: "us",
        footer: {
          items: ["quota-weekly-countdown"]
        }
      }
    };
    const metaR1 = {
      model: { display_name: "Gemini 1.5 Pro" },
      terminal_width: 120
    };

    const homeR1 = makeTempHome(mockCacheR1, settingsR1);
    try {
      const resR1 = await runStatusline(metaR1, homeR1);
      console.log("R1 Output:", JSON.stringify(resR1.stdout));

      const expectedR1 = `${WHITE}7-day Reset:${RESET} ${BLUE_BOLD}4d 11h${RESET}`;
      if (resR1.code === 0 && resR1.stdout.includes(expectedR1)) {
        console.log("✅ R1 passed!");
      } else {
        console.error(`❌ R1 failed! Expected output to contain: ${JSON.stringify(expectedR1)}`);
        testsPassed = false;
      }
    } finally {
      try { rmSync(homeR1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R2: Weekly % color tier
    // Justification: Verifies color tier mapping for new weekly quota (90% -> BLUE+BOLD).
    // ----------------------------------------------------
    console.log("\n[Test R2] Verifying weekly quota % color tier...");
    const mockCacheR2 = {
      weekly: {
        gemini: {
          remaining_percentage: 90.07,
          reset_time: new Date(Date.now() + 4 * 24 * 3600 * 1000).toISOString(),
          refreshes_in: '4d 11h'
        }
      },
      updatedAt: Date.now()
    };
    const settingsR2 = {
      ui: {
        language: "us",
        footer: {
          items: ["quota-weekly"]
        }
      }
    };
    const metaR2 = {
      model: { display_name: "Gemini 1.5 Pro" },
      terminal_width: 120
    };

    const homeR2 = makeTempHome(mockCacheR2, settingsR2);
    try {
      const resR2 = await runStatusline(metaR2, homeR2);
      console.log("R2 Output:", JSON.stringify(resR2.stdout));

      const expectedR2 = `${WHITE}7-day Available:${RESET} ${BLUE_BOLD}90%${RESET}`;
      if (resR2.code === 0 && resR2.stdout.includes(expectedR2)) {
        console.log("✅ R2 passed!");
      } else {
        console.error(`❌ R2 failed! Expected output to contain: ${JSON.stringify(expectedR2)}`);
        testsPassed = false;
      }
    } finally {
      try { rmSync(homeR2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R3: Pool mapping (Claude -> 3p)
    // Justification: Exercises family -> pool resolver (Claude/GPT model maps to '3p' weekly bucket).
    // ----------------------------------------------------
    console.log("\n[Test R3] Verifying pool mapping (Claude -> 3p)...");
    const mockCacheR3 = {
      weekly: {
        '3p': {
          remaining_percentage: 60.5,
          reset_time: new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString(),
          refreshes_in: '6d 15h'
        }
      },
      updatedAt: Date.now()
    };
    const settingsR3 = {
      ui: {
        language: "us",
        footer: {
          items: ["quota-weekly"]
        }
      }
    };
    const metaR3 = {
      model: { display_name: "Claude 3.5 Sonnet" },
      terminal_width: 120
    };

    const homeR3 = makeTempHome(mockCacheR3, settingsR3);
    try {
      const resR3 = await runStatusline(metaR3, homeR3);
      console.log("R3 Output:", JSON.stringify(resR3.stdout));

      const expectedR3 = `${WHITE}7-day Available:${RESET} ${GREEN_BOLD}61%${RESET}`;
      if (resR3.code === 0 && resR3.stdout.includes(expectedR3)) {
        console.log("✅ R3 passed!");
      } else {
        console.error(`❌ R3 failed! Expected output to contain: ${JSON.stringify(expectedR3)}`);
        testsPassed = false;
      }
    } finally {
      try { rmSync(homeR3, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R4: Graceful fallback
    // Justification: Verifies missing-data degradation (no weekly key returns N/A without crash).
    // ----------------------------------------------------
    console.log("\n[Test R4] Verifying graceful fallback...");
    const mockCacheR4 = {
      updatedAt: Date.now()
    };
    const settingsR4 = {
      ui: {
        language: "us",
        footer: {
          items: ["quota-weekly-countdown"]
        }
      }
    };
    const metaR4 = {
      model: { display_name: "Gemini 1.5 Pro" },
      terminal_width: 120
    };

    const homeR4 = makeTempHome(mockCacheR4, settingsR4);
    try {
      const resR4 = await runStatusline(metaR4, homeR4);
      console.log("R4 Output:", JSON.stringify(resR4.stdout));

      const expectedR4 = `${WHITE}7-day Reset:${RESET} ${BLUE_BOLD}N/A${RESET}`;
      if (resR4.code === 0 && resR4.stdout.includes(expectedR4)) {
        console.log("✅ R4 passed!");
      } else {
        console.error(`❌ R4 failed! Expected output to contain: ${JSON.stringify(expectedR4)}`);
        testsPassed = false;
      }
    } finally {
      try { rmSync(homeR4, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R5: Hourly Available uses shortTerm 5h quota
    // Justification: Verifies that Hourly Available prefers shortTerm 5h quota (32% / 2h 2m) over weekly bottleneck model quota (4.7% / 1h 20m).
    // ----------------------------------------------------
    console.log("\n[Test R5] Verifying shortTerm 5h quota priority for Hourly Available...");
    const mockCacheR5 = {
      models: {
        gemini36flashhigh: {
          remaining_percentage: 4.67,
          reset_time: new Date(Date.now() + (80 * 60 - 30) * 1000).toISOString(),
          refreshes_in: '1h 20m'
        }
      },
      shortTerm: {
        gemini: {
          remaining_percentage: 31.8,
          reset_time: new Date(Date.now() + (122 * 60 - 30) * 1000).toISOString(),
          refreshes_in: '2h 2m'
        }
      },
      updatedAt: Date.now()
    };
    const settingsR5 = {
      ui: {
        language: "us",
        footer: {
          items: ["quota", "quota-reset-countdown"]
        }
      }
    };
    const metaR5 = {
      model: { display_name: "Gemini 3.6 Flash (High)" },
      terminal_width: 120
    };

    const homeR5 = makeTempHome(mockCacheR5, settingsR5);
    try {
      const resR5 = await runStatusline(metaR5, homeR5);
      console.log("R5 Output:", JSON.stringify(resR5.stdout));

      const expectedR5Quota = `${WHITE}5-hr Available:${RESET} ${YELLOW}\x1b[1m32%${RESET}`;
      const expectedR5Reset = `${WHITE}5-hr Reset:${RESET} ${BLUE_BOLD}2h 2m${RESET}`;
      if (resR5.code === 0 && resR5.stdout.includes(expectedR5Quota) && resR5.stdout.includes(expectedR5Reset)) {
        console.log("✅ R5 passed!");
      } else {
        console.error(`❌ R5 failed! Expected output to contain 32% and 2h 2m.`);
        testsPassed = false;
      }
    } finally {
      try { rmSync(homeR5, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R6: Direct meta.quota integration (Native CLI quota, zero disk dependency)
    // ----------------------------------------------------
    console.log("\n[Test R6] Verifying native meta.quota rendering and persistence...");
    const settingsR6 = {
      ui: {
        language: "us",
        footer: {
          items: ["quota", "quota-reset-countdown", "quota-weekly", "quota-weekly-countdown"]
        }
      }
    };
    const metaR6 = {
      model: { display_name: "Gemini 3.8 Flash (High)" },
      quota: {
        "gemini-5h": {
          remaining_fraction: 0.75,
          reset_in_seconds: 7200
        },
        "gemini-weekly": {
          remaining_fraction: 0.82,
          reset_in_seconds: 360000
        }
      },
      plan_tier: "Google AI Pro",
      email: "test@example.com",
      terminal_width: 160
    };

    const homeR6 = makeTempHome({}, settingsR6);
    try {
      const resR6 = await runStatusline(metaR6, homeR6);
      console.log("R6 Output:", JSON.stringify(resR6.stdout));

      const expectedR6Hourly = `${WHITE}5-hr Available:${RESET} ${BLUE_BOLD}75%${RESET}`;
      const expectedR6HourlyReset = `${WHITE}5-hr Reset:${RESET} ${BLUE_BOLD}2h${RESET}`;
      const expectedR6Weekly = `${WHITE}7-day Available:${RESET} ${BLUE_BOLD}82%${RESET}`;
      const expectedR6WeeklyReset = `${WHITE}7-day Reset:${RESET} ${BLUE_BOLD}4d 4h${RESET}`;

      if (resR6.code === 0 && 
          resR6.stdout.includes(expectedR6Hourly) && 
          resR6.stdout.includes(expectedR6HourlyReset) &&
          resR6.stdout.includes(expectedR6Weekly) &&
          resR6.stdout.includes(expectedR6WeeklyReset)) {
        console.log("✅ R6 passed!");
      } else {
        console.error(`❌ R6 failed! Output did not contain expected values.`);
        testsPassed = false;
      }
    } finally {
      try { rmSync(homeR6, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R7: Symbolic link execution regression test
    // ----------------------------------------------------
    console.log("\n[Test R7] Verifying execution when invoked via symbolic link...");
    const homeR7 = makeTempHome({}, settingsR6);
    const symlinkPath = join(homeR7, 'symlink-statusline.mjs');
    let symlinkTested = false;
    try {
      try {
        symlinkSync(SCRIPT_PATH, symlinkPath, 'file');
        symlinkTested = true;
      } catch (symlinkErr) {
        console.log(`⚠️ Symlinks not permitted in this environment (${symlinkErr.code || symlinkErr.message}), skipping R7 symlink invocation.`);
      }

      if (symlinkTested) {
        const resR7 = await runStatusline(metaR6, homeR7, symlinkPath);
        if (resR7.code === 0 && resR7.stdout && resR7.stdout.trim().length > 0) {
          console.log("✅ R7 passed! (Symbolic link executed statusline successfully)");
        } else {
          console.error(`❌ R7 failed! Statusline returned 0 bytes or failed when invoked via symbolic link. Code: ${resR7.code}, Output: ${JSON.stringify(resR7.stdout)}`);
          testsPassed = false;
        }
      }
    } finally {
      try { rmSync(homeR7, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }


    // R9 用之 R8 共用夾具（模擬快取與 meta，拆檔後於此重新宣告）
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

    // ----------------------------------------------------
    // Test Case R9: Case-insensitive & complex language code normalization (zh-CN, cn & 简体中文 (zh-cn))
    // Justification: Verifies that 'zh-CN', 'cn', and full label '简体中文 (zh-cn)' are properly normalized to 'zh-cn' and render Simplified Chinese instead of falling back to zh-tw.
    // ----------------------------------------------------
    console.log("\n[Test R9] Verifying case-insensitive & label language normalization (zh-CN, cn, 简体中文 (zh-cn))...");
    const langVariants = ["zh-CN", "cn", "简体中文 (zh-cn)"];
    for (const testLang of langVariants) {
      const settingsVar = {
        ui: {
          language: testLang,
          footer: {
            items: ["quota", "context-used", "memory-usage", "vcs-dirty", "sandbox-status", "agent-profile"]
          }
        }
      };
      const homeVar = makeTempHome(mockCacheR8, settingsVar);
      try {
        const resVar = await runStatusline(metaR8, homeVar);
        console.log(`R9 (${testLang}) Output:`, JSON.stringify(resVar.stdout));

        const hasZhCnQuota = resVar.stdout.includes("五小时可用:");
        const hasZhCnCtx = resVar.stdout.includes("上下文用量:");
        const hasZhCnMem = resVar.stdout.includes("内存:");
        const hasZhCnClean = resVar.stdout.includes("无变更");
        const hasZhCnSandbox = resVar.stdout.includes("关闭");
        const hasZhCnProfile = resVar.stdout.includes("代理角色:") && resVar.stdout.includes("Default");

        if (resVar.code === 0 && hasZhCnQuota && hasZhCnCtx && hasZhCnMem && hasZhCnClean && hasZhCnSandbox && hasZhCnProfile) {
          console.log(`✅ R9 passed for "${testLang}"! (Properly normalized to Simplified Chinese zh-cn)`);
        } else {
          console.error(`❌ R9 failed for "${testLang}"! Did not render Simplified Chinese. Output: ${JSON.stringify(resVar.stdout)}`);
          testsPassed = false;
        }
      } finally {
        try { rmSync(homeVar, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
      }
    }

    // ----------------------------------------------------
    // Test Case R10: formatAbsoluteResetTime verification
    // ----------------------------------------------------
    console.log("\n[Test R10] Verifying formatAbsoluteResetTime (smart, 12h, 24h, custom)...");
    const refDate = new Date(2026, 9, 13, 10, 0, 0);
    const sameDayIso = new Date(2026, 9, 13, 15, 30, 0).toISOString();
    const nextDayIso = new Date(2026, 9, 20, 11, 45, 0).toISOString();
    const morningIso = new Date(2026, 9, 13, 9, 5, 0).toISOString();

    assert.strictEqual(formatAbsoluteResetTime(sameDayIso, 'smart', refDate), '15:30');
    assert.strictEqual(formatAbsoluteResetTime(sameDayIso, 'auto', refDate), '15:30');
    assert.strictEqual(formatAbsoluteResetTime(nextDayIso, 'smart', refDate), '2026/10/20 11:45');
    assert.strictEqual(formatAbsoluteResetTime(sameDayIso, 'yyyy/MM/dd HH:mm', refDate), '2026/10/13 15:30');
    assert.strictEqual(formatAbsoluteResetTime(sameDayIso, 'yyyy-MM-dd HH:mm', refDate), '2026/10/13 15:30');
    assert.strictEqual(formatAbsoluteResetTime(sameDayIso, 'full', refDate), '2026/10/13 15:30');
    assert.strictEqual(formatAbsoluteResetTime(sameDayIso, '12h', refDate), '03:30 PM');
    assert.strictEqual(formatAbsoluteResetTime(morningIso, '12h', refDate), '09:05 AM');
    assert.strictEqual(formatAbsoluteResetTime(nextDayIso, '24h', refDate), '11:45');
    assert.strictEqual(formatAbsoluteResetTime('', 'smart'), '');
    assert.strictEqual(formatAbsoluteResetTime(null, 'smart'), '');
    assert.strictEqual(formatAbsoluteResetTime('invalid-date', 'smart'), '');
    assert.strictEqual(formatAbsoluteResetTime(sameDayIso, 'smart', null), formatAbsoluteResetTime(sameDayIso, 'smart', new Date()));
    console.log("✅ R10 passed! (formatAbsoluteResetTime formatted all cases accurately)");

    // ----------------------------------------------------
    // Test Case R11: renderBarGraph verification
    // ----------------------------------------------------
    console.log("\n[Test R11] Verifying renderBarGraph (0%, 50%, 88%, 100%, lengths, colors)...");
    assert.strictEqual(stripAnsi(renderBarGraph(0, 10)), '[░░░░░░░░░░]');
    assert.strictEqual(stripAnsi(renderBarGraph(50, 10)), '[█████░░░░░]');
    assert.strictEqual(stripAnsi(renderBarGraph(88, 10)), '[████████░░]');
    assert.strictEqual(stripAnsi(renderBarGraph("88%", 10)), '[████████░░]');
    assert.strictEqual(stripAnsi(renderBarGraph(100, 10)), '[██████████]');
    assert.strictEqual(stripAnsi(renderBarGraph(-10, 10)), '[░░░░░░░░░░]');
    assert.strictEqual(stripAnsi(renderBarGraph(150, 10)), '[██████████]');
    assert.strictEqual(stripAnsi(renderBarGraph(NaN, 10)), '[░░░░░░░░░░]');
    assert.strictEqual(stripAnsi(renderBarGraph(50, 6)), '[███░░░]');
    assert.strictEqual(stripAnsi(renderBarGraph(50, 0)), '[█████░░░░░]'); // 0 defaults to 10
    assert.strictEqual(stripAnsi(renderBarGraph(50, 100)), '[' + '█'.repeat(25) + '░'.repeat(25) + ']'); // capped at 50

    const coloredBar = renderBarGraph(80, 10, '\x1b[38;2;87;202;255m');
    assert.ok(coloredBar.includes('\x1b[38;2;87;202;255m████████\x1b[0m░░'));

    const invertedLow = renderBarGraph(20, 10, '', true);
    assert.ok(invertedLow.includes('\x1b[38;2;87;202;255m██\x1b[0m░░░░░░░░'));
    const invertedHigh = renderBarGraph(90, 10, '', true);
    assert.ok(invertedHigh.includes('\x1b[38;2;255;125;175m█████████\x1b[0m░'));
    console.log("✅ R11 passed! (renderBarGraph rendered block graphics and colors accurately)");

    // ----------------------------------------------------
    // Test Case R12: 4-language i18n dictionary completeness for 6 new metrics
    // ----------------------------------------------------
    console.log("\n[Test R12] Verifying buildI18nDict for 6 new metrics and merged items in all 4 languages...");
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
      sandboxAllowNet: false,
      sandboxStatusVal: 'off',
      cliVersion: 'v1.7.0',
      pluginVersion: 'v1.11.4',
      conversationIdShort: '12345678',
      agentProfileName: 'Default'
    };

    const newMetricKeys = [
      'quota-reset-time', 'quota-weekly-reset-time',
      'quota-bar', 'quota-weekly-bar',
      'context-used-bar', 'token-count-bar',
      'quota+bar', 'context-used+bar', 'quota-weekly+bar', 'token-count+bar',
      'plugin-version'
    ];

    for (const testLang of ['zh-tw', 'zh-cn', 'us', 'jp']) {
      const dict = buildI18nDict(testLang, dummyMetrics);
      for (const k of newMetricKeys) {
        assert.ok(dict[k], `Language ${testLang} must define metric "${k}"`);
        assert.ok(typeof dict[k] === 'string' && dict[k].length > 0, `Metric "${k}" in ${testLang} must not be empty`);
      }
    }
    console.log("✅ R12 passed! (All 4 languages define all 6 new metrics and 4 merged items)");

    // ----------------------------------------------------
    // Test Case R13: Adjacent auto-merge preprocessor verification
    // ----------------------------------------------------
    console.log("\n[Test R13] Verifying adjacent auto-merge preprocessor...");
    assert.deepStrictEqual(preprocessAdjacentItems(['quota', 'quota-bar']), ['quota+bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['quota-bar', 'quota']), ['quota+bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['context-used', 'context-used-bar']), ['context-used+bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['context-used-bar', 'context-used']), ['context-used+bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['quota-weekly', 'quota-weekly-bar']), ['quota-weekly+bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['quota-weekly-bar', 'quota-weekly']), ['quota-weekly+bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['token-count', 'token-count-bar']), ['token-count+bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['token-count-bar', 'token-count']), ['token-count+bar']);

    // Non-adjacent items remain unmerged
    assert.deepStrictEqual(preprocessAdjacentItems(['quota', 'model-name', 'quota-bar']), ['quota', 'model-name', 'quota-bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(['quota', 'n', 'quota-bar']), ['quota', 'n', 'quota-bar']);
    assert.deepStrictEqual(preprocessAdjacentItems(null), []);

    // renderStatusLine with merged items
    const zhTwDict = buildI18nDict('zh-tw', dummyMetrics);
    const renderedLines = renderStatusLine(['quota', 'quota-bar', 'context-used', 'context-used-bar'], zhTwDict, 200);
    const plainRendered = stripAnsi(renderedLines[0]);
    assert.ok(plainRendered.includes('五小時可用: 88% [████████░░]'), `Expected merged quota text in: ${plainRendered}`);
    assert.ok(plainRendered.includes('脈絡用量: 15.2% [█░░░░░░░░░]'), `Expected merged context text in: ${plainRendered}`);
    console.log("✅ R13 passed! (Adjacent items merged cleanly without directional constraint)");

    // ----------------------------------------------------
    // Test Case R14: Hermetic E2E execution with new metrics & auto-merge
    // ----------------------------------------------------
    console.log("\n[Test R14] Verifying hermetic E2E execution with new metrics & auto-merge...");
    const mockCacheR14 = {
      shortTerm: {
        gemini: {
          remaining_percentage: 88.0,
          reset_time: new Date(Date.now() + (190 * 60 - 30) * 1000).toISOString(),
          refreshes_in: '3h 10m'
        }
      },
      weekly: {
        gemini: {
          remaining_percentage: 90.0,
          reset_time: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
          refreshes_in: '7d'
        }
      },
      updatedAt: Date.now()
    };

    const settingsR14 = {
      ui: {
        language: "zh-tw",
        footer: {
          items: [
            "quota", "quota-bar", "quota-reset-time",
            "quota-weekly", "quota-weekly-bar", "quota-weekly-reset-time",
            "context-used", "context-used-bar",
            "token-count", "token-count-bar"
          ],
          barLength: 10,
          timeFormat: "smart"
        }
      }
    };

    const metaR14 = {
      model: { display_name: "Gemini 3.5 Flash" },
      terminal_width: 300,
      context_window: { total_input_tokens: 152000, context_window_size: 1000000, used_percentage: 15.2 }
    };

    const homeR14 = makeTempHome(mockCacheR14, settingsR14);
    try {
      const resR14 = await runStatusline(metaR14, homeR14);
      console.log("R14 Output:", JSON.stringify(resR14.stdout));
      const plainOut = stripAnsi(resR14.stdout);

      assert.strictEqual(resR14.code, 0);
      assert.ok(plainOut.includes('五小時可用: 88% [████████░░]'), 'Output must contain merged hourly quota and bar');
      assert.ok(plainOut.includes('五小時重置:'), 'Output must contain hourly reset time label');
      assert.ok(plainOut.includes('七日內可用: 90% [█████████░]'), 'Output must contain merged weekly quota and bar');
      assert.ok(plainOut.includes('七日內重置:'), 'Output must contain weekly reset time label');
      assert.ok(plainOut.includes('脈絡用量: 15.2% [█░░░░░░░░░]'), 'Output must contain merged context used and bar');
      assert.ok(plainOut.includes('權杖數:'), 'Output must contain token count');
      assert.ok(plainOut.includes('[█░░░░░░░░░]'), 'Output must contain token bar graph');
      console.log("✅ R14 passed! (Hermetic E2E execution rendered merged and new indicators perfectly)");
    } finally {
      try { rmSync(homeR14, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R15: meta.quota reset_in_seconds derivation of reset-time
    // ----------------------------------------------------
    console.log("\n[Test R15] Verifying meta.quota with reset_in_seconds derives absolute reset time...");
    const settingsR15 = {
      ui: {
        language: "us",
        footer: {
          items: ["quota-reset-time", "quota-weekly-reset-time"]
        }
      }
    };
    const metaR15 = {
      model: { display_name: "Gemini 3.8 Flash (High)" },
      quota: {
        "gemini-5h": {
          remaining_fraction: 0.8,
          reset_in_seconds: 3600
        },
        "gemini-weekly": {
          remaining_fraction: 0.9,
          reset_in_seconds: 86400
        }
      },
      terminal_width: 160
    };

    const homeR15 = makeTempHome({}, settingsR15);
    try {
      const resR15 = await runStatusline(metaR15, homeR15);
      console.log("R15 Output:", JSON.stringify(resR15.stdout));
      const plainR15 = stripAnsi(resR15.stdout);

      assert.strictEqual(resR15.code, 0);
      assert.ok(plainR15.includes('5-hr Reset Time:'), 'Must include 5h Reset Time label');
      assert.ok(!plainR15.includes('5-hr Reset Time: N/A'), '5h Reset Time must not be N/A when reset_in_seconds is provided');
      assert.ok(plainR15.includes('7-day Reset Time:'), 'Must include Weekly Reset Time label');
      assert.ok(!plainR15.includes('7-day Reset Time: N/A'), 'Weekly Reset Time must not be N/A when reset_in_seconds is provided');
      console.log("✅ R15 passed! (meta.quota reset_in_seconds derived valid absolute reset times)");
    } finally {
      try { rmSync(homeR15, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }


    // R28 共用之 R27 meta 夾具（拆檔後於此重新宣告）
    const metaR27 = {
      model: { display_name: "Gemini 3.1 Pro" },
      vcs: { type: "git", branch: "feat/pure-numbers", dirty: false },
      has_tool_confirmation: false,
      terminal_width: 140
    };

    console.log("\n[Test R28] Verifying deleted legacy quota-argon* config defense across all 4 locales...");
    const futureGeminiResetR28 = new Date(Date.now() + ((4 * 24 + 11) * 3600 - 30) * 1000).toISOString();
    const mockCacheR28 = {
      updatedAt: Date.now(),
      shortTerm: {
        gemini: {
          remaining_percentage: 82,
          reset_time: new Date(Date.now() + (3 * 3600 - 30) * 1000).toISOString(),
          refreshes_in: "3h"
        }
      },
      weekly: {
        "gemini-argon-wtu": {
          remaining_percentage: 58.93,
          reset_time: new Date(Date.now() + ((6 * 24 + 1) * 3600 - 30) * 1000).toISOString(),
          refreshes_in: "6d 1h"
        },
        "gemini": {
          remaining_percentage: 90,
          reset_time: futureGeminiResetR28,
          refreshes_in: "4d 11h"
        }
      }
    };

    // 1. Verify buildI18nDict no longer defines quota-argon* keys in any locale
    const removedArgonKeys = [
      'quota-argon', 'quota-argon-bar', 'quota-argon-countdown', 'quota-argon-reset-time', 'quota-argon+bar'
    ];
    for (const loc of ['zh-tw', 'zh-cn', 'us', 'jp']) {
      const textDict = buildI18nDict(loc, dummyMetrics, 'text');
      const emojiDict = buildI18nDict(loc, dummyMetrics, 'emoji');
      for (const k of removedArgonKeys) {
        assert.strictEqual(textDict[k], undefined, `[${loc}] text dict must not define removed key ${k}`);
        assert.strictEqual(emojiDict[k], undefined, `[${loc}] emoji dict must not define removed key ${k}`);
      }
    }

    // 2. E2E mixed legacy config: quota-argon* alongside valid quota / quota-weekly must safely skip quota-argon*
    const homeMixedArgon = makeTempHome(mockCacheR28, {
      ui: {
        language: "zh-tw",
        footer: {
          labelStyle: "text",
          items: ["quota", "quota-argon", "quota-argon-bar", "quota-weekly"]
        }
      }
    });
    try {
      const resMixed = await runStatusline(metaR27, homeMixedArgon);
      const plainMixed = stripAnsi(resMixed.stdout).trim();
      assert.strictEqual(resMixed.code, 0);
      assert.ok(plainMixed.includes("五小時可用: 82%"), `Valid 5h quota must still render, got: "${plainMixed}"`);
      assert.ok(plainMixed.includes("七日內可用: 90%"), `Valid weekly quota must still render, got: "${plainMixed}"`);
      assert.ok(!plainMixed.includes("Argon"), `Removed Argon label must not appear, got: "${plainMixed}"`);
    } finally {
      try { rmSync(homeMixedArgon, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // 3. E2E only-argon legacy config: must gracefully fall back to '? for shortcuts' instead of crashing or printing empty output
    const homeOnlyArgon = makeTempHome(mockCacheR28, {
      ui: {
        language: "zh-tw",
        footer: {
          labelStyle: "text",
          items: ["quota-argon", "quota-argon-countdown"]
        }
      }
    });
    try {
      const resOnlyArgon = await runStatusline(metaR27, homeOnlyArgon);
      const plainOnlyArgon = stripAnsi(resOnlyArgon.stdout).trim();
      assert.strictEqual(resOnlyArgon.code, 0);
      assert.ok(plainOnlyArgon.includes("? for shortcuts"), `Only-argon legacy config must fall back to '? for shortcuts', got: "${plainOnlyArgon}"`);
      assert.ok(plainOnlyArgon.includes("Gemini 3.1 Pro"), `Fallback line must include model name, got: "${plainOnlyArgon}"`);
    } finally {
      try { rmSync(homeOnlyArgon, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    console.log("✅ Test R28 passed! Deleted quota-argon* defense verified across all 4 locales and legacy configs!");

    // =========================================================================
    // Test R29: Real-time quota sync (Argon meta.quota classification, incomplete meta.quota fallback, state-transition & micro-wait)
    // =========================================================================
    console.log("\n[Test R29] Verifying Argon meta.quota classification, incomplete meta.quota fallback, and state-transition micro-wait...");

    // 1. Unit test: parseMetaQuota classifies gemini-argon-wtu into weekly['gemini-argon-wtu']
    const parsedArgonMeta = parseMetaQuota({
      quota: {
        "gemini-weekly": { remaining_fraction: 0.91, reset_in_seconds: 300000 },
        "gemini-argon-wtu": { remaining_fraction: 0.54, reset_in_seconds: 400000 }
      }
    });
    assert.ok(parsedArgonMeta, "parseMetaQuota must return non-null for weekly + argon");
    assert.ok(parsedArgonMeta.weekly["gemini-argon-wtu"], "gemini-argon-wtu must be classified under weekly");
    assert.strictEqual(Math.round(parsedArgonMeta.weekly["gemini-argon-wtu"].remaining_percentage), 54);
    assert.strictEqual(parsedArgonMeta.shortTerm["gemini-argon-wtu"], undefined, "gemini-argon-wtu must NOT pollute shortTerm");

    // 2. Unit test: mergeQuotaBuckets behavior
    const nowR29 = Date.now();
    const sameResetR29 = new Date(nowR29 + 14400 * 1000).toISOString();
    const mergedSameWindow = mergeQuotaBuckets(
      { gemini: { remaining_percentage: 68, reset_time: sameResetR29 } },
      { gemini: { remaining_percentage: 75, reset_time: sameResetR29 } },
      true
    );
    assert.strictEqual(mergedSameWindow.gemini.remaining_percentage, 68, "When freshlyFetchedFromLs=true in same window, lower percentage wins");

    const mergedResetCrossed = mergeQuotaBuckets(
      { gemini: { remaining_percentage: 12, reset_time: new Date(nowR29 - 60000).toISOString() } },
      { gemini: { remaining_percentage: 100, reset_time: new Date(nowR29 + 18000 * 1000).toISOString() } },
      true
    );
    assert.strictEqual(mergedResetCrossed.gemini.remaining_percentage, 100, "When reset_time advances by >5m, new window (100%) wins");

    // 3. E2E test: Incomplete meta.quota (only gemini-weekly, missing gemini-5h) + state transition (working -> idle) within 2s cooldown
    const settingsR29 = {
      ui: {
        language: "zh-tw",
        footer: {
          items: ["quota", "quota-weekly"]
        }
      }
    };
    const staleCacheR29 = {
      updatedAt: Date.now() - 3000, // 3 seconds ago (would have been blocked by old 30s cooldown!)
      lsUpdatedAt: Date.now() - 3000,
      lastAgentState: "working",
      lastOutputTokens: 100,
      lastTotalTokens: 1100,
      shortTerm: {
        gemini: { remaining_percentage: 88, refreshes_in: "4h" }
      },
      weekly: {
        gemini: { remaining_percentage: 95, refreshes_in: "6d" },
        "gemini-argon-wtu": { remaining_percentage: 70, refreshes_in: "5d" }
      }
    };
    const homeR29 = makeTempHome(staleCacheR29, settingsR29);
    try {
      // Deploy a mock fetch-local-quota.mjs in tempHome that writes freshly deducted quota (88% -> 62%, Argon 70% -> 51%) in 20ms
      const hooksDirR29 = join(homeR29, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR29, { recursive: true });
      const mockUpdaterPath = join(hooksDirR29, 'fetch-local-quota.mjs');
      const targetCacheFile = join(homeR29, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(mockUpdaterPath, `
import { writeFileSync, readFileSync } from 'fs';
const p = "${targetCacheFile}";
let prev = {};
try { prev = JSON.parse(readFileSync(p, 'utf8')); } catch (_) {}
const now = Date.now();
const next = {
  ...prev,
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: {
    gemini: { remaining_percentage: 62, refreshes_in: '3h 50m' }
  },
  weekly: {
    gemini: { remaining_percentage: 91, refreshes_in: '6d' },
    'gemini-argon-wtu': { remaining_percentage: 51, refreshes_in: '5d' }
  }
};
writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
`, 'utf8');

      // Simulate CLI transitioning to 'idle' with only gemini-weekly in meta.quota (missing gemini-5h)
      const metaR29 = {
        model: { display_name: "Gemini 4 Argon (Medium)" },
        agent_state: "idle",
        context_window: { total_input_tokens: 1500, total_output_tokens: 350, context_window_size: 1048576, used_percentage: 0.18 },
        quota: {
          "gemini-weekly": { remaining_fraction: 0.91, reset_in_seconds: 518400 }
        },
        terminal_width: 160
      };

      const resR29 = await runStatusline(metaR29, homeR29);
      const plainR29 = stripAnsi(resR29.stdout).trim();
      console.log("R29 Output:", plainR29);
      assert.strictEqual(resR29.code, 0);
      assert.ok(plainR29.includes("五小時可用: 62%"), `Must render freshly fetched 5h quota (62%) on the spot instead of stale 88%, got: "${plainR29}"`);
      assert.ok(plainR29.includes("七日內可用: 91%"), `Must render updated weekly quota (91%), got: "${plainR29}"`);
      console.log("✅ Test R29 passed! (Real-time quota micro-wait and incomplete meta.quota fallback verified)");
    } finally {
      try { rmSync(homeR29, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // =========================================================================
    // Test R30: Fix 100% <-> 99% jumping bug (anti-jitter for 5h, weekly, and argon quota during active conversation)
    // =========================================================================
    console.log("\n[Test R30] Verifying anti-jitter protection across 5h, weekly, and Argon quota during active conversation...");

    // 1. Unit test: mergeQuotaBuckets default preferLowerWhenSameReset=true prevents stale 100% from overwriting 99%
    const nowR30Unit = Date.now();
    const futureResetR30_5h = new Date(nowR30Unit + 17100 * 1000).toISOString();
    const futureResetR30_Weekly = new Date(nowR30Unit + 475200 * 1000).toISOString();
    const futureResetR30_Argon = new Date(nowR30Unit + 417600 * 1000).toISOString();
    const unjitteredSameWindow = mergeQuotaBuckets(
      { gemini: { remaining_percentage: 99, reset_time: futureResetR30_5h, refreshes_in: "4h 45m" } },
      { gemini: { remaining_percentage: 100, reset_time: futureResetR30_5h, refreshes_in: "4h 45m" } }
    );
    assert.strictEqual(unjitteredSameWindow.gemini.remaining_percentage, 99, "Lower percentage (99%) MUST win over stale 100% even without 3rd parameter");
    assert.strictEqual(unjitteredSameWindow.gemini.reset_time, futureResetR30_5h);

    // 2. Unit test: mergeQuotaBuckets preserves reset_time when incoming has lower percentage without reset_time
    const incomingLowerNoReset = mergeQuotaBuckets(
      { gemini: { remaining_percentage: 99, reset_time: futureResetR30_5h, refreshes_in: "4h 45m" } },
      { gemini: { remaining_percentage: 97 } }
    );
    assert.strictEqual(incomingLowerNoReset.gemini.remaining_percentage, 97, "Incoming 97% must win over existing 99%");
    assert.strictEqual(incomingLowerNoReset.gemini.reset_time, futureResetR30_5h, "reset_time must not be lost");

    // 3. Unit test: weekly and argon anti-jitter behavior
    const weeklyJitterTest = mergeQuotaBuckets(
      {
        gemini: { remaining_percentage: 93.1, reset_time: futureResetR30_Weekly },
        "gemini-argon-wtu": { remaining_percentage: 8.9, reset_time: futureResetR30_Argon }
      },
      {
        gemini: { remaining_percentage: 100, reset_time: futureResetR30_Weekly },
        "gemini-argon-wtu": { remaining_percentage: 50, reset_time: futureResetR30_Argon }
      }
    );
    assert.strictEqual(weeklyJitterTest.gemini.remaining_percentage, 93.1, "Weekly lower percentage (93.1%) must win over stale 100%");
    assert.strictEqual(weeklyJitterTest["gemini-argon-wtu"].remaining_percentage, 8.9, "Argon lower percentage (8.9%) must win over stale 50%");

    // 4. E2E test: Active conversation scenario (Conversation ID: e9caef1c reproduction)
    // Stale stdin meta.quota has 100% for 5h and weekly, but local cache has real consumed quota (99%, 93%, 8.9%)
    // Redraw during active working state within rate-limit cooldown (freshlyFetchedFromLs = false)
    const settingsR30 = {
      ui: {
        language: "zh-tw",
        footer: {
          items: ["quota", "quota-weekly"]
        }
      }
    };
    const future5h = new Date(Date.now() + 17100 * 1000).toISOString();
    const futureWeekly = new Date(Date.now() + 475200 * 1000).toISOString();
    const futureArgon = new Date(Date.now() + 417600 * 1000).toISOString();
    const cacheR30 = {
      updatedAt: Date.now() - 500, // 500ms ago (within 1500ms cooldown)
      lsUpdatedAt: Date.now() - 500,
      lastAgentState: "working",
      lastOutputTokens: 200,
      lastTotalTokens: 1500,
      shortTerm: {
        gemini: { remaining_percentage: 99, reset_time: future5h, refreshes_in: "4h 45m" }
      },
      weekly: {
        gemini: { remaining_percentage: 93, reset_time: futureWeekly, refreshes_in: "5d 12h" },
        "gemini-argon-wtu": { remaining_percentage: 8.9, reset_time: futureArgon, refreshes_in: "4d 20h" }
      }
    };
    const homeR30 = makeTempHome(cacheR30, settingsR30);
    try {
      // Step A: Active conversation frame - CLI passes stale 100% in stdin meta.quota while model is working
      const metaR30Active = {
        conversation_id: "e9caef1c-3cb2-491c-aaee-3f48807ba76a",
        model: { display_name: "Gemini 4 Argon (Medium)" },
        agent_state: "working",
        context_window: { total_input_tokens: 1300, total_output_tokens: 200, context_window_size: 1048576, used_percentage: 0.14 },
        quota: {
          "gemini-5h": { remaining_fraction: 1.0, reset_in_seconds: 17100 },
          "gemini-weekly": { remaining_fraction: 1.0, reset_in_seconds: 475200 }
        },
        terminal_width: 160
      };

      const resR30Active = await runStatusline(metaR30Active, homeR30);
      const plainR30Active = stripAnsi(resR30Active.stdout).trim();
      console.log("R30 Active Output:", plainR30Active);
      assert.strictEqual(resR30Active.code, 0);
      assert.ok(plainR30Active.includes("五小時可用: 99%"), `Must stay at 99% during conversation turn, NOT jump to 100%! Got: "${plainR30Active}"`);
      assert.ok(plainR30Active.includes("七日內可用: 93%"), `Weekly must stay at 93%, NOT jump to 100%! Got: "${plainR30Active}"`);

      // Verify the cache on disk was not poisoned with 100%
      const targetCacheFileR30 = join(homeR30, '.gemini', 'tmp', 'real_quota_cache.json');
      const diskCacheContent = JSON.parse(readFileSync(targetCacheFileR30, 'utf8'));
      assert.strictEqual(diskCacheContent.shortTerm.gemini.remaining_percentage, 99, "Disk cache shortTerm must remain 99%");
      assert.strictEqual(diskCacheContent.weekly.gemini.remaining_percentage, 93, "Disk cache weekly must remain 93%");
      assert.strictEqual(diskCacheContent.weekly["gemini-argon-wtu"].remaining_percentage, 8.9, "Disk cache Argon must remain 8.9%");

      // Step B: Conversation finishes - CLI updates to 97% and agent becomes idle
      const metaR30Finished = {
        conversation_id: "e9caef1c-3cb2-491c-aaee-3f48807ba76a",
        model: { display_name: "Gemini 4 Argon (Medium)" },
        agent_state: "idle",
        context_window: { total_input_tokens: 1300, total_output_tokens: 450, context_window_size: 1048576, used_percentage: 0.17 },
        quota: {
          "gemini-5h": { remaining_fraction: 0.97, reset_in_seconds: 17000 },
          "gemini-weekly": { remaining_fraction: 0.93, reset_in_seconds: 475100 }
        },
        terminal_width: 160
      };

      const resR30Finished = await runStatusline(metaR30Finished, homeR30);
      const plainR30Finished = stripAnsi(resR30Finished.stdout).trim();
      console.log("R30 Finished Output:", plainR30Finished);
      assert.strictEqual(resR30Finished.code, 0);
      assert.ok(plainR30Finished.includes("五小時可用: 97%"), `Must update to 97% when conversation finishes! Got: "${plainR30Finished}"`);
      assert.ok(plainR30Finished.includes("七日內可用: 93%"), `Weekly remains 93%! Got: "${plainR30Finished}"`);

      // Step C: Subsequent frame with stale meta - must STAY at 97% and never jump back
      const metaR30Followup = {
        conversation_id: "e9caef1c-3cb2-491c-aaee-3f48807ba76a",
        model: { display_name: "Gemini 4 Argon (Medium)" },
        agent_state: "idle",
        context_window: { total_input_tokens: 1300, total_output_tokens: 450, context_window_size: 1048576, used_percentage: 0.17 },
        quota: {
          "gemini-5h": { remaining_fraction: 0.99, reset_in_seconds: 16900 } // stale higher value
        },
        terminal_width: 160
      };
      const resR30Followup = await runStatusline(metaR30Followup, homeR30);
      const plainR30Followup = stripAnsi(resR30Followup.stdout).trim();
      assert.strictEqual(resR30Followup.code, 0);
      assert.ok(plainR30Followup.includes("五小時可用: 97%"), `Must stay at 97% and NEVER jump back to 99%! Got: "${plainR30Followup}"`);

      console.log("✅ Test R30 passed! Anti-jitter protection across 5h, weekly, and Argon quota verified.");
    } finally {
      try { rmSync(homeR30, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // ----------------------------------------------------
    // Test Case R31: Drift beyond 5 minutes in long conversation & expired reset window recovery
    // ----------------------------------------------------
    console.log("\n[Test R31] Verifying 6-minute dialogue drift anti-jitter and expired window recovery...");
    const nowR31 = Date.now();

    // 1. Long active dialogue: 6 minutes (360 seconds) elapsed. Stdin passes stale 100% with shifted reset_time
    const existingActiveShort = {
      gemini: { remaining_percentage: 99, reset_time: new Date(nowR31 + 17100 * 1000).toISOString() }
    };
    const incomingDrifted6Min = {
      gemini: { remaining_percentage: 100, reset_time: new Date(nowR31 + (17100 + 360) * 1000).toISOString() }
    };
    const driftedMergeRes = mergeQuotaBuckets(existingActiveShort, incomingDrifted6Min, true);
    assert.strictEqual(driftedMergeRes.gemini.remaining_percentage, 99, "Must stay at 99% after 6-minute dialogue drift (should NOT jump back to 100%!)");

    // 2. Weekly & Argon drift during long conversation (15 minutes drift)
    const existingWeekly = {
      gemini: { remaining_percentage: 93, reset_time: new Date(nowR31 + 475200 * 1000).toISOString() },
      "gemini-argon-wtu": { remaining_percentage: 8.9, reset_time: new Date(nowR31 + 417600 * 1000).toISOString() }
    };
    const incomingWeeklyDrifted = {
      gemini: { remaining_percentage: 100, reset_time: new Date(nowR31 + (475200 + 900) * 1000).toISOString() },
      "gemini-argon-wtu": { remaining_percentage: 100, reset_time: new Date(nowR31 + (417600 + 900) * 1000).toISOString() }
    };
    const weeklyDriftRes = mergeQuotaBuckets(existingWeekly, incomingWeeklyDrifted, true);
    assert.strictEqual(weeklyDriftRes.gemini.remaining_percentage, 93, "Weekly quota must remain at 93% despite 15m dialogue drift");
    assert.strictEqual(weeklyDriftRes["gemini-argon-wtu"].remaining_percentage, 8.9, "Argon quota must remain at 8.9% despite 15m dialogue drift");

    // 3. Expired quota window (reset_time was 2 minutes ago)
    const expiredOldWindow = {
      gemini: { remaining_percentage: 12, reset_time: new Date(nowR31 - 120000).toISOString() }
    };
    const freshNewWindow100 = {
      gemini: { remaining_percentage: 100, reset_time: new Date(nowR31 + 18000 * 1000).toISOString() }
    };
    const expiredRecoveryRes = mergeQuotaBuckets(expiredOldWindow, freshNewWindow100, true);
    assert.strictEqual(expiredRecoveryRes.gemini.remaining_percentage, 100, "100% fresh quota must supersede expired 12% window");

    // 4. Expired quota window when incoming lacks reset_time
    const freshNewWindowNoTimestamp = {
      gemini: { remaining_percentage: 100 }
    };
    const expiredNoTsRecoveryRes = mergeQuotaBuckets(expiredOldWindow, freshNewWindowNoTimestamp, true);
    assert.strictEqual(expiredNoTsRecoveryRes.gemini.remaining_percentage, 100, "100% fresh quota without timestamp must supersede expired 12% window");

    console.log("✅ Test R31 passed! 6-minute dialogue drift anti-jitter and expired window recovery verified.");

    // ----------------------------------------------------
    // Test Case R32: 40-minute ultra-long dialogue drift, dynamic countdown recalculation, and cache aging auto-update in main()
    // ----------------------------------------------------
    console.log("\n[Test R32] Verifying 40-minute dialogue drift, dynamic countdown recalculation, and cache aging auto-update in main()...");
    const nowR32 = Date.now();

    // 1. 40-minute dialogue drift (2400 seconds) in 5-hour quota: must stay at 99%, NOT jump back to 100%
    const existingActive40Min = {
      gemini: {
        remaining_percentage: 99,
        reset_time: new Date(nowR32 + 17100 * 1000).toISOString(),
        refreshes_in: "4h 45m"
      }
    };
    const incomingDrifted40Min = {
      gemini: {
        remaining_percentage: 100,
        reset_time: new Date(nowR32 + (17100 + 2400) * 1000).toISOString(),
        refreshes_in: "5h 25m"
      }
    };
    const drift40MinRes = mergeQuotaBuckets(existingActive40Min, incomingDrifted40Min, true);
    assert.strictEqual(drift40MinRes.gemini.remaining_percentage, 99, "Must stay at 99% after 40-minute dialogue drift (windowThresholdMs=2h protects against jumping back to 100%)");

    // 2. Genuinely new window (>2 hours advance, e.g. 2.5 hours = 9000 seconds) supersedes existing window
    const incomingNewWindow = {
      gemini: {
        remaining_percentage: 100,
        reset_time: new Date(nowR32 + (17100 + 9000) * 1000).toISOString(),
        refreshes_in: "7h 15m"
      }
    };
    const newWindowRes = mergeQuotaBuckets(existingActive40Min, incomingNewWindow, true);
    assert.strictEqual(newWindowRes.gemini.remaining_percentage, 100, "Genuine new cycle (>2h advance) must supersede old window with 100%");

    // 3. Dynamic countdown recalculation: refreshes_in must be dynamically computed from reset_time rather than frozen at stale string
    const targetResetTime1h = new Date(nowR32 + 3600 * 1000).toISOString();
    const staleEntryWithOldCountdown = {
      gemini: {
        remaining_percentage: 97,
        reset_time: targetResetTime1h,
        refreshes_in: "4h 59m" // stale countdown from 4 hours ago
      }
    };
    const incomingSameWindow = {
      gemini: {
        remaining_percentage: 100,
        reset_time: targetResetTime1h
      }
    };
    const dynamicCountdownRes = mergeQuotaBuckets(staleEntryWithOldCountdown, incomingSameWindow, true);
    assert.strictEqual(dynamicCountdownRes.gemini.remaining_percentage, 97);
    assert.strictEqual(dynamicCountdownRes.gemini.refreshes_in, "1h", "refreshes_in must be dynamically recalculated to '1h', NOT frozen at '4h 59m'");

    // 4. Invalid reset_time format defensively returns empty string in formatResetTime
    assert.strictEqual(formatResetTime(''), '');
    assert.strictEqual(formatResetTime(null), '');
    assert.strictEqual(formatResetTime(undefined), '');
    assert.strictEqual(formatResetTime(true), '');
    assert.strictEqual(formatResetTime(false), '');
    assert.strictEqual(formatResetTime([]), '');
    assert.strictEqual(formatResetTime('not-a-valid-date'), '');

    // 4b. Gemini weekly quota (pool = 'gemini', window = 'weekly'): 3-hour drift must NOT jump to 100%
    const baseWeeklyR32 = {
      gemini: { remaining_percentage: 93, reset_time: new Date(nowR32 + 500000 * 1000).toISOString(), window: 'weekly' }
    };
    const driftedWeeklyR32_3h = {
      gemini: { remaining_percentage: 100, reset_time: new Date(nowR32 + (500000 + 10800) * 1000).toISOString(), window: 'weekly' }
    };
    const weeklyDrift3hRes = mergeQuotaBuckets(baseWeeklyR32, driftedWeeklyR32_3h, true);
    assert.strictEqual(weeklyDrift3hRes.gemini.remaining_percentage, 93, "Gemini weekly quota with stripped pool must use 24h threshold and stay at 93% after 3h drift");

    // 5. E2E: Stale cache (>15s age) auto-triggers background update even when meta.quota is complete and state/tokens have not changed
    const settingsR32 = {
      ui: {
        language: "zh-tw",
        footer: { items: ["quota", "quota-weekly"] }
      }
    };
    const staleCacheR32 = {
      updatedAt: Date.now() - 25000, // 25 seconds ago (isCacheStale: true)
      lsUpdatedAt: Date.now() - 25000,
      lastAgentState: "idle",
      lastOutputTokens: 200,
      lastTotalTokens: 1200,
      shortTerm: {
        gemini: { remaining_percentage: 100, refreshes_in: "5h" }
      },
      weekly: {
        gemini: { remaining_percentage: 95, refreshes_in: "6d" }
      }
    };
    const homeR32 = makeTempHome(staleCacheR32, settingsR32);
    try {
      const hooksDirR32 = join(homeR32, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR32, { recursive: true });
      const mockUpdaterPathR32 = join(hooksDirR32, 'fetch-local-quota.mjs');
      const targetCacheFileR32 = join(homeR32, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(mockUpdaterPathR32, `
import { writeFileSync, readFileSync } from 'fs';
const p = "${targetCacheFileR32}";
let prev = {};
try { prev = JSON.parse(readFileSync(p, 'utf8')); } catch (_) {}
const now = Date.now();
const next = {
  ...prev,
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: {
    gemini: { remaining_percentage: 77, refreshes_in: '4h 10m' }
  },
  weekly: {
    gemini: { remaining_percentage: 92, refreshes_in: '5d 20h' }
  }
};
writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
`, 'utf8');

      // Complete meta.quota with identical state (idle) and unchanged tokens
      const metaR32 = {
        model: { display_name: "Gemini 3.5 Flash" },
        agent_state: "idle",
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1048576, used_percentage: 0.12 },
        quota: {
          "gemini-5h": { remaining_fraction: 1.0, reset_in_seconds: 18000 },
          "gemini-weekly": { remaining_fraction: 0.95, reset_in_seconds: 518400 }
        },
        terminal_width: 160
      };

      const resR32 = await runStatusline(metaR32, homeR32);
      const plainR32 = stripAnsi(resR32.stdout).trim();
      console.log("R32 Output:", plainR32);
      assert.strictEqual(resR32.code, 0);
      assert.ok(plainR32.includes("五小時可用: 77%"), `Must trigger background update on cache aging and render fresh 77%! Got: "${plainR32}"`);
      assert.ok(plainR32.includes("七日內可用: 92%"), `Weekly must update to fresh 92%! Got: "${plainR32}"`);
      console.log("✅ Test R32 passed! (40-minute drift, countdown dynamic recalculation, and cache aging auto-update verified)");
    } finally {
      try { rmSync(homeR32, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch(e) {}
    }

    // =========================================================================
    // Test Case R33: 256.0k Compaction Threshold & Step-Up Auto-Unlock Architecture
    // =========================================================================
    console.log("\n[Test R33] Verifying 256.0k compaction threshold, independent alert color, Claude 200k preservation, step-up auto-unlock, and tokenCeiling overrides...");

    // (1) 預設 256.0k 門檻與四國語系渲染 (zh-tw, zh-cn, us, jp)
    const langExpectationsR33 = [
      { lang: 'zh-tw', expectedLabel: '權杖數: 47.4k / 256.0k' },
      { lang: 'zh-cn', expectedLabel: '令牌数: 47.4k / 256.0k' },
      { lang: 'us',    expectedLabel: 'Tokens: 47.4k / 256.0k' },
      { lang: 'jp',    expectedLabel: 'トークン: 47.4k / 256.0k' }
    ];

    for (const { lang, expectedLabel } of langExpectationsR33) {
      const homeR33Lang = makeTempHome({}, {
        ui: {
          language: lang,
          footer: { items: ['token-count'] }
        }
      });
      try {
        const metaR33Lang = {
          model: { display_name: "Gemini 3.5 Flash" },
          context_window: {
            total_input_tokens: 47400,
            context_window_size: 1048576
          },
          terminal_width: 120
        };
        const res = await runStatusline(metaR33Lang, homeR33Lang);
        assert.strictEqual(res.code, 0);
        const plain = stripAnsi(res.stdout);
        assert.ok(plain.includes(expectedLabel), `Language '${lang}' must render '${expectedLabel}', got: "${plain.trim()}"`);
      } finally {
        try { rmSync(homeR33Lang, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
      }
    }
    console.log("  -> Subtest 1 passed: Default 256.0k threshold renders across all 4 languages.");

    // (2) 獨立預警顏色（200K 時為紅色警示而非 1.0M 的富藍色）
    const metaR33_200k = {
      model: { display_name: "Gemini 3.5 Flash" },
      context_window: {
        total_input_tokens: 200000, // 200k out of 256k = 78.1% used -> 21.9% remain (<25% -> RED)
        context_window_size: 1048576 // 200k out of 1.0M = 19.1% used -> 80.9% remain (>=75% -> BLUE)
      }
    };
    // Direct calls in Subtests 2, 3 and 6 write ctx_*.json under os.homedir(), so they run in a sandbox home
    const homeR33_Direct = makeTempHome({}, {});
    const ctxInfoR33_200k = await withHomeEnv(homeR33_Direct, () => calculateContextUsageAsync(metaR33_200k, 'r33_200k_test'));
    assert.strictEqual(ctxInfoR33_200k.effectiveTokenCeiling, 256000);
    const metricsR33_200k = await withHomeEnv(homeR33_Direct, () => extractMetricsAsync(
      metaR33_200k, 'zh-tw', 'Gemini 3.5 Flash', null, {}, {}, ctxInfoR33_200k, { remaining_percentage: 100, refreshes_in: '' }, { barLength: 10, footerItems: ['token-count', 'context-used'] }
    ));
    // Context is based on 1.0M physical window -> remain > 75% -> BLUE
    assert.strictEqual(metricsR33_200k.contextColor, "\x1b[38;2;87;202;255m", "Context color must remain BLUE (80.9% remaining of 1.0M)");
    // Token is based on 256k compaction threshold -> remain < 25% -> RED
    assert.strictEqual(metricsR33_200k.tokenColor, "\x1b[38;2;255;125;175m", "Token color must be RED (<25% remaining of 256.0k)");
    assert.ok(metricsR33_200k.tokenCount.includes("\x1b[38;2;255;125;175m200.0k"), "tokenCount must render with RED warning prefix");
    assert.ok(metricsR33_200k.tokenCount.includes("/ 256.0k"), "tokenCount must show / 256.0k");
    console.log("  -> Subtest 2 passed: Independent alert color (200k triggers RED for tokens, while context remains BLUE).");

    // (3) 小視窗模型（Claude 200.0k）不放大
    const metaR33_Claude = {
      model: { display_name: "Claude 3.5 Sonnet" },
      context_window: {
        total_input_tokens: 50000,
        context_window_size: 200000
      }
    };
    const ctxInfoR33_Claude = await withHomeEnv(homeR33_Direct, () => calculateContextUsageAsync(metaR33_Claude, 'r33_claude_test'));
    assert.strictEqual(ctxInfoR33_Claude.effectiveTokenCeiling, 200000, "Claude 200k context size must NOT be enlarged to 256k");
    const homeR33_Claude = makeTempHome({}, {
      ui: {
        language: 'zh-tw',
        footer: { items: ['token-count'] }
      }
    });
    try {
      const resClaude = await runStatusline(metaR33_Claude, homeR33_Claude);
      assert.strictEqual(resClaude.code, 0);
      const plainClaude = stripAnsi(resClaude.stdout);
      assert.ok(plainClaude.includes("50.0k / 200.0k"), `Must render / 200.0k without enlarging to 256k! Got: "${plainClaude.trim()}"`);
      assert.ok(!plainClaude.includes("256.0k"), "Must not mention 256.0k for Claude 200k");
    } finally {
      try { rmSync(homeR33_Claude, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    console.log("  -> Subtest 3 passed: Small window model (Claude 200.0k) is preserved and not enlarged.");

    // (4) 方案 B：離線無快取時退回 256k 基準＋單一模型／單一對話破頂步進自癒（256k -> 512k -> 1.0M），不跨模型污染，且無視舊版 unlockedVersions
    const homeR33_StepUp = makeTempHome({}, {
      ui: {
        language: 'zh-tw',
        footer: { items: ['token-count+bar'] }
      }
    });
    try {
      // 先預埋舊版 unlockedVersions，確認新版徹底無視之
      const stateFilePath = join(homeR33_StepUp, '.gemini', 'tmp', 'compaction_ceiling_state.json');
      writeFileSync(stateFilePath, JSON.stringify({
        unlockedVersions: { "1.5.9": true, "1.5.10": true, "1.11.0": true }
      }, null, 2), 'utf8');

      // 4A: 剛開局 1.0k (同在 legacy unlockedVersions 中) 必須仍為 256.0k
      const resLegacyIgnored = await runStatusline({
        version: "1.5.10",
        conversation_id: "conv-r33-legacy-ignored",
        model: { id: "Gemini 3.8 Flash (High)", display_name: "Gemini 3.8 Flash (High)" },
        context_window: { total_input_tokens: 1000, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_StepUp);
      assert.strictEqual(resLegacyIgnored.code, 0);
      assert.ok(stripAnsi(resLegacyIgnored.stdout).includes("1.0k / 256.0k"), `Legacy unlockedVersions must be ignored! Got: "${stripAnsi(resLegacyIgnored.stdout).trim()}"`);

      // 4B: 第一個對話突破 256k 門檻 (totalInput = 300,000) -> 步進至 512.0k（非直接鎖死 1.0M）
      const metaR33_OverCeiling = {
        version: "1.5.10",
        conversation_id: "conv-r33-session-1",
        model: { id: "Gemini 4 Hydrogen (Medium)", display_name: "Gemini 4 Hydrogen (Medium)" },
        context_window: {
          total_input_tokens: 300000,
          context_window_size: 1048576
        },
        terminal_width: 120
      };
      const resOver = await runStatusline(metaR33_OverCeiling, homeR33_StepUp);
      assert.strictEqual(resOver.code, 0);
      const plainOver = stripAnsi(resOver.stdout);
      assert.ok(plainOver.includes("300.0k / 512.0k"), `Must step up to / 512.0k on 300k tokens! Got: "${plainOver.trim()}"`);
      assert.ok(!plainOver.includes("[██████████]"), `Progress bar must NOT be stuck at 100%! Got: "${plainOver.trim()}"`);

      const parsedState = JSON.parse(readFileSync(stateFilePath, 'utf8'));
      assert.strictEqual(parsedState.unlockedVersions, undefined, "Legacy unlockedVersions must not be retained");
      assert.strictEqual(parsedState.modelCeilings?.gemini4hydrogenmedium, 512000, "Per-model ceiling 512000 must be recorded under modelCeilings");

      // 4C: 同模型新對話 (1,000 tokens) 繼承該模型 512.0k；同 CLI 版本另一模型 (Gemini 3.8 Flash) 不受影響維持 256.0k
      const resSameModel = await runStatusline({
        version: "1.5.10",
        conversation_id: "conv-r33-session-2-same-model",
        model: { id: "Gemini 4 Hydrogen (Medium)", display_name: "Gemini 4 Hydrogen (Medium)" },
        context_window: { total_input_tokens: 1000, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_StepUp);
      assert.ok(stripAnsi(resSameModel.stdout).includes("1.0k / 512.0k"), `Same model must inherit 512.0k! Got: "${stripAnsi(resSameModel.stdout).trim()}"`);

      const resOtherModel = await runStatusline({
        version: "1.5.10",
        conversation_id: "conv-r33-session-3-other-model",
        model: { id: "Gemini 3.8 Flash (High)", display_name: "Gemini 3.8 Flash (High)" },
        context_window: { total_input_tokens: 1000, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_StepUp);
      assert.ok(stripAnsi(resOtherModel.stdout).includes("1.0k / 256.0k"), `Other model on same CLI version must stay at 256.0k! Got: "${stripAnsi(resOtherModel.stdout).trim()}"`);

      // 4D: 單一極端對話超過 512k (600,000) -> 僅該對話步進至 1.0M，不將模型跨對話上限鎖死為 1.0M
      const resOutlier = await runStatusline({
        version: "1.5.10",
        conversation_id: "conv-r33-session-4-outlier",
        model: { id: "Gemini 4 Hydrogen (Medium)", display_name: "Gemini 4 Hydrogen (Medium)" },
        context_window: { total_input_tokens: 600000, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_StepUp);
      assert.ok(stripAnsi(resOutlier.stdout).includes("600.0k / 1.0M"), `Outlier >512k conversation must step up to 1.0M! Got: "${stripAnsi(resOutlier.stdout).trim()}"`);

      const resFreshHydrogen = await runStatusline({
        version: "1.5.10",
        conversation_id: "conv-r33-session-5-fresh",
        model: { id: "Gemini 4 Hydrogen (Medium)", display_name: "Gemini 4 Hydrogen (Medium)" },
        context_window: { total_input_tokens: 1000, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_StepUp);
      assert.ok(stripAnsi(resFreshHydrogen.stdout).includes("1.0k / 512.0k"), `Fresh Hydrogen conversation must stay at 512.0k, NOT poisoned to 1.0M! Got: "${stripAnsi(resFreshHydrogen.stdout).trim()}"`);
    } finally {
      try { rmSync(homeR33_StepUp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    console.log("  -> Subtest 4 passed: Per-model / per-conversation step-up (256k -> 512k -> 1.0M) verified without cross-model pollution.");

    // (5) 外部設定檔 tokenCeiling 覆寫與原生欄位嗅探
    // 5A: ui.footer.tokenCeiling = "model"
    const homeR33_ConfigModel = makeTempHome({}, {
      ui: {
        footer: {
          items: ['token-count'],
          tokenCeiling: "model"
        }
      }
    });
    try {
      const metaR33_Cfg = {
        model: { display_name: "Gemini 3.5 Flash" },
        context_window: { total_input_tokens: 1000, context_window_size: 1048576 },
        terminal_width: 120
      };
      const res = await runStatusline(metaR33_Cfg, homeR33_ConfigModel);
      assert.strictEqual(res.code, 0);
      const plain = stripAnsi(res.stdout);
      assert.ok(plain.includes("1.0k / 1.0M"), `tokenCeiling='model' must force 1.0M ceiling! Got: "${plain.trim()}"`);
    } finally {
      try { rmSync(homeR33_ConfigModel, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 5B: ui.footer.tokenCeiling = 512000
    const homeR33_ConfigNum = makeTempHome({}, {
      ui: {
        footer: {
          items: ['token-count'],
          tokenCeiling: 512000
        }
      }
    });
    try {
      const metaR33_CfgNum = {
        model: { display_name: "Gemini 3.5 Flash" },
        context_window: { total_input_tokens: 1000, context_window_size: 1048576 },
        terminal_width: 120
      };
      const res = await runStatusline(metaR33_CfgNum, homeR33_ConfigNum);
      assert.strictEqual(res.code, 0);
      const plain = stripAnsi(res.stdout);
      assert.ok(plain.includes("1.0k / 512.0k"), `tokenCeiling=512000 must render 512.0k ceiling! Got: "${plain.trim()}"`);
    } finally {
      try { rmSync(homeR33_ConfigNum, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 5C: 原生擴充欄位嗅探 (compaction_threshold, compaction_token_limit, compact_threshold, effective_context_window_size)
    const nativeFieldsToTest = [
      { field: 'compaction_threshold', val: 300000, expected: '300.0k' },
      { field: 'compaction_token_limit', val: 400000, expected: '400.0k' },
      { field: 'compact_threshold', val: 350000, expected: '350.0k' },
      { field: 'effective_context_window_size', val: 600000, expected: '600.0k' }
    ];

    for (const { field, val, expected } of nativeFieldsToTest) {
      const homeR33_Native = makeTempHome({}, {
        ui: {
          footer: { items: ['token-count'] }
        }
      });
      try {
        const metaNative = {
          model: { display_name: "Gemini 3.5 Flash" },
          context_window: {
            total_input_tokens: 1000,
            context_window_size: 1048576,
            [field]: val
          },
          terminal_width: 120
        };
        const res = await runStatusline(metaNative, homeR33_Native);
        assert.strictEqual(res.code, 0);
        const plain = stripAnsi(res.stdout);
        assert.ok(plain.includes(`1.0k / ${expected}`), `Native field '${field}' must be sniffed and render / ${expected}, got: "${plain.trim()}"`);
      } finally {
        try { rmSync(homeR33_Native, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
      }
    }
    console.log("  -> Subtest 5 passed: External tokenCeiling settings override and native field sniffing verified.");

    // (6) 跨輪次快取維持原生嗅探上限、字串單位解析與負數設定值防禦退讓
    // 6A: 跨輪次快取保存 native limit（如 compaction_token_limit: 400000）
    const metaR33_Turn1 = {
      conversation_id: 'conv-r33-turn-cache',
      context_window: { total_input_tokens: 50000, context_window_size: 1048576, compaction_token_limit: 400000 }
    };
    const ctxTurn1 = await withHomeEnv(homeR33_Direct, () => calculateContextUsageAsync(metaR33_Turn1, 'conv-r33-turn-cache'));
    assert.strictEqual(ctxTurn1.effectiveTokenCeiling, 400000, "Turn 1 must sniff compaction_token_limit = 400k");

    const metaR33_Turn2 = {
      conversation_id: 'conv-r33-turn-cache',
      context_window: { total_input_tokens: 0, total_output_tokens: 0 }
    };
    const ctxTurn2 = await withHomeEnv(homeR33_Direct, () => calculateContextUsageAsync(metaR33_Turn2, 'conv-r33-turn-cache'));
    assert.strictEqual(ctxTurn2.effectiveTokenCeiling, 400000, "Turn 2 (idle) must restore sniffed 400k from ctx cache");

    // 6B: 原生欄位字串後綴 (如 "400k", "1m")
    const metaR33_StrLimit = {
      conversation_id: 'conv-r33-str-limit',
      context_window: { total_input_tokens: 1000, context_window_size: 1048576, compact_threshold: '400k' }
    };
    const ctxStrLimit = await withHomeEnv(homeR33_Direct, () => calculateContextUsageAsync(metaR33_StrLimit, 'conv-r33-str-limit'));
    assert.strictEqual(ctxStrLimit.effectiveTokenCeiling, 400000, "compact_threshold='400k' string must parse to 400000");

    // 6C: 負數與無效設定值防禦退讓
    const metaR33_Neg = {
      conversation_id: 'conv-r33-neg',
      context_window: { total_input_tokens: 1000, context_window_size: 1048576 }
    };
    const ctxNeg = await withHomeEnv(homeR33_Direct, () => calculateContextUsageAsync(metaR33_Neg, 'conv-r33-neg', { ui: { footer: { tokenCeiling: -100 } } }));
    assert.strictEqual(ctxNeg.effectiveTokenCeiling, 256000, "Negative tokenCeiling must safely fall back to 256k");

    const metricsNeg = await withHomeEnv(homeR33_Direct, () => extractMetricsAsync(
      metaR33_Neg, 'zh-tw', 'Gemini 3.5 Flash', null, {}, {}, ctxNeg, { remaining_percentage: 100, refreshes_in: '' }, { barLength: 10, footerItems: ['token-count'] }
    ));
    assert.ok(metricsNeg.tokenCount.includes("/ 256.0k"), "tokenCount must safely fall back to / 256.0k on negative config");
    try { rmSync(homeR33_Direct, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    console.log("  -> Subtest 6 passed: Cross-turn cache persistence, string unit sniffing, and negative setting guards verified.");

    // (7) 高並發 20 個模型同時寫入狀態檔原子性、既有屬性保留與清理舊版 unlockedVersions
    const homeR33_Conc = makeTempHome({}, {});
    try {
      const statePathConc = join(homeR33_Conc, '.gemini', 'tmp', 'compaction_ceiling_state.json');
      mkdirSync(join(homeR33_Conc, '.gemini', 'tmp'), { recursive: true });
      writeFileSync(statePathConc, JSON.stringify({ existingProp: "preserved", unlockedVersions: { "1.5.9": true } }), 'utf8');

      await withHomeEnv(homeR33_Conc, async () => {
        const concPromises = [];
        for (let i = 0; i < 20; i++) {
          const metaConc = {
            version: `2.0.${i}`,
            conversation_id: `conv-conc-${i}`,
            model: { display_name: `Test Model ${i}` },
            context_window: { total_input_tokens: 300000, context_window_size: 1048576 }
          };
          concPromises.push(calculateContextUsageAsync(metaConc, `conv-conc-${i}`));
        }
        await Promise.all(concPromises);

        const savedContent = readFileSync(statePathConc, 'utf8');
        const parsedSaved = JSON.parse(savedContent);
        assert.strictEqual(parsedSaved.existingProp, "preserved", "Existing properties must be preserved during concurrent writes");
        assert.strictEqual(parsedSaved.unlockedVersions, undefined, "Legacy unlockedVersions must be stripped when rewriting state");
        const modelCount = Object.keys(parsedSaved.modelCeilings || {}).length;
        assert.strictEqual(modelCount, 20, `All 20 concurrent models must be recorded! Got: ${modelCount}`);
      });
    } finally {
      try { rmSync(homeR33_Conc, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    console.log("  -> Subtest 7 passed: High concurrency (20 parallel models) atomic writes and metadata preservation verified.");

    // (8) Layer 1 環境變數覆寫 (AGY_TOKEN_CEILING 與 AGY_CLI_AUTO_COMPACT_OVERRIDE 百分比/數值)
    assert.strictEqual(parseCeilingValue('50%', 1000000, true), 500000);
    assert.strictEqual(parseCeilingValue('50%', 1000000, false), null);
    assert.strictEqual(parseCeilingValue('-50', 1000000, true), null);
    assert.deepStrictEqual(
      extractModelCandidateKeys({ model: { id: 'Gemini 4 Argon (Medium)', display_name: 'Gemini 4 Argon (Medium)' } }),
      ['gemini4argonmedium']
    );
    assert.strictEqual(computeSteppedCeiling(300000, 1048576, 256000), STEP_UP_INTERMEDIATE_THRESHOLD);

    const homeR33_Env = makeTempHome({}, {
      ui: { language: 'zh-tw', footer: { items: ['token-count'] } }
    });
    try {
      const metaR33_Env = {
        conversation_id: 'conv-r33-env',
        model: { id: 'Gemini 3.8 Flash (High)', display_name: 'Gemini 3.8 Flash (High)' },
        context_window: { total_input_tokens: 1000, context_window_size: 1048576 },
        terminal_width: 120
      };
      const resAgyToken = await runStatusline(metaR33_Env, homeR33_Env, SCRIPT_PATH, { AGY_TOKEN_CEILING: '512k' });
      assert.ok(stripAnsi(resAgyToken.stdout).includes('1.0k / 512.0k'), `AGY_TOKEN_CEILING=512k failed: ${resAgyToken.stdout}`);

      const resCompactPct = await runStatusline(metaR33_Env, homeR33_Env, SCRIPT_PATH, {
        AGY_TOKEN_CEILING: '',
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '50%'
      });
      assert.ok(stripAnsi(resCompactPct.stdout).includes('1.0k / 524.3k'), `AGY_CLI_AUTO_COMPACT_OVERRIDE=50% of 1048576 failed: ${resCompactPct.stdout}`);
    } finally {
      try { rmSync(homeR33_Env, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    console.log("  -> Subtest 8 passed: AGY_TOKEN_CEILING & AGY_CLI_AUTO_COMPACT_OVERRIDE overrides verified.");

    // (9) Layer 4 動態模型目錄對照 (GetAvailableModels 快取) 與 /model 即時切換（含僅設定 token-count 且 meta.model.id === display_name）
    const catalogLimits = {
      gemini4argonmedium: { limit: 512000, maxTokens: 1048576, slug: 'gemini-4-argon-medium', displayName: 'Gemini 4 Argon (Medium)' },
      gemini4carbon: { limit: 512000, maxTokens: 1048576, slug: 'gemini-4-carbon-disabled', displayName: 'Gemini 4 Carbon' },
      gemini4hydrogenhigh: { limit: 512000, maxTokens: 1048576, slug: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)' },
      gemini38flashhigh: { limit: 256000, maxTokens: 1048576, slug: 'gemini-3.8-flash-high', displayName: 'Gemini 3.8 Flash (High)' },
      gemini38flashtiered: { limit: 256000, maxTokens: 1048576, slug: 'gemini-3.8-flash-tiered', displayName: '' },
      modelplaceholderm322: { limit: 256000, maxTokens: 1048576, slug: 'gemini-3.8-flash-tiered', displayName: '' },
      gemini35flashlite: { limit: 128000, maxTokens: 1048576, slug: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite' },
      gptoss120bmedium: { limit: 80000, maxTokens: 131072, slug: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)' },
      orchestratorargon: { limit: 512000, maxTokens: 1048576, slug: 'gemini-pro-orchestrator-g1-pro', displayName: 'Orchestrator (Argon)' },
      sharedlabel: { limit: 0, maxTokens: 1048576, ambiguous: true }
    };
    const homeR33_Catalog = makeTempHome({
      updatedAt: Date.now(),
      lsUpdatedAt: Date.now(),
      modelLimitsUpdatedAt: Date.now(),
      modelLimits: catalogLimits
    }, {
      ui: { language: 'zh-tw', footer: { items: ['token-count'] } } // Deliberately NO quota items!
    });
    try {
      const modelExpectations = [
        { id: 'Gemini 4 Argon (Medium)', display_name: 'Gemini 4 Argon (Medium)', expected: '0 / 512.0k' },
        { id: 'Gemini 3.8 Flash (High)', display_name: 'Gemini 3.8 Flash (High)', expected: '0 / 256.0k' },
        { id: 'Gemini 4 Carbon', display_name: 'Gemini 4 Carbon', expected: '0 / 512.0k' },
        { id: 'Gemini 4 Hydrogen (High)', display_name: 'Gemini 4 Hydrogen (High)', expected: '0 / 512.0k' },
        { id: 'Gemini 3.5 Flash Lite', display_name: 'Gemini 3.5 Flash Lite', expected: '0 / 128.0k' },
        { id: 'GPT-OSS 120B (Medium)', display_name: 'GPT-OSS 120B (Medium)', expected: '0 / 80.0k' },
        { id: 'Orchestrator (Argon)', display_name: 'Orchestrator (Argon)', expected: '0 / 512.0k' },
        { id: 'MODEL_PLACEHOLDER_M322', display_name: 'gemini-3.8-flash-tiered', expected: '0 / 256.0k' }
      ];
      for (const m of modelExpectations) {
        const resModel = await runStatusline({
          conversation_id: 'conv-r33-catalog-switch',
          model: { id: m.id, display_name: m.display_name },
          context_window: { total_input_tokens: 0, context_window_size: 0 },
          terminal_width: 120
        }, homeR33_Catalog);
        assert.strictEqual(resModel.code, 0);
        const plainModel = stripAnsi(resModel.stdout).trim();
        assert.ok(plainModel.includes(m.expected), `Model '${m.display_name}' must render '${m.expected}', got: "${plainModel}"`);
      }

      // Ambiguous displayName entry must fall back cleanly to 256.0k
      const resAmbig = await runStatusline({
        conversation_id: 'conv-r33-ambiguous',
        model: { id: 'Shared Label', display_name: 'Shared Label' },
        context_window: { total_input_tokens: 0, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_Catalog);
      assert.ok(stripAnsi(resAmbig.stdout).includes('0 / 256.0k'));
    } finally {
      try { rmSync(homeR33_Catalog, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    console.log("  -> Subtest 9 passed: Layer 4 dynamic modelLimits catalog lookup (with token-count-only footer and /model switching) verified.");

    // (10) Layer 2 對話執行期 maxContextTokens（區分 Claude 256k vs 840k）、切換模型失效防護與 E2E LS 背景同步
    const homeR33_Runtime = makeTempHome({
      updatedAt: Date.now(),
      lsUpdatedAt: Date.now(),
      modelLimitsUpdatedAt: Date.now(),
      modelLimits: {
        claudeopus55medium: { limit: 256000, maxTokens: 1000000, slug: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)' },
        gemini38flashhigh: { limit: 256000, maxTokens: 1048576, slug: 'gemini-3.8-flash-high', displayName: 'Gemini 3.8 Flash (High)' },
        gemini4hydrogenmedium: { limit: 512000, maxTokens: 1048576, slug: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' }
      }
    }, {
      ui: { language: 'zh-tw', footer: { items: ['token-count'] } }
    });
    try {
      const runtimeConvId = 'conv-r33-runtime-claude';
      const runtimeCtxPath = join(homeR33_Runtime, '.gemini', 'tmp', `ctx_${runtimeConvId}.json`);
      writeFileSync(runtimeCtxPath, JSON.stringify({
        total_input_tokens: 12000,
        context_window_size: 1000000,
        runtime_max_context_tokens: 840000,
        runtime_model_display_name: 'Claude Opus 5.5 (Medium)',
        runtime_model_enum: 'MODEL_PLACEHOLDER_M401',
        runtime_model_key: 'claudeopus55medium',
        generator_metadata_offset: 3
      }), 'utf8');

      // 10A: Claude 對話匹配 runtime_max_context_tokens = 840000（覆蓋目錄預設 256000）
      const resClaude840 = await runStatusline({
        conversation_id: runtimeConvId,
        model: { id: 'Claude Opus 5.5 (Medium)', display_name: 'Claude Opus 5.5 (Medium)' },
        context_window: { total_input_tokens: 12000, context_window_size: 1000000 },
        terminal_width: 120
      }, homeR33_Runtime);
      assert.ok(stripAnsi(resClaude840.stdout).includes('12.0k / 840.0k'), `Claude runtime 840k must override catalog 256k! Got: "${stripAnsi(resClaude840.stdout).trim()}"`);

      // 10B: 同一對話切換至 Gemini 3.8 Flash (High) -> 不得沿用 Claude 舊的 840k，立即改用目錄 256.0k
      const resSwitchToFlash = await runStatusline({
        conversation_id: runtimeConvId,
        model: { id: 'Gemini 3.8 Flash (High)', display_name: 'Gemini 3.8 Flash (High)' },
        context_window: { total_input_tokens: 12000, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_Runtime);
      assert.ok(stripAnsi(resSwitchToFlash.stdout).includes('12.0k / 256.0k'), `Model switch must invalidate stale Claude 840k runtime ceiling! Got: "${stripAnsi(resSwitchToFlash.stdout).trim()}"`);
    } finally {
      try { rmSync(homeR33_Runtime, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 10C: E2E statusline-quota.mjs -> spawn real fetch-local-quota.mjs with STATUSLINE_CONVERSATION_ID against mock HTTP LS
    const e2eServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ userStatus: { email: 'e2e@example.com', cascadeModelConfigData: { clientModelConfigs: [] } } }));
        } else if (req.url === '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ groups: [] }));
        } else if (req.url === '/exa.language_server_pb.LanguageServerService/GetAvailableModels') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            response: {
              models: {
                'gemini-4-argon-medium': {
                  displayName: 'Gemini 4 Argon (Medium)',
                  maxTokens: 1048576,
                  model: 'MODEL_PLACEHOLDER_M418',
                  modelExperiments: {
                    experiments: {
                      CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                        stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
                      }
                    }
                  }
                },
                'claude-opus-5-5-medium': {
                  displayName: 'Claude Opus 5.5 (Medium)',
                  maxTokens: 1000000,
                  model: 'MODEL_PLACEHOLDER_M401',
                  modelExperiments: {
                    experiments: {
                      CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                        stringValue: JSON.stringify({ max_token_limit: '256000', enabled: true })
                      }
                    }
                  }
                }
              }
            }
          }));
        } else if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
          const parsedBody = JSON.parse(body || '{}');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (parsedBody.cascadeId === 'conv-e2e-dynamic-ls' && parsedBody.generatorMetadataOffset === 0) {
            res.end(JSON.stringify({
              generatorMetadata: [
                {
                  chatModel: {
                    model: 'MODEL_PLACEHOLDER_M401',
                    modelDisplayName: 'Claude Opus 5.5 (Medium)',
                    chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 840000 } }
                  }
                }
              ]
            }));
          } else {
            res.end(JSON.stringify({}));
          }
        } else {
          res.writeHead(404);
          res.end();
        }
      });
    });

    const homeR33_E2E = mkdtempSync(join(os.tmpdir(), 'statusline-r33-e2e-'));
    try {
      await new Promise(resolve => e2eServer.listen(0, '127.0.0.1', resolve));
      const e2ePort = e2eServer.address().port;
      mkdirSync(join(homeR33_E2E, '.gemini', 'tmp'), { recursive: true });
      mkdirSync(join(homeR33_E2E, '.gemini', 'antigravity-cli', 'hooks'), { recursive: true });
      copyFileSync(FETCH_SCRIPT_PATH, join(homeR33_E2E, '.gemini', 'antigravity-cli', 'hooks', 'fetch-local-quota.mjs'));
      // fetch-local-quota.mjs 已改為薄入口，須一併部署 lib/ 讓 ./lib/... 相對匯入可解析
      copyDirRecursiveSync(join(SCRIPTS_DIR, 'lib'), join(homeR33_E2E, '.gemini', 'antigravity-cli', 'hooks', 'lib'), (p) => p.endsWith('.mjs'));
      writeFileSync(join(homeR33_E2E, '.gemini', 'tmp', 'antigravity_ls_env.json'), JSON.stringify({
        ls_address: `127.0.0.1:${e2ePort}`,
        csrf_token: 'e2e-csrf',
        prefer_https: false
      }), 'utf8');
      writeFileSync(join(homeR33_E2E, '.gemini', 'settings.json'), JSON.stringify({
        ui: { language: 'zh-tw', footer: { items: ['token-count'] } }
      }), 'utf8');

      // Frame 1: Empty cache -> statusline spawns real fetch-local-quota.mjs -> resolves Claude 840k runtime + Argon 512k catalog
      const resE2eClaude = await runStatusline({
        conversation_id: 'conv-e2e-dynamic-ls',
        model: { id: 'Claude Opus 5.5 (Medium)', display_name: 'Claude Opus 5.5 (Medium)' },
        context_window: { total_input_tokens: 5000, context_window_size: 1000000 },
        terminal_width: 120
      }, homeR33_E2E);
      assert.strictEqual(resE2eClaude.code, 0);
      assert.ok(stripAnsi(resE2eClaude.stdout).includes('5.0k / 840.0k'), `E2E spawn must resolve runtime 840.0k! Got: "${stripAnsi(resE2eClaude.stdout).trim()}"`);

      // Frame 2: Brand-new conversation on Argon -> immediately hits newly synced modelLimits 512.0k
      const resE2eArgon = await runStatusline({
        conversation_id: 'conv-e2e-argon-turn0',
        model: { id: 'Gemini 4 Argon (Medium)', display_name: 'Gemini 4 Argon (Medium)' },
        context_window: { total_input_tokens: 0, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_E2E);
      assert.strictEqual(resE2eArgon.code, 0);
      assert.ok(stripAnsi(resE2eArgon.stdout).includes('0 / 512.0k'), `E2E turn 0 Argon must render synced 512.0k! Got: "${stripAnsi(resE2eArgon.stdout).trim()}"`);
      console.log("  -> Subtest 10 passed: Runtime maxContextTokens override, /model switch invalidation, and E2E LS sync verified.");
    } catch (err) {
      if (err.code === 'EPERM' || err.message?.includes('EPERM')) {
        console.log("  -> Subtest 10 skipped loopback bind due to sandbox EPERM (10A/10B passed).");
      } else {
        throw err;
      }
    } finally {
      try { await new Promise(resolve => e2eServer.close(resolve)); } catch (_) {}
      try { rmSync(homeR33_E2E, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // (11) Antigravity CLI >= 1.5.30 used_percentage 自動壓縮上限反推（exact / approx）、版本門檻與跨輪 ctx 防污
    assert.strictEqual(isAlignedUsedPctCliVersion(''), false);
    assert.strictEqual(isAlignedUsedPctCliVersion(undefined), false);
    assert.strictEqual(isAlignedUsedPctCliVersion('1.5.29'), false);
    assert.strictEqual(isAlignedUsedPctCliVersion('1.5.30-beta.1'), false);
    assert.strictEqual(isAlignedUsedPctCliVersion('1.5.30'), true);
    assert.strictEqual(isAlignedUsedPctCliVersion('v1.5.30'), true);
    assert.strictEqual(isAlignedUsedPctCliVersion('1.5.31'), true);
    assert.strictEqual(isAlignedUsedPctCliVersion('2.0.0'), true);

    // 實測 Neon agy 1.5.30 IEEE-754 全精度反推
    assert.deepStrictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 163565, usedPctNum: 31.9462890625, contextSize: 1048576, cliVersion: '1.5.30' }),
      { ceiling: 512000, confidence: 'exact' }
    );
    assert.deepStrictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 130242, usedPctNum: 25.437890624999998, contextSize: 1048576, cliVersion: '1.5.30' }),
      { ceiling: 512000, confidence: 'exact' }
    );
    // 支援其他動態伺服器上限（700k / 128k / 1048576）
    assert.deepStrictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 140000, usedPctNum: (140000 / 700000) * 100, contextSize: 1048576, cliVersion: '1.5.30' }),
      { ceiling: 700000, confidence: 'exact' }
    );
    assert.deepStrictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 334956, usedPctNum: (334956 / 1048576) * 100, contextSize: 1048576, cliVersion: '1.5.30' }),
      { ceiling: 1048576, confidence: 'exact' }
    );
    // agy < 1.5.30（舊版 1M 口徑）不可反推
    assert.strictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 334956, usedPctNum: 31.943893432617188, contextSize: 1048576, cliVersion: '1.5.29' }),
      null
    );
    // 觸頂 100% clamp 或超出視窗異常資料不可反推
    assert.strictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 550000, usedPctNum: 100, contextSize: 1048576, cliVersion: '1.5.30' }),
      null
    );
    assert.strictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 200000, usedPctNum: 10, contextSize: 1048576, cliVersion: '1.5.30' }),
      null
    );
    // 四捨五入 1 位小數僅達 approx 信心
    assert.deepStrictEqual(
      inferCeilingFromAlignedUsedPct({ totalInput: 163565, usedPctNum: 31.9, contextSize: 1048576, cliVersion: '1.5.30' }),
      { ceiling: 513000, confidence: 'approx' }
    );

    // 優先序檢驗：Layer 1 > Layer 2 > Layer 3 (exact) > Layer 4 (catalog) > Layer 5 (approx) > Layer 6 (256k)
    const exactOverrideStaleCatalog = resolveContextMetricsPure({
      totalInput: 160000,
      contextSize: 1048576,
      usedPctNum: (160000 / 800000) * 100,
      cliVersion: '1.5.30',
      modelKeys: ['gemini4neonxhigh'],
      catalogEntry: { limit: 512000, maxTokens: 1048576 }
    });
    assert.strictEqual(exactOverrideStaleCatalog.effectiveTokenCeiling, 800000, 'Layer 3 exact 1.5.30+ used_percentage inference must supersede stale Layer 4 catalog limit');

    const explicitBeatsExact = resolveContextMetricsPure({
      totalInput: 160000,
      contextSize: 1048576,
      usedPctNum: (160000 / 800000) * 100,
      cliVersion: '1.5.30',
      settings: { ui: { footer: { tokenCeiling: '400k' } } },
      modelKeys: ['gemini4neonxhigh'],
      catalogEntry: { limit: 512000, maxTokens: 1048576 }
    });
    assert.strictEqual(explicitBeatsExact.effectiveTokenCeiling, 400000, 'Layer 1 explicit tokenCeiling must beat Layer 3 inference');

    const runtimeBeatsExact = resolveContextMetricsPure({
      totalInput: 160000,
      contextSize: 1048576,
      usedPctNum: (160000 / 800000) * 100,
      cliVersion: '1.5.30',
      modelKeys: ['gemini4neonxhigh'],
      runtimeMaxContextTokens: 640000,
      runtimeModelKeys: ['Gemini 4 Neon (XHigh)'],
      catalogEntry: { limit: 512000, maxTokens: 1048576 }
    });
    assert.strictEqual(runtimeBeatsExact.effectiveTokenCeiling, 640000, 'Layer 2 runtime maxContextTokens must beat Layer 3 inference');

    const catalogBeatsApprox = resolveContextMetricsPure({
      totalInput: 163565,
      contextSize: 1048576,
      usedPctNum: 31.9,
      cliVersion: '1.5.30',
      modelKeys: ['gemini4neonxhigh'],
      catalogEntry: { limit: 512000, maxTokens: 1048576 }
    });
    assert.strictEqual(catalogBeatsApprox.effectiveTokenCeiling, 512000, 'Layer 4 catalog limit must beat Layer 5 approx inference');

    const approxBeatsDefault256k = resolveContextMetricsPure({
      totalInput: 163565,
      contextSize: 1048576,
      usedPctNum: 31.9,
      cliVersion: '1.5.30',
      modelKeys: ['gemini4neonxhigh'],
      catalogEntry: null
    });
    assert.strictEqual(approxBeatsDefault256k.effectiveTokenCeiling, 513000, 'Layer 5 approx inference must beat Layer 6 256k fallback');

    // 跨輪 ctx 防污：1.5.29 舊對話被 1.5.30 恢復（idle 0 tokens）不得誤把 1M 舊百分比反推成 1M
    const homeR33_Aligned = makeTempHome({}, {
      ui: { language: 'zh-tw', footer: { items: ['context-used', 'token-count'] } }
    });
    try {
      const legacyConvId = 'conv-r33-legacy-1529';
      writeFileSync(join(homeR33_Aligned, '.gemini', 'tmp', `ctx_${legacyConvId}.json`), JSON.stringify({
        total_input_tokens: 204709,
        total_output_tokens: 65463,
        used_percentage: 19.522571563720703,
        context_window_size: 1048576
      }), 'utf8');
      const legacyRestored = await withHomeEnv(homeR33_Aligned, () => calculateContextUsageAsync(
        {
          version: '1.5.30',
          conversation_id: legacyConvId,
          model: { id: 'Gemini 4 Neon (XHigh)', display_name: 'Gemini 4 Neon (XHigh)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 }
        },
        legacyConvId,
        {},
        { modelLimits: { gemini4neonxhigh: { limit: 512000, maxTokens: 1048576 } } }
      ));
      assert.strictEqual(legacyRestored.effectiveTokenCeiling, 512000, 'Legacy pre-1.5.30 ctx cache without used_percentage_version must not infer 1M');

      // 1.5.30 寫入後，同模型 idle 保留反推 512k；切換模型至 Claude 時不得沿用 Neon 的 used_percentage 反推
      const alignedConvId = 'conv-r33-aligned-1530';
      const alignedTurn1 = await withHomeEnv(homeR33_Aligned, () => calculateContextUsageAsync(
        {
          version: '1.5.30',
          conversation_id: alignedConvId,
          model: { id: 'Gemini 4 Neon (XHigh)', display_name: 'Gemini 4 Neon (XHigh)' },
          context_window: { total_input_tokens: 163565, total_output_tokens: 1000, used_percentage: 31.9462890625, context_window_size: 1048576 }
        },
        alignedConvId
      ));
      assert.strictEqual(alignedTurn1.effectiveTokenCeiling, 512000);

      const alignedIdleSame = await withHomeEnv(homeR33_Aligned, () => calculateContextUsageAsync(
        {
          version: '1.5.30',
          conversation_id: alignedConvId,
          model: { id: 'Gemini 4 Neon (XHigh)', display_name: 'Gemini 4 Neon (XHigh)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 }
        },
        alignedConvId
      ));
      assert.strictEqual(alignedIdleSame.effectiveTokenCeiling, 512000, 'Same-model idle turn must keep 1.5.30 inferred ceiling');

      const alignedIdleSwitched = await withHomeEnv(homeR33_Aligned, () => calculateContextUsageAsync(
        {
          version: '1.5.30',
          conversation_id: alignedConvId,
          model: { id: 'Claude Opus 5.5 (Medium)', display_name: 'Claude Opus 5.5 (Medium)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 }
        },
        alignedConvId,
        {},
        { modelLimits: { claudeopus55medium: { limit: 256000, maxTokens: 1000000 } } }
      ));
      assert.strictEqual(alignedIdleSwitched.effectiveTokenCeiling, 256000, 'Switched-model idle turn must not reuse previous model used_percentage inference');

      // E2E 無快取與無 LS 時，agy 1.5.30 Neon 直接精準呈現 31.9% 與 163.6k / 512.0k
      const resE2eAligned = await runStatusline({
        version: '1.5.30',
        conversation_id: 'conv-r33-e2e-aligned',
        model: { id: 'Gemini 4 Neon (XHigh)', display_name: 'Gemini 4 Neon (XHigh)' },
        context_window: { total_input_tokens: 163565, total_output_tokens: 2000, used_percentage: 31.9462890625, context_window_size: 1048576 },
        terminal_width: 140
      }, homeR33_Aligned);
      assert.strictEqual(resE2eAligned.code, 0);
      const plainAligned = stripAnsi(resE2eAligned.stdout);
      assert.ok(plainAligned.includes('31.9%'), `E2E 1.5.30 Neon must show 31.9%, got: "${plainAligned.trim()}"`);
      assert.ok(plainAligned.includes('163.6k / 512.0k'), `E2E 1.5.30 Neon must infer 512.0k without cache, got: "${plainAligned.trim()}"`);
    } finally {
      try { rmSync(homeR33_Aligned, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    console.log("  -> Subtest 11 passed: agy >= 1.5.30 used_percentage ceiling inference, precedence, and cross-turn safety verified.");

    // (12) plugin_data/quota_cache.json 唯讀 modelLimits 退讓（擇新合併與帳號隔離）
    const homeR33_PluginFallback = makeTempHome({
      email: 'me@example.com',
      updatedAt: Date.now(),
      modelLimits: {}
    }, {
      ui: { language: 'zh-tw', footer: { items: ['token-count'] } }
    });
    try {
      const appPluginDir = join(homeR33_PluginFallback, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline');
      const cliPluginDir = join(homeR33_PluginFallback, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline');
      mkdirSync(appPluginDir, { recursive: true });
      mkdirSync(cliPluginDir, { recursive: true });

      // 舊檔 (CLI plugin_data): Neon = 256k；新檔 (App plugin_data): Neon = 512k（同帳號）
      writeFileSync(join(cliPluginDir, 'quota_cache.json'), JSON.stringify({
        email: 'me@example.com',
        modelLimitsUpdatedAt: 1000,
        modelLimits: {
          gemini4neonxhigh: { limit: 256000, maxTokens: 1048576, displayName: 'Gemini 4 Neon (XHigh)' },
          clionlymodel: { limit: 300000, maxTokens: 1048576 }
        }
      }), 'utf8');
      writeFileSync(join(appPluginDir, 'quota_cache.json'), JSON.stringify({
        email: 'me@example.com',
        modelLimitsUpdatedAt: 2000,
        modelLimits: {
          gemini4neonxhigh: { limit: 512000, maxTokens: 1048576, displayName: 'Gemini 4 Neon (XHigh)' }
        }
      }), 'utf8');

      const mergedPluginLimits = await readFallbackPluginModelLimitsAsync(homeR33_PluginFallback, 'me@example.com');
      assert.strictEqual(mergedPluginLimits.gemini4neonxhigh?.limit, 512000, 'Newer plugin_data quota_cache must win on overlapping modelLimits');
      assert.strictEqual(mergedPluginLimits.clionlymodel?.limit, 300000, 'Non-overlapping entries from older plugin_data must be preserved');

      // E2E 第 0 輪（無 token 且 real_quota_cache.json modelLimits 為空）仍透過 plugin_data 退讓顯示 0 / 512.0k
      const resTurn0Fallback = await runStatusline({
        version: '1.5.29',
        email: 'me@example.com',
        conversation_id: 'conv-r33-plugin-fallback-turn0',
        model: { id: 'Gemini 4 Neon (XHigh)', display_name: 'Gemini 4 Neon (XHigh)' },
        context_window: { total_input_tokens: 0, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_PluginFallback);
      assert.strictEqual(resTurn0Fallback.code, 0);
      assert.ok(stripAnsi(resTurn0Fallback.stdout).includes('0 / 512.0k'), `Turn 0 Neon must resolve 512.0k from plugin_data fallback! Got: "${stripAnsi(resTurn0Fallback.stdout).trim()}"`);

      // 異帳號隔離：切換至 other@example.com 時不得讀取 me@example.com 的 plugin_data modelLimits
      const otherAccountLimits = await readFallbackPluginModelLimitsAsync(homeR33_PluginFallback, 'other@example.com');
      assert.deepStrictEqual(otherAccountLimits, {}, 'Different-account plugin_data modelLimits must be ignored');
      const resOtherAccount = await runStatusline({
        version: '1.5.29',
        email: 'other@example.com',
        conversation_id: 'conv-r33-plugin-fallback-other',
        model: { id: 'Gemini 4 Neon (XHigh)', display_name: 'Gemini 4 Neon (XHigh)' },
        context_window: { total_input_tokens: 0, context_window_size: 1048576 },
        terminal_width: 120
      }, homeR33_PluginFallback);
      assert.strictEqual(resOtherAccount.code, 0);
      assert.ok(stripAnsi(resOtherAccount.stdout).includes('0 / 256.0k'), `Different-account session must ignore other user's plugin_data fallback! Got: "${stripAnsi(resOtherAccount.stdout).trim()}"`);
    } finally {
      try { rmSync(homeR33_PluginFallback, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    console.log("  -> Subtest 12 passed: plugin_data/quota_cache.json read-only modelLimits fallback and account isolation verified.");

    console.log("✅ Test R33 passed! (6-layer dynamic ceiling resolution, per-model/per-conversation step-up, modelLimits catalog, runtime maxContextTokens, agy >= 1.5.30 inference, plugin_data fallback, and overrides all verified)");

    // =========================================================================
    // Test Case R35: Orchestrator / Future Model Pool Mapping, Live Countdown Recalculation, and Expired Window Normalization
    // =========================================================================
    console.log("\n[Test R35] Verifying Orchestrator (Neon/Argon/Carbon), future model pool resolution, live countdown recalculation, and expired window reset...");

    // (1) E2E 完整重現本次缺陷：Orchestrator (Neon) + 過期 cache.models.orchestratorneon (0.45%, 73m 前, "55m") + 有效 cache.shortTerm.gemini (78.7%)
    const nowR35 = Date.now();
    const futureGemini5hResetR35 = new Date(nowR35 + (226 * 60 - 30) * 1000).toISOString();
    const futureGeminiWeeklyResetR35 = new Date(nowR35 + ((5 * 24 + 17) * 3600 - 30) * 1000).toISOString();
    const futureArgonWeeklyResetR35 = new Date(nowR35 + ((5 * 24 + 18) * 3600 - 30) * 1000).toISOString();
    const expired73MinAgoR35 = new Date(nowR35 - 73 * 60 * 1000).toISOString();
    const expectedHhMmR35 = formatAbsoluteResetTime(futureGemini5hResetR35, 'smart', nowR35);

    const reproCacheR35 = {
      updatedAt: nowR35 - 3000,
      lsUpdatedAt: nowR35 - 3000,
      lastAgentState: 'working',
      lastOutputTokens: 2481,
      lastTotalTokens: 69401,
      models: {
        orchestratorneon: {
          name: 'Orchestrator (Neon)',
          remaining_percentage: 0.45191334,
          reset_time: expired73MinAgoR35,
          refreshes_in: '55m'
        }
      },
      shortTerm: {
        gemini: {
          remaining_percentage: 78.711426,
          reset_time: futureGemini5hResetR35,
          refreshes_in: '1h 11m' // 故意放入過時倒數，驗證呈現端依 reset_time 即時重算為 3h 46m
        },
        '3p': {
          remaining_percentage: 0,
          reset_time: new Date(nowR35 + 150 * 60 * 1000).toISOString(),
          refreshes_in: '2h 30m'
        }
      },
      weekly: {
        gemini: {
          remaining_percentage: 24.837768,
          reset_time: futureGeminiWeeklyResetR35,
          refreshes_in: '5d 17h',
          window: 'weekly'
        },
        'gemini-argon-wtu': {
          remaining_percentage: 48.38988,
          reset_time: futureArgonWeeklyResetR35,
          refreshes_in: '5d 18h',
          window: 'weekly'
        }
      }
    };

    const settingsR35 = {
      ui: {
        language: 'zh-tw',
        footer: {
          items: [
            'quota', 'quota-bar', 'quota-reset-countdown', 'quota-reset-time',
            'quota-weekly'
          ],
          timeFormat: 'smart'
        }
      }
    };

    const homeR35Repro = makeTempHome(reproCacheR35, settingsR35);
    try {
      const resNeon = await runStatusline({
        model: { id: 'Orchestrator (Neon)', display_name: 'Orchestrator (Neon)' },
        agent_state: 'working',
        context_window: { total_input_tokens: 66920, total_output_tokens: 2481 },
        terminal_width: 240
      }, homeR35Repro);
      const plainNeon = stripAnsi(resNeon.stdout).trim();
      assert.strictEqual(resNeon.code, 0);
      assert.ok(plainNeon.includes('五小時可用: 79%'), `Orchestrator (Neon) must use shortTerm.gemini (79%), got: "${plainNeon}"`);
      assert.ok(plainNeon.includes('五小時倒數: 3h 46m'), `Countdown must recalculate from reset_time to 3h 46m, got: "${plainNeon}"`);
      assert.ok(plainNeon.includes(`五小時重置: ${expectedHhMmR35}`), `Reset time must show ${expectedHhMmR35}, got: "${plainNeon}"`);
      assert.ok(!plainNeon.includes('五小時可用: 0%'), `Must NOT render stale 0% snapshot! Got: "${plainNeon}"`);
      assert.ok(!plainNeon.includes('55m'), `Must NOT render frozen 55m countdown! Got: "${plainNeon}"`);

      // (2A) Orchestrator (Argon)、Orchestrator (Carbon)、Gemini 4 Carbon 端對端顯示驗證
      for (const modelName of ['Orchestrator (Argon)', 'Orchestrator (Carbon)', 'Gemini 4 Carbon']) {
        const resModel = await runStatusline({
          model: { id: modelName, display_name: modelName },
          agent_state: 'working',
          context_window: { total_input_tokens: 66920, total_output_tokens: 2481 },
          terminal_width: 240
        }, homeR35Repro);
        const plainModel = stripAnsi(resModel.stdout).trim();
        assert.strictEqual(resModel.code, 0);
        assert.ok(plainModel.includes('五小時可用: 79%'), `${modelName} must resolve 5h quota to 79%, got: "${plainModel}"`);
        assert.ok(plainModel.includes('五小時倒數: 3h 46m'), `${modelName} must resolve 5h countdown to 3h 46m, got: "${plainModel}"`);
        assert.ok(plainModel.includes('七日內可用: 25%'), `${modelName} must resolve weekly quota to 25%, got: "${plainModel}"`);
      }
    } finally {
      try { rmSync(homeR35Repro, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // (2B) 四層配額池解析與未來新模型自動適配驗證
    assert.strictEqual(resolveQuotaPool('Orchestrator (Claude)'), '3p', 'Orchestrator (Claude) must map to 3p');
    assert.strictEqual(
      resolveQuotaPool('Orchestrator (Carbon)', {
        modelPools: { orchestratorcarbon: 'carbon' }
      }),
      'carbon',
      'Layer 1 dynamic modelPools must take priority over Layer 4 fallback'
    );
    assert.strictEqual(
      resolveQuotaPool('Project Future', {
        modelLimits: {
          projectfuture: { slug: 'gemini-pro-orchestrator-future', model: 'MODEL_PLACEHOLDER_M999', displayName: 'Project Future' }
        }
      }),
      'gemini',
      'Layer 3 catalog slug must map unknown display name to gemini'
    );
    assert.strictEqual(resolveQuotaPool('Nova Pro', { modelPools: { novapro: 'nova' } }), 'nova');

    // E2E 驗證未來新模型獨立池 (Nova Pro -> nova-5h / nova-weekly)
    const futureNova5h = new Date(nowR35 + (95 * 60 - 30) * 1000).toISOString();
    const futureNovaWeekly = new Date(nowR35 + ((3 * 24 + 5) * 3600 - 30) * 1000).toISOString();
    const homeR35Future = makeTempHome({
      updatedAt: nowR35,
      lsUpdatedAt: nowR35,
      modelPools: { novapro: 'nova' },
      shortTerm: {
        gemini: { remaining_percentage: 20, reset_time: futureGemini5hResetR35 },
        nova: { remaining_percentage: 91, reset_time: futureNova5h }
      },
      weekly: {
        gemini: { remaining_percentage: 15, reset_time: futureGeminiWeeklyResetR35, window: 'weekly' },
        nova: { remaining_percentage: 86, reset_time: futureNovaWeekly, window: 'weekly' }
      }
    }, settingsR35);
    try {
      const resNova = await runStatusline({
        model: { id: 'Nova Pro', display_name: 'Nova Pro' },
        terminal_width: 240
      }, homeR35Future);
      const plainNova = stripAnsi(resNova.stdout).trim();
      assert.strictEqual(resNova.code, 0);
      assert.ok(plainNova.includes('五小時可用: 91%'), `Future Nova Pro must resolve dynamic nova 5h pool (91%), got: "${plainNova}"`);
      assert.ok(plainNova.includes('五小時倒數: 1h 35m'), `Future Nova Pro must calculate nova 5h countdown (1h 35m), got: "${plainNova}"`);
      assert.ok(plainNova.includes('七日內可用: 86%'), `Future Nova Pro must resolve dynamic nova weekly pool (86%), got: "${plainNova}"`);
    } finally {
      try { rmSync(homeR35Future, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // (3) extractMetricsAsync 呈現層即時重算倒數（不使用靜態舊 refreshes_in）
    const recalcReset = new Date(nowR35 + (30 * 60 - 15) * 1000).toISOString();
    const homeR35Metrics = makeTempHome({}, {});
    try {
      const metricsRecalc = await withHomeEnv(homeR35Metrics, () => extractMetricsAsync(
        { model: { display_name: 'Orchestrator (Neon)' } },
        'zh-tw',
        'Orchestrator (Neon)',
        null,
        {},
        { remaining_percentage: 60, reset_time: recalcReset, refreshes_in: '4h 50m' },
        { totalInput: 0, contextSize: 1048576, effectiveTokenCeiling: 512000, usedPctNum: 0 },
        { remaining_percentage: 80, reset_time: recalcReset, refreshes_in: '6d 12h' },
        { footerItems: ['quota', 'quota-reset-countdown', 'quota-weekly-countdown'] }
      ));
      assert.strictEqual(metricsRecalc.countdownVal, '30m', 'extractMetricsAsync must dynamically compute 30m instead of frozen 4h 50m');
      assert.strictEqual(metricsRecalc.weeklyCountdownVal, '30m', 'extractMetricsAsync must dynamically compute weekly countdown too');
    } finally {
      try { rmSync(homeR35Metrics, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // (4) 60 秒寬限期、逾寬限期自動重置與新週期立即覆蓋（Unit + E2E）
    assert.strictEqual(EXPIRED_RESET_GRACE_MS, 60000);
    const expired30sIso = new Date(nowR35 - 30 * 1000).toISOString();
    const expired90sIso = new Date(nowR35 - 90 * 1000).toISOString();

    const inGraceEntry = normalizeResolvedQuotaEntry(
      { remaining_percentage: 12, reset_time: expired30sIso, refreshes_in: '55m' },
      nowR35
    );
    assert.strictEqual(inGraceEntry.remaining_percentage, 12, 'Within 60s grace period, percentage must remain 12');
    assert.strictEqual(inGraceEntry.refreshes_in, 'now', 'Within 60s grace period, countdown must be now');

    const beyondGraceEntry = normalizeResolvedQuotaEntry(
      { remaining_percentage: 12, reset_time: expired90sIso, refreshes_in: '55m' },
      nowR35
    );
    assert.strictEqual(beyondGraceEntry.remaining_percentage, 100, 'Beyond 60s grace period, percentage must reset to 100');
    assert.strictEqual(beyondGraceEntry.refreshes_in, '', 'Beyond 60s grace period, refreshes_in must be cleared');
    assert.strictEqual(beyondGraceEntry.reset_time, undefined, 'Beyond 60s grace period, stale reset_time must be cleared');

    // E2E 4A: 過期 30 秒（寬限期內）顯示原百分比 + now，並將 lastPollAttemptAt 寫入磁碟（觸發重查）
    const cacheGrace30s = {
      updatedAt: nowR35 - 2000,
      lsUpdatedAt: nowR35 - 2000,
      lastPollAttemptAt: 0,
      shortTerm: {
        gemini: { remaining_percentage: 12, reset_time: expired30sIso, refreshes_in: '10m' }
      },
      weekly: {
        gemini: { remaining_percentage: 40, reset_time: futureGeminiWeeklyResetR35, window: 'weekly' }
      }
    };
    const homeR35Grace = makeTempHome(cacheGrace30s, settingsR35);
    try {
      const resGrace = await runStatusline({
        model: { id: 'Orchestrator (Neon)', display_name: 'Orchestrator (Neon)' },
        terminal_width: 240
      }, homeR35Grace);
      const plainGrace = stripAnsi(resGrace.stdout).trim();
      assert.strictEqual(resGrace.code, 0);
      assert.ok(plainGrace.includes('五小時可用: 12%'), `Within grace period must keep 12%, got: "${plainGrace}"`);
      assert.ok(plainGrace.includes('五小時倒數: now'), `Within grace period must display countdown 'now', got: "${plainGrace}"`);
      const persistedGrace = JSON.parse(readFileSync(join(homeR35Grace, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.ok(persistedGrace.lastPollAttemptAt > 0, 'Expired active quota must trigger poll attempt and persist lastPollAttemptAt');
    } finally {
      try { rmSync(homeR35Grace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // E2E 4B & 4C: 過期 90 秒（無更新來源）自動重置為 100% / 無 / 無；隨後收到新週期 meta.quota 立即恢復為 85%
    const cacheExpired90s = {
      updatedAt: nowR35 - 2000,
      lsUpdatedAt: nowR35 - 2000,
      shortTerm: {
        gemini: { remaining_percentage: 0.45, reset_time: expired90sIso, refreshes_in: '55m' }
      },
      weekly: {
        gemini: { remaining_percentage: 40, reset_time: futureGeminiWeeklyResetR35, window: 'weekly' }
      }
    };
    const homeR35Expired = makeTempHome(cacheExpired90s, settingsR35);
    try {
      const resExpired = await runStatusline({
        model: { id: 'Orchestrator (Neon)', display_name: 'Orchestrator (Neon)' },
        terminal_width: 240
      }, homeR35Expired);
      const plainExpired = stripAnsi(resExpired.stdout).trim();
      assert.strictEqual(resExpired.code, 0);
      assert.ok(plainExpired.includes('五小時可用: 100%'), `Beyond grace period without refresh must reset to 100%, got: "${plainExpired}"`);
      assert.ok(plainExpired.includes('五小時倒數: 無'), `Beyond grace period countdown must show 無, got: "${plainExpired}"`);
      assert.ok(plainExpired.includes('五小時重置: 無'), `Beyond grace period reset time must show 無, got: "${plainExpired}"`);

      // 4C: 收到新週期 meta.quota (85%, 未來 5 小時) 立即覆蓋過期磁碟快取
      const resRecovered = await runStatusline({
        model: { id: 'Orchestrator (Neon)', display_name: 'Orchestrator (Neon)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.85, reset_in_seconds: 18000 },
          'gemini-weekly': { remaining_fraction: 0.40, reset_in_seconds: 400000 }
        },
        terminal_width: 240
      }, homeR35Expired);
      const plainRecovered = stripAnsi(resRecovered.stdout).trim();
      assert.strictEqual(resRecovered.code, 0);
      assert.ok(plainRecovered.includes('五小時可用: 85%'), `New meta.quota cycle must supersede expired cache and show 85%, got: "${plainRecovered}"`);
      assert.ok(plainRecovered.includes('五小時倒數: 5h'), `New meta.quota cycle countdown must show 5h, got: "${plainRecovered}"`);
    } finally {
      try { rmSync(homeR35Expired, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 確認 resolveModelQuota / resolveWeeklyQuota 亦尊重確定性 now 參數與跨期退讓
    const resolvedUnitExpired = resolveModelQuota('Orchestrator (Neon)', {
      models: { orchestratorneon: { remaining_percentage: 0.45, reset_time: expired90sIso } }
    }, null, nowR35);
    assert.strictEqual(resolvedUnitExpired.remaining_percentage, 100);
    const resolvedUnitWeekly = resolveWeeklyQuota('Orchestrator (Neon)', {
      weekly: { gemini: { remaining_percentage: 33, reset_time: futureGeminiWeeklyResetR35, window: 'weekly' } }
    }, null, nowR35);
    assert.strictEqual(resolvedUnitWeekly.remaining_percentage, 33);

    console.log("✅ Test R35 passed! (Orchestrator Neon/Argon/Carbon, future model dynamic pools, live countdown, grace period, and expired auto-reset verified)");

    // ----------------------------------------------------
    // Test Case R36: Prompt Cache Hit Rate Calculation, ctx Persistence & Transcript Fallback
    // ----------------------------------------------------
    console.log("\n[Test R36] Verifying normalizeUsageSnapshot, computeCacheHitRatePure, ctx_<id>.json preservation & transcript fallback...");
    const snakeUsage = normalizeUsageSnapshot({
      input_tokens: 150,
      output_tokens: 45,
      cache_read_input_tokens: 2800,
      cache_creation_input_tokens: 50
    });
    assert.deepStrictEqual(snakeUsage, {
      inputTokens: 150,
      outputTokens: 45,
      thinkingOutputTokens: 0,
      responseOutputTokens: 0,
      cacheReadTokens: 2800,
      cacheCreationTokens: 50
    });

    const camelUsage = normalizeUsageSnapshot({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 700,
      cacheWriteTokens: 200
    });
    assert.strictEqual(camelUsage.cacheCreationTokens, 200);
    assert.strictEqual(normalizeUsageSnapshot(null), null);

    const extractedMetaUsage = extractMetaCurrentUsage({
      context_window: {
        current_usage: {
          input_tokens: 50,
          cache_read_input_tokens: 850,
          cache_creation_input_tokens: 100
        }
      }
    });
    assert.deepStrictEqual(extractedMetaUsage, {
      inputTokens: 50,
      outputTokens: 0,
      thinkingOutputTokens: 0,
      responseOutputTokens: 0,
      cacheReadTokens: 850,
      cacheCreationTokens: 100
    });

    const hitRes = computeCacheHitRatePure(extractedMetaUsage);
    assert.strictEqual(hitRes.hasData, true);
    assert.strictEqual(hitRes.cacheHitRatePct, 85);
    assert.strictEqual(hitRes.totalPromptInput, 1000);
    assert.strictEqual(hitRes.cacheReadTokens, 850);
    assert.strictEqual(hitRes.uncachedInputTokens, 50);
    assert.strictEqual(hitRes.cacheCreationTokens, 100);

    const emptyRes = computeCacheHitRatePure({ inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
    assert.strictEqual(emptyRes.hasData, false);
    assert.strictEqual(emptyRes.cacheHitRatePct, null);
    assert.strictEqual(computeCacheHitRatePure(null).cacheHitRatePct, null);

    const homeR36 = makeTempHome({}, { ui: { language: 'us', footer: { items: ['cache-hit', 'cache-hit-bar'] } } });
    const origHomeR36 = process.env.HOME;
    const origProfileR36 = process.env.USERPROFILE;
    try {
      process.env.HOME = homeR36;
      process.env.USERPROFILE = homeR36;

      // 36A: Persist current_usage to ctx_<id>.json without overwriting total_input_tokens
      const ctxDirR36 = join(homeR36, '.gemini', 'tmp');
      mkdirSync(ctxDirR36, { recursive: true });
      const convPersist = 'conv-r36-persist';
      const ctxPersistPath = join(ctxDirR36, `ctx_${convPersist}.json`);
      writeFileSync(ctxPersistPath, JSON.stringify({ total_input_tokens: 42000, context_window_size: 1048576 }), 'utf8');

      const resWithUsage = await calculateContextUsageAsync({
        context_window: {
          context_window_size: 1048576,
          current_usage: { input_tokens: 100, cache_read_input_tokens: 850, cache_creation_input_tokens: 50 }
        }
      }, convPersist, {}, {}, { allowTranscriptFallback: false });
      assert.strictEqual(resWithUsage.totalInput, 42000, 'current_usage persistence must not clobber total_input_tokens');
      assert.strictEqual(resWithUsage.cacheHitRatePct, 85);

      const savedPersist = JSON.parse(readFileSync(ctxPersistPath, 'utf8'));
      assert.strictEqual(savedPersist.total_input_tokens, 42000);
      assert.strictEqual(savedPersist.current_usage.cacheReadTokens, 850);
      assert.strictEqual(savedPersist.current_usage.cacheCreationTokens, 50);

      // Next turn without meta.context_window.current_usage reads persisted current_usage from ctx_<id>.json
      const resFromCtx = await calculateContextUsageAsync({}, convPersist, {}, {}, { allowTranscriptFallback: false });
      assert.strictEqual(resFromCtx.totalInput, 42000);
      assert.strictEqual(resFromCtx.cacheHitRatePct, 85);

      // 36B: Legacy ctx_<id>.json (only total_input_tokens) without transcript yields cacheHitRatePct === null
      const convLegacy = 'conv-r36-legacy';
      writeFileSync(join(ctxDirR36, `ctx_${convLegacy}.json`), JSON.stringify({ total_input_tokens: 18500 }), 'utf8');
      const resLegacy = await calculateContextUsageAsync({}, convLegacy, {}, {}, { allowTranscriptFallback: true });
      assert.strictEqual(resLegacy.totalInput, 18500);
      assert.strictEqual(resLegacy.cacheHitRatePct, null, 'Legacy ctx without usage breakdown must return null cacheHitRatePct');

      // 36C: Transcript fallback reads latest usage entry when allowTranscriptFallback: true
      const convTranscript = 'conv-r36-transcript';
      const logsDirR36 = join(homeR36, '.gemini', 'antigravity-cli', 'brain', convTranscript, '.system_generated', 'logs');
      mkdirSync(logsDirR36, { recursive: true });
      const transcriptLines = [
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', input_tokens: 500, cache_read_tokens: 500, cache_creation_tokens: 0, created_at: '2026-12-01T10:00:00Z' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', input_tokens: 50, cache_read_tokens: 900, cache_creation_tokens: 50, created_at: '2026-12-01T10:01:00Z' })
      ].join('\n') + '\n';
      writeFileSync(join(logsDirR36, 'transcript.jsonl'), transcriptLines, 'utf8');

      const resTranscriptOff = await calculateContextUsageAsync({}, convTranscript, {}, {}, { allowTranscriptFallback: false });
      assert.strictEqual(resTranscriptOff.cacheHitRatePct, null, 'allowTranscriptFallback: false must skip reading transcript.jsonl');

      const resTranscriptOn = await calculateContextUsageAsync({}, convTranscript, {}, {}, { allowTranscriptFallback: true });
      assert.strictEqual(resTranscriptOn.cacheHitRatePct, 90, 'allowTranscriptFallback: true must compute cacheHitRatePct from last transcript usage');

      // 36D: Identical current_usage must NOT bump current_usage_updated_at on repeated turns
      const fixedTs = 1700000000000;
      const diskBeforeRepeat = JSON.parse(readFileSync(ctxPersistPath, 'utf8'));
      writeFileSync(ctxPersistPath, JSON.stringify({ ...diskBeforeRepeat, current_usage_updated_at: fixedTs }), 'utf8');
      await calculateContextUsageAsync({
        context_window: {
          context_window_size: 1048576,
          current_usage: { input_tokens: 100, cache_read_input_tokens: 850, cache_creation_input_tokens: 50 }
        }
      }, convPersist, {}, {}, { allowTranscriptFallback: false });
      const diskAfterRepeat = JSON.parse(readFileSync(ctxPersistPath, 'utf8'));
      assert.strictEqual(diskAfterRepeat.current_usage_updated_at, fixedTs, 'Identical current_usage must not bump current_usage_updated_at');

      // 36E: Explicit meta.transcript_path works even with conversationId='default', supports cache_write_tokens, and sanitizes path traversal
      const writeAliasUsage = normalizeUsageSnapshot({ input_tokens: 200, cache_read_input_tokens: 600, cache_write_tokens: 200 });
      assert.strictEqual(writeAliasUsage.cacheCreationTokens, 200);
      const explicitTrPath = join(logsDirR36, 'explicit_transcript.jsonl');
      writeFileSync(
        explicitTrPath,
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 200, cache_read_tokens: 600, cache_write_tokens: 200 }) + '\n',
        'utf8'
      );
      const resExplicitPath = await calculateContextUsageAsync({ transcript_path: explicitTrPath }, 'default', {}, {}, { allowTranscriptFallback: true });
      assert.strictEqual(resExplicitPath.cacheHitRatePct, 60, 'Explicit meta.transcript_path must work even when conversationId is default');

      await calculateContextUsageAsync({
        context_window: { current_usage: { input_tokens: 10, cache_read_input_tokens: 90 } }
      }, '../escaped', {}, {}, { allowTranscriptFallback: false });
      const sanitizedDisk = JSON.parse(readFileSync(join(ctxDirR36, 'ctx_escaped.json'), 'utf8'));
      assert.strictEqual(sanitizedDisk.current_usage.cacheReadTokens, 90, 'Path traversal characters in conversationId must be sanitized');

      // 36F: Orphan current_usage_updated_at must NOT beat valid transcript.jsonl, and meta.session_id acts as fallback
      const convOrphanTs = 'conv-r36-orphan-ts';
      const orphanLogsDir = join(homeR36, '.gemini', 'antigravity-cli', 'brain', convOrphanTs, '.system_generated', 'logs');
      mkdirSync(orphanLogsDir, { recursive: true });
      writeFileSync(join(ctxDirR36, `ctx_${convOrphanTs}.json`), JSON.stringify({
        context_window_size: 256000,
        current_usage: { input_tokens: 0, output_tokens: 200 },
        current_usage_updated_at: 9999999999999
      }), 'utf8');
      writeFileSync(
        join(orphanLogsDir, 'transcript.jsonl'),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          input_tokens: 100,
          cache_read_tokens: 900,
          output_tokens: 50,
          created_at: '2026-12-01T10:00:00Z'
        }) + '\n',
        'utf8'
      );
      const resOrphanTs = await calculateContextUsageAsync({}, convOrphanTs, {}, {}, { allowTranscriptFallback: true });
      assert.strictEqual(resOrphanTs.cacheHitRatePct, 90, 'Orphan current_usage_updated_at must not suppress valid transcript usage');

      const sessionFallbackUsage = await readLatestTranscriptUsageAsync({
        meta: { session_id: convTranscript },
        homeDir: homeR36
      });
      assert.strictEqual(sessionFallbackUsage?.cacheReadTokens, 900, 'readLatestTranscriptUsageAsync must fall back to meta.session_id');

      const r36SettingsPath = join(homeR36, '.gemini', 'antigravity-cli', 'settings.json');
      writeFileSync(r36SettingsPath, JSON.stringify({
        ui: { language: 'us', footer: { items: ['model-name', 'cache-hit+bar'], labelStyle: 'text' } }
      }), 'utf8');
      const sessionStatusRes = await runStatusline(
        { session_id: convTranscript, model: { display_name: 'Gemini 4 Flash' } },
        homeR36
      );
      assert.strictEqual(sessionStatusRes.code, 0, `runStatusline session_id fallback failed: ${sessionStatusRes.stderr}`);
      assert.ok(stripAnsi(sessionStatusRes.stdout).includes('90.0%'), `Expected 90.0% from session_id transcript fallback, got: ${stripAnsi(sessionStatusRes.stdout)}`);

      // 36G: camelCase InputTokens aliases + causal inversion regression
      const camelInputRes = computeCacheHitRatePure({ inputTokens: 100, cacheReadInputTokens: 700, cacheCreationInputTokens: 200 });
      assert.strictEqual(camelInputRes.cacheHitRatePct, 70);

      const convInversionR36 = 'conv-r36-inversion';
      const invLogsDirR36 = join(homeR36, '.gemini', 'antigravity-cli', 'brain', convInversionR36, '.system_generated', 'logs');
      mkdirSync(invLogsDirR36, { recursive: true });
      const invT0 = Date.parse('2026-12-06T10:00:00Z');
      const invT1 = Date.parse('2026-12-06T10:01:00Z');
      writeFileSync(join(invLogsDirR36, 'transcript.jsonl'), [
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', input_tokens: 50, cache_read_tokens: 950, output_tokens: 10, created_at: new Date(invT0).toISOString() }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', input_tokens: 350, cache_read_tokens: 650, output_tokens: 10, created_at: new Date(invT1).toISOString() })
      ].join('\n') + '\n', 'utf8');
      writeFileSync(join(ctxDirR36, `ctx_${convInversionR36}.json`), JSON.stringify({
        context_window_size: 256000,
        runtime_usage: { inputTokens: 50, cacheReadTokens: 950, cacheCreationTokens: 0, outputTokens: 10, thinkingOutputTokens: 5, responseOutputTokens: 5 },
        runtime_usage_updated_at: invT1 + 30_000
      }), 'utf8');
      const resInvR36 = await calculateContextUsageAsync({}, convInversionR36, {}, {}, { allowTranscriptFallback: true, includeCumulativeCacheHit: true });
      assert.strictEqual(resInvR36.cacheHitRatePct, 65, 'Causal history in transcript must beat inverted runtime_usage_updated_at');
      assert.strictEqual(resInvR36.cacheHitTotalRatePct, 80, 'Cumulative cache hit rate across turn 1 (950/1000) and turn 2 (650/1000) must equal 80%');

      console.log("✅ Test R36 passed! (Cache Hit Rate unit, ctx_<id>.json preservation, legacy null handling, and transcript fallback verified)");
    } finally {
      if (origHomeR36 === undefined) delete process.env.HOME; else process.env.HOME = origHomeR36;
      if (origProfileR36 === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfileR36;
      try { rmSync(homeR36, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // =========================================================================
    // Test R37: Account switching quota cache isolation (Issue #49)
    // =========================================================================
    console.log("\n[Test R37] Verifying account switching quota cache isolation across triggerQuotaUpdateIfNeededAsync, statusline-quota.mjs, account.mjs, and probes.mjs...");
    const nowR37 = Date.now();
    const accAResetR37 = new Date(nowR37 + (6 * 24 + 2) * 3600 * 1000).toISOString();
    const accBResetR37 = new Date(nowR37 + (4 * 24 + 11) * 3600 * 1000 - 30 * 1000).toISOString();
    const accAShortR37 = new Date(nowR37 + 4 * 3600 * 1000).toISOString();
    const accBShortR37 = new Date(nowR37 + 2 * 3600 * 1000 - 30 * 1000).toISOString();

    // 37A: E2E statusline-quota.mjs + triggerQuotaUpdateIfNeededAsync with mock fetch-local-quota.mjs
    const cacheAccountAR37 = {
      email: 'accountA@example.com',
      planTier: 'Google AI Ultra',
      updatedAt: nowR37 - 3000, // within 15s cooldown -> must still trigger on account change
      lsUpdatedAt: nowR37 - 3000,
      shortTerm: { gemini: { remaining_percentage: 98, reset_time: accAShortR37, refreshes_in: '4h' } },
      weekly: {
        gemini: { remaining_percentage: 100, reset_time: accAResetR37, refreshes_in: '6d 2h', window: 'weekly' },
        '3p': { remaining_percentage: 25, reset_time: accAResetR37, refreshes_in: '6d 2h', window: 'weekly' }
      }
    };
    const settingsR37 = {
      ui: {
        language: 'us',
        footer: { items: ['quota', 'quota-weekly', 'quota-weekly-countdown', 'plan-tier', 'account-email'] }
      }
    };
    const homeR37A = makeTempHome(cacheAccountAR37, settingsR37);
    try {
      const hooksDirR37 = join(homeR37A, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR37, { recursive: true });
      const targetCacheR37 = join(homeR37A, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR37, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR37}", JSON.stringify({
  email: 'accountB@example.com',
  planTier: 'Google AI Pro',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: { gemini: { remaining_percentage: 72, reset_time: ${JSON.stringify(accBShortR37)} } },
  weekly: { gemini: { remaining_percentage: 33.8, reset_time: ${JSON.stringify(accBResetR37)}, window: 'weekly' } },
  models: {},
  modelPools: {},
  modelLimits: {}
}, null, 2), 'utf8');
`, 'utf8');

      const resR37A = await runStatusline({
        email: 'accountB@example.com',
        model: { display_name: 'Gemini 3.8 Flash (High)' },
        terminal_width: 220
      }, homeR37A);
      const plainR37A = stripAnsi(resR37A.stdout).trim();
      assert.strictEqual(resR37A.code, 0);
      assert.ok(plainR37A.includes('72%'), `Must show Account B 5h 72%, got: "${plainR37A}"`);
      assert.ok(plainR37A.includes('34%'), `Must show Account B weekly 34% instead of Account A 100%, got: "${plainR37A}"`);
      assert.ok(plainR37A.includes('4d 11h'), `Must show Account B 4d 11h instead of Account A 6d 2h, got: "${plainR37A}"`);
      assert.ok(plainR37A.includes('Google AI Pro'), `Must show Account B planTier, got: "${plainR37A}"`);
      assert.ok(!plainR37A.includes('Google AI Ultra'), `Must not leak Account A planTier, got: "${plainR37A}"`);

      // Direct unit check on triggerQuotaUpdateIfNeededAsync in-memory merge
      const inMemAccA = {
        email: 'accountA@example.com',
        planTier: 'Google AI Ultra',
        updatedAt: nowR37 - 2000,
        lsUpdatedAt: nowR37 - 2000,
        shortTerm: { gemini: { remaining_percentage: 98, reset_time: accAShortR37 } },
        weekly: {
          gemini: { remaining_percentage: 100, reset_time: accAResetR37, window: 'weekly' },
          '3p': { remaining_percentage: 25, reset_time: accAResetR37, window: 'weekly' }
        },
        models: { oldm: { remaining_percentage: 10 } }
      };
      const triggerResR37 = await triggerQuotaUpdateIfNeededAsync(
        inMemAccA,
        { email: 'accountB@example.com' },
        {
          cachePath: join(homeR37A, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR37, 'fetch-local-quota.mjs'),
          waitMs: 800
        }
      );
      assert.strictEqual(triggerResR37.freshlyFetchedFromLs, true);
      assert.strictEqual(triggerResR37.cache.email, 'accountB@example.com');
      assert.strictEqual(triggerResR37.cache.weekly.gemini.remaining_percentage, 33.8);
      assert.strictEqual(triggerResR37.cache.weekly['3p'], undefined, 'triggerQuotaUpdateIfNeededAsync must not merge Account A 3p bucket into Account B');
      assert.strictEqual(triggerResR37.cache.models.oldm, undefined, 'triggerQuotaUpdateIfNeededAsync must not merge Account A models into Account B');
    } finally {
      try { rmSync(homeR37A, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 37B: E2E meta.quota + meta.email switching replaces old cache immediately without merging
    const homeR37B = makeTempHome({
      email: 'accountA@example.com',
      planTier: 'Google AI Ultra',
      updatedAt: nowR37 - 1000,
      shortTerm: { gemini: { remaining_percentage: 99, reset_time: accAShortR37 } },
      weekly: {
        gemini: { remaining_percentage: 100, reset_time: accAResetR37, window: 'weekly' },
        '3p': { remaining_percentage: 15, reset_time: accAResetR37, window: 'weekly' }
      }
    }, settingsR37);
    try {
      const resR37B = await runStatusline({
        email: 'accountB@example.com',
        plan_tier: 'Google AI Pro',
        model: { display_name: 'Claude Opus 5.5 (Medium)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.65, reset_in_seconds: 7200 },
          'gemini-weekly': { remaining_fraction: 0.338, reset_in_seconds: (4 * 24 + 11) * 3600 }
        },
        terminal_width: 220
      }, homeR37B);
      const plainR37B = stripAnsi(resR37B.stdout).trim();
      assert.strictEqual(resR37B.code, 0);
      assert.ok(plainR37B.includes('34%'), `meta.quota switch must render 34%, got: "${plainR37B}"`);
      assert.ok(plainR37B.includes('4d 11h'), `meta.quota switch must render 4d 11h, got: "${plainR37B}"`);
      assert.ok(!plainR37B.includes('15%'), `Account A 3p 15% must not leak to Claude model after switch, got: "${plainR37B}"`);
      assert.ok(plainR37B.includes('Google AI Pro'), `Must display Account B planTier, got: "${plainR37B}"`);

      const diskR37B = JSON.parse(readFileSync(join(homeR37B, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskR37B.email, 'accountB@example.com');
      assert.strictEqual(diskR37B.weekly['3p'], undefined, 'Disk cache must discard Account A 3p bucket');
      assert.ok(Math.abs(diskR37B.weekly.gemini.remaining_percentage - 33.8) < 1e-6);
    } finally {
      try { rmSync(homeR37B, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 37C: E2E meta.email switch WITHOUT meta.quota and WITHOUT LS updater must not leak Account A quota or planTier
    const homeR37C = makeTempHome({
      email: 'accountA@example.com',
      planTier: 'Google AI Ultra',
      updatedAt: nowR37 - 1000,
      shortTerm: { gemini: { remaining_percentage: 55, reset_time: accAShortR37 } },
      weekly: { gemini: { remaining_percentage: 100, reset_time: accAResetR37, refreshes_in: '6d 2h', window: 'weekly' } }
    }, settingsR37);
    try {
      writeFileSync(join(homeR37C, '.gemini', 'tmp', 'account_meta_cache.json'), JSON.stringify({
        email: 'accountA@example.com',
        planTier: 'Google AI Ultra'
      }), 'utf8');
      const resR37C = await runStatusline({
        email: 'accountB@example.com',
        model: { display_name: 'Gemini 3.8 Flash (High)' },
        terminal_width: 220
      }, homeR37C);
      const plainR37C = stripAnsi(resR37C.stdout).trim();
      assert.strictEqual(resR37C.code, 0);
      assert.ok(!plainR37C.includes('55%'), `Must not leak Account A 5h 55%, got: "${plainR37C}"`);
      assert.ok(!plainR37C.includes('6d 2h'), `Must not leak Account A 6d 2h, got: "${plainR37C}"`);
      assert.ok(!plainR37C.includes('Google AI Ultra'), `Must not leak Account A planTier, got: "${plainR37C}"`);
      assert.ok(plainR37C.includes('accountB@example.com'), `Must display new account email, got: "${plainR37C}"`);
    } finally {
      try { rmSync(homeR37C, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 37D: Unit test manageAccountMetaCacheAsync & extractMetricsAsync cross-account planTier guard
    const homeR37D = mkdtempSync(join(os.tmpdir(), 'statusline-r37d-'));
    const origHomeR37D = process.env.HOME;
    const origProfileR37D = process.env.USERPROFILE;
    try {
      process.env.HOME = homeR37D;
      process.env.USERPROFILE = homeR37D;
      mkdirSync(join(homeR37D, '.gemini', 'tmp'), { recursive: true });
      writeFileSync(join(homeR37D, '.gemini', 'tmp', 'account_meta_cache.json'), JSON.stringify({
        email: 'accountA@example.com',
        planTier: 'Google AI Ultra'
      }), 'utf8');

      const updatedAcct = await manageAccountMetaCacheAsync(
        { email: 'accountB@example.com' },
        { allowCliLogScan: false }
      );
      assert.strictEqual(updatedAcct.email, 'accountB@example.com');
      assert.strictEqual(updatedAcct.planTier, undefined, 'manageAccountMetaCacheAsync must clear stale planTier on account switch');

      const metricsCrossAcct = await extractMetricsAsync(
        { email: 'accountB@example.com' },
        'us',
        'Gemini 3.8 Flash',
        { email: 'accountB@example.com' },
        { email: 'accountA@example.com', planTier: 'Google AI Ultra' },
        { remaining_percentage: 100, refreshes_in: '' },
        { totalInput: 0, contextSize: 1048576, effectiveTokenCeiling: 256000, usedPctNum: 0, cacheHitRatePct: null },
        { remaining_percentage: 100, refreshes_in: '' },
        { homeDir: homeR37D, footerItems: ['plan-tier', 'account-email'] }
      );
      assert.strictEqual(metricsCrossAcct.planTier, 'Unknown', 'extractMetricsAsync must not fall back to stale cachedAccount.planTier from another account');
      assert.strictEqual(metricsCrossAcct.accountEmail, 'accountB@example.com');

      // 37E: extractMetricsAsync must prefer meta.email/plan_tier over unpurged cache from another account
      const metricsMetaPriority = await extractMetricsAsync(
        { email: 'accountB@example.com', plan_tier: 'Google AI Pro' },
        'us',
        'Gemini 3.8 Flash',
        { email: 'accountA@example.com', planTier: 'Google AI Ultra' },
        { email: 'accountA@example.com', planTier: 'Google AI Ultra' },
        { remaining_percentage: 100, refreshes_in: '' },
        { totalInput: 0, contextSize: 1048576, effectiveTokenCeiling: 256000, usedPctNum: 0, cacheHitRatePct: null },
        { remaining_percentage: 100, refreshes_in: '' },
        { homeDir: homeR37D, footerItems: ['plan-tier', 'account-email'] }
      );
      assert.strictEqual(metricsMetaPriority.accountEmail, 'accountB@example.com', 'meta.email must override stale cache.email');
      assert.strictEqual(metricsMetaPriority.planTier, 'Google AI Pro', 'meta.plan_tier must override stale cache.planTier');
    } finally {
      if (origHomeR37D === undefined) delete process.env.HOME; else process.env.HOME = origHomeR37D;
      if (origProfileR37D === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfileR37D;
      try { rmSync(homeR37D, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 37F: Stale Account A cache (>15s) with recent lastPollAttemptAt (2s ago) must NOT shadow accountChangedInMeta
    const homeR37F = makeTempHome({
      email: 'accountA@example.com',
      updatedAt: nowR37 - 30000,
      lsUpdatedAt: nowR37 - 30000,
      lastPollAttemptAt: nowR37 - 2000,
      weekly: { gemini: { remaining_percentage: 100, reset_time: accAResetR37, window: 'weekly' } }
    }, settingsR37);
    try {
      const hooksDirR37F = join(homeR37F, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR37F, { recursive: true });
      const targetCacheR37F = join(homeR37F, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR37F, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR37F}", JSON.stringify({
  email: 'accountB@example.com',
  planTier: 'Google AI Pro',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: { gemini: { remaining_percentage: 66, reset_time: ${JSON.stringify(accBShortR37)} } },
  weekly: { gemini: { remaining_percentage: 42, reset_time: ${JSON.stringify(accBResetR37)}, window: 'weekly' } }
}, null, 2), 'utf8');
`, 'utf8');
      const triggerR37F = await triggerQuotaUpdateIfNeededAsync(
        {
          email: 'accountA@example.com',
          updatedAt: nowR37 - 30000,
          lsUpdatedAt: nowR37 - 30000,
          lastPollAttemptAt: nowR37 - 2000
        },
        { email: 'accountB@example.com' },
        {
          cachePath: join(homeR37F, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR37F, 'fetch-local-quota.mjs'),
          waitMs: 800
        }
      );
      assert.strictEqual(triggerR37F.freshlyFetchedFromLs, true, 'accountChangedInMeta must not be shadowed by stale ageMs>=15000 + recent lastPollAttemptAt');
      assert.strictEqual(triggerR37F.cache.email, 'accountB@example.com');
      assert.strictEqual(triggerR37F.cache.weekly.gemini.remaining_percentage, 42);
    } finally {
      try { rmSync(homeR37F, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 37G: Account switch with timedOut updater writes clean Account B skeleton (with updatedAt + needsInitialSync) instead of leaving Account A on disk
    const homeR37G = makeTempHome({
      email: 'accountA@example.com',
      planTier: 'Google AI Ultra',
      updatedAt: nowR37 - 2000,
      lsUpdatedAt: nowR37 - 2000,
      lastPollAttemptAt: nowR37 - 500,
      shortTerm: { gemini: { remaining_percentage: 99, reset_time: accAShortR37 } },
      weekly: { gemini: { remaining_percentage: 100, reset_time: accAResetR37, window: 'weekly' } }
    }, settingsR37);
    try {
      const hooksDirR37G = join(homeR37G, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR37G, { recursive: true });
      // Updater sleeps longer than waitMs so timedOut=true, and exits without writing
      writeFileSync(join(hooksDirR37G, 'fetch-local-quota.mjs'), `
setTimeout(() => process.exit(0), 600);
`, 'utf8');
      const resR37G = await runStatusline(
        { email: 'accountB@example.com', model: { display_name: 'Gemini 3.8 Flash' }, terminal_width: 200 },
        homeR37G,
        SCRIPT_PATH,
        { STATUSLINE_QUOTA_WAIT_MS: '60' }
      );
      assert.strictEqual(resR37G.code, 0);
      const diskR37G = JSON.parse(readFileSync(join(homeR37G, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskR37G.email, 'accountB@example.com', 'Timed-out account switch must overwrite stale Account A on disk');
      assert.strictEqual(diskR37G.needsInitialSync, true, 'Skeleton cache must carry needsInitialSync=true');
      assert.ok(typeof diskR37G.updatedAt === 'number' && diskR37G.updatedAt > 0, 'Skeleton cache must have updatedAt for 2.0 offline arbitration');
      assert.deepStrictEqual(diskR37G.weekly, {}, 'Skeleton cache must clear Account A weekly buckets');

      // Next frame (even within 15s, after 1.5s poll cooldown) with needsInitialSync must immediately accept fresh LS cache
      const targetCacheR37G = join(homeR37G, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR37G, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR37G}", JSON.stringify({
  email: 'accountB@example.com',
  updatedAt: now,
  lsUpdatedAt: now,
  weekly: { gemini: { remaining_percentage: 51, reset_time: ${JSON.stringify(accBResetR37)}, window: 'weekly' } }
}, null, 2), 'utf8');
`, 'utf8');
      const skeletonExpiredPoll = { ...diskR37G, lastPollAttemptAt: Date.now() - 2000 };
      const triggerFollowup = await triggerQuotaUpdateIfNeededAsync(
        skeletonExpiredPoll,
        { email: 'accountB@example.com' },
        {
          cachePath: join(homeR37G, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR37G, 'fetch-local-quota.mjs'),
          waitMs: 800
        }
      );
      assert.strictEqual(triggerFollowup.freshlyFetchedFromLs, true, 'needsInitialSync skeleton must trigger LS sync after 1.5s without 15s lock');
      assert.strictEqual(triggerFollowup.cache.weekly.gemini.remaining_percentage, 51);
    } finally {
      try { rmSync(homeR37G, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 37H: Context-only footer (needsQuotaOrAccount=false, needsCache=true) must also isolate Account A cache/modelLimits on switch
    const homeR37H = makeTempHome({
      email: 'accountA@example.com',
      updatedAt: nowR37 - 1000,
      lsUpdatedAt: nowR37 - 1000,
      modelLimits: { gemini38flash: { limit: 777000, maxTokens: 1048576, slug: 'gemini-3.8-flash' } },
      weekly: { gemini: { remaining_percentage: 100, reset_time: accAResetR37, window: 'weekly' } }
    }, {
      ui: { language: 'us', footer: { items: ['model-name', 'token-count'] } }
    });
    try {
      const resR37H = await runStatusline({
        email: 'accountB@example.com',
        model: { display_name: 'Gemini 3.8 Flash' },
        context_window: { total_input_tokens: 5000, context_window_size: 1048576 },
        terminal_width: 160
      }, homeR37H);
      const plainR37H = stripAnsi(resR37H.stdout).trim();
      assert.strictEqual(resR37H.code, 0);
      assert.ok(!plainR37H.includes('777.0k'), `Context-only footer must not use Account A modelLimits after switch, got: "${plainR37H}"`);
      const diskR37H = JSON.parse(readFileSync(join(homeR37H, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskR37H.email, 'accountB@example.com', 'Context-only footer must update disk cache email to Account B');
      assert.deepStrictEqual(diskR37H.modelLimits, {}, 'Context-only footer must clear Account A modelLimits');
      assert.deepStrictEqual(diskR37H.weekly, {}, 'Context-only footer must clear Account A weekly quota');
    } finally {
      try { rmSync(homeR37H, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    console.log("✅ Test R37 passed! (Account switching quota cache isolation verified end-to-end)");

    // =========================================================================
    // Test R38: Conversation title polling & timedOut ctx re-read resilience
    // =========================================================================
    console.log("\n[Test R38] Verifying missingRequiredBuckets & forceTitleRefresh polling and timedOut ctx_<id>.json re-read...");
    const nowR38 = Date.now();
    const homeR38 = makeTempHome({
      email: 'title@example.com',
      updatedAt: nowR38 - 30000,
      lsUpdatedAt: nowR38 - 30000,
      lastPollAttemptAt: nowR38 - 3000,
      shortTerm: { gemini: { remaining_percentage: 88, reset_time: accAShortR37 } },
      weekly: { gemini: { remaining_percentage: 92, reset_time: accAResetR37, window: 'weekly' } }
    }, {
      ui: { language: 'us', footer: { items: ['model-name', 'conversation-title'] } }
    });
    try {
      const hooksDirR38 = join(homeR38, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR38, { recursive: true });
      const targetCacheR38 = join(homeR38, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      const targetCtxR38 = join(homeR38, '.gemini', 'tmp', 'ctx_conv-r38-timed.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR38, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR38}", JSON.stringify({
  email: 'title@example.com',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: { gemini: { remaining_percentage: 88 } },
  weekly: { gemini: { remaining_percentage: 92, window: 'weekly' } }
}), 'utf8');
writeFileSync("${targetCtxR38}", JSON.stringify({
  conversation_title: 'TimedOut But Written Title',
  conversation_title_updated_at: now
}), 'utf8');
setTimeout(() => process.exit(0), 250);
`, 'utf8');

      // 38A: ageMs >= 15000 + recent lastPollAttemptAt (3s ago) + missingRequiredBuckets -> must still trigger
      const triggerR38A = await triggerQuotaUpdateIfNeededAsync(
        {
          email: 'title@example.com',
          updatedAt: nowR38 - 30000,
          lsUpdatedAt: nowR38 - 30000,
          lastPollAttemptAt: nowR38 - 3000
        },
        { email: 'title@example.com' },
        {
          cachePath: join(homeR38, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR38, 'fetch-local-quota.mjs'),
          missingRequiredBuckets: true,
          waitMs: 800
        }
      );
      assert.strictEqual(triggerR38A.freshlyFetchedFromLs, true, 'missingRequiredBuckets must not be swallowed when ageMs >= 15000 and attemptAgeMs >= 1500');

      // 38B: ageMs < 15000 + attemptAgeMs >= 15000 + forceTitleRefresh -> must trigger
      const triggerR38B = await triggerQuotaUpdateIfNeededAsync(
        {
          email: 'title@example.com',
          updatedAt: Date.now() - 2000,
          lsUpdatedAt: Date.now() - 2000,
          lastPollAttemptAt: Date.now() - 20000
        },
        { email: 'title@example.com' },
        {
          cachePath: join(homeR38, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR38, 'fetch-local-quota.mjs'),
          forceTitleRefresh: true,
          waitMs: 800
        }
      );
      assert.strictEqual(triggerR38B.freshlyFetchedFromLs, true, 'forceTitleRefresh must trigger when cache is fresh (<15s) but attemptAgeMs >= 15s');

      // 38C: statusline-quota.mjs re-reads ctx_<id>.json even when waitMs expires (timedOut=true)
      const resR38C = await runStatusline(
        { conversation_id: 'conv-r38-timed', email: 'title@example.com', model: { display_name: 'Gemini 4 Neon' }, terminal_width: 200 },
        homeR38,
        SCRIPT_PATH,
        { STATUSLINE_QUOTA_WAIT_MS: '90' }
      );
      const plainR38C = stripAnsi(resR38C.stdout).trim();
      assert.strictEqual(resR38C.code, 0);
      assert.ok(plainR38C.includes('TimedOut But Written Title'), `Must recover written ctx_<id>.json title after waitMs timeout, got: "${plainR38C}"`);
    } finally {
      try { rmSync(homeR38, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    console.log("✅ Test R38 passed!");

    // =========================================================================
    // Test R39: Issue #49 self-healing & email-less account switch detection via backward reset window jump
    // =========================================================================
    console.log("\n[Test R39] Verifying email-less account switch (34.86% -> 21.94% with earlier reset) & polluted cache self-heal...");
    const nowR39 = Date.now();
    const laterOldWeeklyResetR39 = new Date(nowR39 + (5 * 24 + 10) * 3600 * 1000).toISOString();
    const earlierNewWeeklyResetSecR39 = Math.floor((4 * 24 + 4) * 3600);
    const homeR39 = makeTempHome({
      email: 'new-account@example.com',
      planTier: 'Google AI Pro',
      updatedAt: nowR39 - 2000,
      lsUpdatedAt: nowR39 - 2000,
      lastPollAttemptAt: nowR39 - 2000,
      shortTerm: { gemini: { remaining_percentage: 98, reset_time: new Date(nowR39 + 4 * 3600 * 1000).toISOString() } },
      weekly: {
        gemini: { remaining_percentage: 34.85624, reset_time: laterOldWeeklyResetR39, refreshes_in: '5d 10h', window: 'weekly' }
      }
    }, {
      ui: { language: 'zh-tw', footer: { items: ['quota-weekly', 'account-email'] } }
    });
    try {
      const hooksDirR39 = join(homeR39, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR39, { recursive: true });
      const targetCacheR39 = join(homeR39, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR39, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR39}", JSON.stringify({
  email: 'new-account@example.com',
  planTier: 'Google AI Pro',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: { gemini: { remaining_percentage: 98 } },
  weekly: {
    gemini: { remaining_percentage: 21.93538, reset_time: new Date(now + ${earlierNewWeeklyResetSecR39} * 1000).toISOString(), window: 'weekly' }
  },
  models: {}
}, null, 2), 'utf8');
`, 'utf8');

      // CLI passes NO meta.email, only meta.quota with earlier reset (4d 4h) and 21.94%
      const resR39 = await runStatusline({
        model: { display_name: 'Gemini 4 Neon (High)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.98, reset_in_seconds: 14400 },
          'gemini-weekly': { remaining_fraction: 0.2193538, reset_in_seconds: earlierNewWeeklyResetSecR39 }
        },
        terminal_width: 220
      }, homeR39);
      const plainR39 = stripAnsi(resR39.stdout).trim();
      assert.strictEqual(resR39.code, 0);
      assert.ok(plainR39.includes('22%'), `Must immediately render 22% instead of staying stuck at 35%, got: "${plainR39}"`);
      assert.ok(!plainR39.includes('35%'), `Must not keep stale 35%, got: "${plainR39}"`);
      const diskR39 = JSON.parse(readFileSync(join(homeR39, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.ok(diskR39.weekly.gemini.remaining_percentage < 22.5, `Disk cache must self-heal from 34.86% to 21.94%, got: ${diskR39.weekly.gemini.remaining_percentage}`);
    } finally {
      try { rmSync(homeR39, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    console.log("✅ Test R39 passed!");

    // =========================================================================
    // Test R40: Issue #57 — Live LS upward quota updates + Claude 3p pool poisoning defense & self-heal
    // =========================================================================
    console.log("\n[Test R40] Verifying Issue #57 live LS upward quota updates and Claude 3p pool poisoning self-heal...");
    const nowR40 = Date.now();
    const same5hResetR40 = new Date(nowR40 + 4 * 3600 * 1000).toISOString();
    const sameWeeklyResetR40 = new Date(nowR40 + 5 * 24 * 3600 * 1000).toISOString();

    // 40A: Unit — resolveQuotaPool / resolveModelQuota / resolveWeeklyQuota ignore cross-brand poisoned modelPools even before LS refresh
    const poisonedDiskCacheR40 = {
      email: 'user@example.com',
      updatedAt: nowR40 - 20000,
      lsUpdatedAt: nowR40 - 20000,
      shortTerm: {
        gemini: { remaining_percentage: 90.7, reset_time: same5hResetR40, refreshes_in: '4h' },
        '3p': { remaining_percentage: 100 }
      },
      weekly: {
        gemini: { remaining_percentage: 75.49, reset_time: sameWeeklyResetR40, refreshes_in: '5d', window: 'weekly' },
        '3p': { remaining_percentage: 100, window: 'weekly' }
      },
      modelPools: {
        claudeopus55: '3p',
        claudesonnet55: '3p',
        claudeopus55low: 'gemini',
        claudeopus55medium: 'gemini',
        claudeopus55high: 'gemini',
        claudesonnet55low: 'gemini',
        claudesonnet55medium: 'gemini',
        claudesonnet55high: 'gemini',
        gemini4neonhigh: '3p',
        gemini5ultra: 'ultra'
      }
    };
    assert.strictEqual(resolveQuotaPool('Claude Opus 5.5 (High)', poisonedDiskCacheR40), '3p', 'Poisoned claudeopus55high: gemini must be ignored in favor of 3p');
    assert.strictEqual(resolveQuotaPool('Claude Sonnet 5.5 (Medium)', poisonedDiskCacheR40), '3p', 'Poisoned claudesonnet55medium: gemini must be ignored in favor of 3p');
    assert.strictEqual(resolveQuotaPool('Gemini 4 Neon (High)', poisonedDiskCacheR40), 'gemini', 'Poisoned gemini4neonhigh: 3p must be ignored in favor of gemini');
    assert.strictEqual(resolveQuotaPool('Gemini 5 Ultra', poisonedDiskCacheR40), 'ultra', 'Legitimate future dedicated non-conflicting pool (ultra) must still work');
    assert.strictEqual(resolveModelQuota('Claude Opus 5.5 (High)', poisonedDiskCacheR40, null, nowR40).remaining_percentage, 100);
    assert.strictEqual(resolveWeeklyQuota('Claude Opus 5.5 (High)', poisonedDiskCacheR40, null, nowR40).remaining_percentage, 100);

    // Placeholder model ID poisoned as gemini must NOT hijack Claude when display_name or modelLimits identifies Claude (3p)
    const placeholderPoisonedCacheR40 = {
      ...poisonedDiskCacheR40,
      modelPools: {
        ...poisonedDiskCacheR40.modelPools,
        modelplaceholderm26: 'gemini'
      },
      modelLimits: {
        modelplaceholderm26: { displayName: 'Claude Opus 5.5 (High)', slug: 'claude-opus-5-5-high', limit: 200000 }
      }
    };
    assert.strictEqual(
      resolveQuotaPool('Claude Opus 5.5 (High)', placeholderPoisonedCacheR40, {
        model: { id: 'MODEL_PLACEHOLDER_M26', display_name: 'Claude Opus 5.5 (High)' }
      }),
      '3p',
      'Poisoned placeholder ID must not hijack Claude display_name into gemini'
    );
    assert.strictEqual(
      resolveQuotaPool('MODEL_PLACEHOLDER_M26', placeholderPoisonedCacheR40),
      '3p',
      'Poisoned placeholder ID whose modelLimits identifies Claude must resolve to 3p'
    );

    // 40B: Unit + E2E — triggerQuotaUpdateIfNeededAsync and statusline-quota.mjs accept upward LS update (75.49% -> 89.2%) and purge poisoned modelPools on disk
    const settingsR40 = {
      ui: {
        language: 'us',
        footer: { items: ['quota', 'quota-weekly'] }
      }
    };
    const homeR40 = makeTempHome({
      ...poisonedDiskCacheR40,
      shortTerm: {
        gemini: { remaining_percentage: 75.17, reset_time: same5hResetR40, refreshes_in: '4h' },
        '3p': { remaining_percentage: 82, reset_time: same5hResetR40, refreshes_in: '4h' }
      }
    }, settingsR40);
    try {
      const hooksDirR40 = join(homeR40, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR40, { recursive: true });
      const targetCacheR40 = join(homeR40, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR40, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR40}", JSON.stringify({
  email: 'user@example.com',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: {
    gemini: { remaining_percentage: 90.7, reset_time: ${JSON.stringify(same5hResetR40)} },
    '3p': { remaining_percentage: 100 }
  },
  weekly: {
    gemini: { remaining_percentage: 89.2, reset_time: ${JSON.stringify(sameWeeklyResetR40)}, window: 'weekly' },
    '3p': { remaining_percentage: 100, window: 'weekly' }
  },
  models: {},
  modelPools: {
    gemini4neon: 'gemini',
    claudeopus55: '3p',
    claudesonnet55: '3p'
  },
  modelLimits: {}
}, null, 2), 'utf8');
`, 'utf8');

      // Direct unit test on triggerQuotaUpdateIfNeededAsync (pass a clone so inMemPinnedR40.lastPollAttemptAt is not mutated)
      const inMemPinnedR40 = {
        ...poisonedDiskCacheR40,
        shortTerm: {
          gemini: { remaining_percentage: 75.17, reset_time: same5hResetR40 },
          '3p': { remaining_percentage: 82, reset_time: same5hResetR40 }
        }
      };
      const trigResR40 = await triggerQuotaUpdateIfNeededAsync(
        { ...inMemPinnedR40 },
        { email: 'user@example.com' },
        {
          cachePath: join(homeR40, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR40, 'fetch-local-quota.mjs'),
          waitMs: 3000
        }
      );
      assert.strictEqual(trigResR40.freshlyFetchedFromLs, true);
      assert.strictEqual(trigResR40.cache.shortTerm.gemini.remaining_percentage, 90.7, 'triggerQuotaUpdateIfNeededAsync must accept upward 5h LS update (75.17% -> 90.7%)');
      assert.strictEqual(trigResR40.cache.weekly.gemini.remaining_percentage, 89.2, 'triggerQuotaUpdateIfNeededAsync must accept upward 7d LS update (75.49% -> 89.2%)');
      assert.strictEqual(trigResR40.cache.shortTerm['3p'].remaining_percentage, 100);
      assert.strictEqual(trigResR40.cache.modelPools.claudeopus55high, undefined, 'triggerQuotaUpdateIfNeededAsync must NOT re-inject poisoned claudeopus55high');
      assert.strictEqual(trigResR40.cache.modelPools.claudeopus55, '3p');

      // Reset disk cache back to pinned + poisoned state and verify full statusline-quota.mjs E2E self-heal
      writeFileSync(join(homeR40, '.gemini', 'tmp', 'real_quota_cache.json'), JSON.stringify(inMemPinnedR40, null, 2), 'utf8');
      const resGeminiR40 = await runStatusline({
        model: { display_name: 'Gemini 4 Neon (High)' },
        terminal_width: 200
      }, homeR40, SCRIPT_PATH, { STATUSLINE_QUOTA_WAIT_MS: '3000' });
      const plainGeminiR40 = stripAnsi(resGeminiR40.stdout).trim();
      assert.strictEqual(resGeminiR40.code, 0);
      assert.ok(plainGeminiR40.includes('91%'), `Gemini 5h must update from 75% to 91%, got: "${plainGeminiR40}"`);
      assert.ok(plainGeminiR40.includes('89%'), `Gemini 7d must update from 75% to 89%, got: "${plainGeminiR40}"`);

      const diskHealedR40 = JSON.parse(readFileSync(join(homeR40, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskHealedR40.weekly.gemini.remaining_percentage, 89.2, 'Persisted disk cache must retain healed 89.2%');
      assert.strictEqual(diskHealedR40.shortTerm.gemini.remaining_percentage, 90.7, 'Persisted disk cache must retain healed 90.7%');
      assert.strictEqual(diskHealedR40.modelPools.claudeopus55high, undefined, 'Persisted disk cache must not re-persist poisoned claudeopus55high');
      assert.strictEqual(diskHealedR40.modelPools.claudesonnet55high, undefined, 'Persisted disk cache must not re-persist poisoned claudesonnet55high');

      // Subsequent Claude Opus 5.5 (High) frame must render 3p 100% / 100%, not Gemini 91% / 89%
      const resClaudeR40 = await runStatusline({
        model: { display_name: 'Claude Opus 5.5 (High)' },
        terminal_width: 200
      }, homeR40);
      const plainClaudeR40 = stripAnsi(resClaudeR40.stdout).trim();
      assert.strictEqual(resClaudeR40.code, 0);
      assert.ok(plainClaudeR40.includes('100%'), `Claude Opus 5.5 (High) must display 3p 100%, got: "${plainClaudeR40}"`);
      assert.ok(!plainClaudeR40.includes('89%'), `Claude Opus 5.5 (High) must NOT display Gemini 89%, got: "${plainClaudeR40}"`);
      assert.ok(!plainClaudeR40.includes('91%'), `Claude Opus 5.5 (High) must NOT display Gemini 91%, got: "${plainClaudeR40}"`);
    } finally {
      try { rmSync(homeR40, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 40C: Full real pipeline E2E — statusline-quota.mjs spawns REAL fetch-local-quota.mjs against loopback HTTP LS
    const lsServerR40 = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
        res.end(JSON.stringify({
          userStatus: {
            email: 'user@example.com',
            userTier: { name: 'Google AI Ultra' },
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: 'Claude Opus 5.5 (Low)', quotaInfo: { remainingFraction: 1.0, resetTime: same5hResetR40 } },
                { label: 'Claude Opus 5.5 (Medium)', quotaInfo: { remainingFraction: 1.0, resetTime: same5hResetR40 } },
                { label: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 1.0, resetTime: same5hResetR40 } },
                { label: 'Claude Sonnet 5.5 (High)', quotaInfo: { remainingFraction: 1.0, resetTime: same5hResetR40 } },
                { label: 'Gemini 4 Neon (High)', quotaInfo: { remainingFraction: 0.96, resetTime: same5hResetR40 } }
              ]
            }
          }
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary') {
        res.end(JSON.stringify({
          groups: [
            {
              displayName: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon',
              buckets: [
                { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.96, resetTime: same5hResetR40 },
                { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.892, resetTime: sameWeeklyResetR40 }
              ]
            },
            {
              displayName: 'Claude Models',
              description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
              buckets: [
                { bucketId: '3p-5h', window: '5h', remainingFraction: 1.0 },
                { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1.0 }
              ]
            }
          ]
        }));
        return;
      }
      res.end(JSON.stringify({}));
    });
    const homeR40C = makeTempHome({
      ...poisonedDiskCacheR40,
      shortTerm: {
        gemini: { remaining_percentage: 75.17, reset_time: same5hResetR40, refreshes_in: '4h' },
        '3p': { remaining_percentage: 82, reset_time: same5hResetR40, refreshes_in: '4h' }
      }
    }, settingsR40);
    try {
      await new Promise((resolve, reject) => {
        lsServerR40.once('error', reject);
        lsServerR40.listen(0, '127.0.0.1', resolve);
      });
      const lsPortR40 = lsServerR40.address().port;
      const hooksDirR40C = join(homeR40C, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR40C, { recursive: true });
      copyFileSync(FETCH_SCRIPT_PATH, join(hooksDirR40C, 'fetch-local-quota.mjs'));
      copyDirRecursiveSync(join(SCRIPTS_DIR, 'lib'), join(hooksDirR40C, 'lib'), (p) => p.endsWith('.mjs'));
      writeFileSync(join(homeR40C, '.gemini', 'tmp', 'antigravity_ls_env.json'), JSON.stringify({
        ls_address: `127.0.0.1:${lsPortR40}`,
        csrf_token: 'r40-csrf',
        prefer_https: false
      }), 'utf8');

      // Frame 1: Gemini model spawns real fetch-local-quota.mjs -> heals 75.17% -> 96% and 75.49% -> 89.2%, purges poisoned modelPools
      const resRealGeminiR40 = await runStatusline({
        model: { display_name: 'Gemini 4 Neon (High)' },
        terminal_width: 200
      }, homeR40C, SCRIPT_PATH, { STATUSLINE_QUOTA_WAIT_MS: '3000' });
      const plainRealGeminiR40 = stripAnsi(resRealGeminiR40.stdout).trim();
      assert.strictEqual(resRealGeminiR40.code, 0);
      assert.ok(plainRealGeminiR40.includes('96%'), `Real pipeline Gemini 5h must update from 75% to 96%, got: "${plainRealGeminiR40}"`);
      assert.ok(plainRealGeminiR40.includes('89%'), `Real pipeline Gemini 7d must update from 75% to 89%, got: "${plainRealGeminiR40}"`);

      const realDiskR40 = JSON.parse(readFileSync(join(homeR40C, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(realDiskR40.weekly.gemini.remaining_percentage, 89.2);
      assert.strictEqual(realDiskR40.shortTerm.gemini.remaining_percentage, 96);
      assert.strictEqual(realDiskR40.modelPools.claudeopus55, '3p');
      assert.strictEqual(realDiskR40.modelPools.claudeopus55high, undefined, 'Real pipeline must not re-poison claudeopus55high');
      assert.strictEqual(realDiskR40.modelPools.claudesonnet55high, undefined, 'Real pipeline must not re-poison claudesonnet55high');
      assert.strictEqual(realDiskR40.modelPools.gemini4neonhigh, 'gemini');

      // Frame 2: Claude Opus 5.5 (High) must render 100% / 100%
      const resRealClaudeR40 = await runStatusline({
        model: { display_name: 'Claude Opus 5.5 (High)' },
        terminal_width: 200
      }, homeR40C);
      const plainRealClaudeR40 = stripAnsi(resRealClaudeR40.stdout).trim();
      assert.strictEqual(resRealClaudeR40.code, 0);
      assert.ok(plainRealClaudeR40.includes('5-hr Available: 100%'), `Real pipeline Claude 5h must be 100%, got: "${plainRealClaudeR40}"`);
      assert.ok(plainRealClaudeR40.includes('7-day Available: 100%'), `Real pipeline Claude 7d must be 100%, got: "${plainRealClaudeR40}"`);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.message?.includes('EPERM')) {
        console.log('⚠️ Sandbox network restriction detected (EPERM). Real LS pipeline R40C skipped.');
      } else {
        throw err;
      }
    } finally {
      try { await new Promise(resolve => lsServerR40.close(resolve)); } catch (_) {}
      try { rmSync(homeR40C, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 40D: Unit + E2E — When live LS just refreshed (freshlyFetchedFromLs=true), stale lower CLI stdin meta.quota in same reset window must NOT clobber the fresh LS upgrade, while still backfilling pools omitted by LS
    const mergedMetaWithFreshLs = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 89.2, reset_time: sameWeeklyResetR40, window: 'weekly' } },
      {
        gemini: { remaining_percentage: 75.49, reset_time: sameWeeklyResetR40, window: 'weekly' },
        '3p': { remaining_percentage: 64, reset_time: sameWeeklyResetR40, window: 'weekly' }
      },
      { gemini: { remaining_percentage: 89.2, reset_time: sameWeeklyResetR40, window: 'weekly' } }
    );
    assert.strictEqual(mergedMetaWithFreshLs.gemini.remaining_percentage, 89.2, 'Fresh LS pool must beat stale lower same-window meta.quota');
    assert.strictEqual(mergedMetaWithFreshLs['3p'].remaining_percentage, 64, 'meta.quota must still backfill pools omitted by fresh LS');

    const homeR40D = makeTempHome({
      email: 'user@example.com',
      updatedAt: nowR40 - 30000,
      lsUpdatedAt: nowR40 - 30000,
      shortTerm: { gemini: { remaining_percentage: 75.17, reset_time: same5hResetR40 } },
      weekly: { gemini: { remaining_percentage: 75.49, reset_time: sameWeeklyResetR40, window: 'weekly' } }
    }, settingsR40);
    try {
      const hooksDirR40D = join(homeR40D, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR40D, { recursive: true });
      const targetCacheR40D = join(homeR40D, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR40D, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR40D}", JSON.stringify({
  email: 'user@example.com',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: { gemini: { remaining_percentage: 90.7, reset_time: ${JSON.stringify(same5hResetR40)} } },
  weekly: { gemini: { remaining_percentage: 89.2, reset_time: ${JSON.stringify(sameWeeklyResetR40)}, window: 'weekly' } },
  models: {},
  modelPools: { gemini4neon: 'gemini' },
  modelLimits: {}
}, null, 2), 'utf8');
`, 'utf8');

      const resFreshVsStaleMeta = await runStatusline({
        email: 'user@example.com',
        model: { display_name: 'Gemini 4 Neon (High)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.7517, reset_time: same5hResetR40 },
          'gemini-weekly': { remaining_fraction: 0.7549, reset_time: sameWeeklyResetR40 },
          '3p-5h': { remaining_fraction: 0.64, reset_time: same5hResetR40 }
        },
        terminal_width: 200
      }, homeR40D, SCRIPT_PATH, { STATUSLINE_QUOTA_WAIT_MS: '3000' });
      const plainFreshVsStaleMeta = stripAnsi(resFreshVsStaleMeta.stdout).trim();
      assert.strictEqual(resFreshVsStaleMeta.code, 0);
      assert.ok(plainFreshVsStaleMeta.includes('91%'), `Fresh LS 90.7% must beat stale lower meta.quota 75.17%, got: "${plainFreshVsStaleMeta}"`);
      assert.ok(plainFreshVsStaleMeta.includes('89%'), `Fresh LS 89.2% must beat stale lower meta.quota 75.49%, got: "${plainFreshVsStaleMeta}"`);
      const diskR40D = JSON.parse(readFileSync(join(homeR40D, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskR40D.shortTerm.gemini.remaining_percentage, 90.7);
      assert.strictEqual(diskR40D.weekly.gemini.remaining_percentage, 89.2);
      assert.strictEqual(diskR40D.shortTerm['3p'].remaining_percentage, 64);
    } finally {
      try { rmSync(homeR40D, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 40E: resolveModelBrandFromCandidates falls back to cache.models when cache.modelLimits is missing
    const modelsOnlyPoisonedCache = {
      email: 'user@example.com',
      shortTerm: {
        gemini: { remaining_percentage: 75, reset_time: same5hResetR40 },
        '3p': { remaining_percentage: 100 }
      },
      weekly: {
        gemini: { remaining_percentage: 70, reset_time: sameWeeklyResetR40, window: 'weekly' },
        '3p': { remaining_percentage: 100, window: 'weekly' }
      },
      models: {
        modelplaceholderm26: { name: 'Claude Opus 5.5 (High)', remaining_percentage: 100 },
        modelplaceholderm418: { name: 'Gemini 4 Argon (Medium)', remaining_percentage: 75, reset_time: same5hResetR40 }
      },
      modelPools: {
        modelplaceholderm26: 'gemini',
        modelplaceholderm418: '3p'
      }
    };
    assert.strictEqual(
      resolveQuotaPool('MODEL_PLACEHOLDER_M26', modelsOnlyPoisonedCache),
      '3p',
      'Placeholder key without modelLimits must resolve brand via cache.models and ignore poisoned gemini pool'
    );
    assert.strictEqual(
      resolveModelQuota('MODEL_PLACEHOLDER_M26', modelsOnlyPoisonedCache, null, nowR40).remaining_percentage,
      100
    );
    assert.strictEqual(
      resolveWeeklyQuota('MODEL_PLACEHOLDER_M26', modelsOnlyPoisonedCache, null, nowR40).remaining_percentage,
      100
    );
    assert.strictEqual(
      resolveQuotaPool('MODEL_PLACEHOLDER_M418', modelsOnlyPoisonedCache),
      'gemini',
      'Reverse direction: Gemini placeholder without modelLimits must resolve via cache.models and ignore poisoned 3p pool'
    );
    assert.strictEqual(
      resolveQuotaPool('MODEL_PLACEHOLDER_M26', {
        ...modelsOnlyPoisonedCache,
        modelPools: { modelplaceholderm26: 'claude' }
      }),
      'claude',
      'Non-conflicting dedicated sub-pool must remain allowed when brand is resolved via cache.models'
    );
    assert.strictEqual(
      resolveQuotaPool('0', { modelPools: ['gemini'] }),
      '',
      'Malformed array modelPools must not match numeric index candidate'
    );

    // 40F: mergeMetaQuotaBuckets must NOT allow older unexpired meta.quota window to overwrite freshly fetched newer LS window
    const nowR40F = Date.now();
    const olderUnexpired5h = new Date(nowR40F + 1 * 3600 * 1000).toISOString();
    const newerFuture5h = new Date(nowR40F + 5 * 3600 * 1000).toISOString();
    const olderUnexpiredWeekly = new Date(nowR40F + 2 * 24 * 3600 * 1000).toISOString();
    const newerFutureWeekly = new Date(nowR40F + 6 * 24 * 3600 * 1000).toISOString();
    const expiredRecent = new Date(nowR40F - 5 * 60 * 1000).toISOString();
    const expiredOlder = new Date(nowR40F - 4 * 3600 * 1000).toISOString();

    const mergedKeepNewer5h = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 100, reset_time: newerFuture5h } },
      { gemini: { remaining_percentage: 60, reset_time: olderUnexpired5h } },
      { gemini: { remaining_percentage: 100, reset_time: newerFuture5h } }
    );
    assert.strictEqual(mergedKeepNewer5h.gemini.remaining_percentage, 100, 'Older unexpired 5h meta.quota window (now+1h, 60%) must NOT overwrite fresher LS window (now+5h, 100%)');
    assert.strictEqual(mergedKeepNewer5h.gemini.reset_time, newerFuture5h);

    const mergedKeepNewerWeekly = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 100, reset_time: newerFutureWeekly, window: 'weekly' } },
      { gemini: { remaining_percentage: 40, reset_time: olderUnexpiredWeekly, window: 'weekly' } },
      { gemini: { remaining_percentage: 100, reset_time: newerFutureWeekly, window: 'weekly' } }
    );
    assert.strictEqual(mergedKeepNewerWeekly.gemini.remaining_percentage, 100, 'Older unexpired weekly meta.quota window (now+2d, 40%) must NOT overwrite fresher LS window (now+6d, 100%)');
    assert.strictEqual(mergedKeepNewerWeekly.gemini.reset_time, newerFutureWeekly);

    const mergedAcceptStrictlyNewerMeta = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 60, reset_time: olderUnexpired5h } },
      { gemini: { remaining_percentage: 100, reset_time: newerFuture5h } },
      { gemini: { remaining_percentage: 60, reset_time: olderUnexpired5h } }
    );
    assert.strictEqual(mergedAcceptStrictlyNewerMeta.gemini.remaining_percentage, 100, 'Strictly newer meta.quota window (now+5h) must be allowed to supersede older LS window (now+1h)');
    assert.strictEqual(mergedAcceptStrictlyNewerMeta.gemini.reset_time, newerFuture5h);

    const mergedExpiredLsNewerMeta = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 20, reset_time: expiredRecent } },
      { gemini: { remaining_percentage: 100, reset_time: newerFuture5h } },
      { gemini: { remaining_percentage: 20, reset_time: expiredRecent } }
    );
    assert.strictEqual(mergedExpiredLsNewerMeta.gemini.remaining_percentage, 100, 'Newer future meta.quota window must supersede expired LS bucket');

    const mergedExpiredLsNoResetMeta = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 20, reset_time: expiredRecent } },
      { gemini: { remaining_percentage: 100 } },
      { gemini: { remaining_percentage: 20, reset_time: expiredRecent } }
    );
    assert.strictEqual(mergedExpiredLsNoResetMeta.gemini.remaining_percentage, 100, 'Reset-less fresh 100% meta.quota must supersede expired LS bucket');

    const mergedExpiredLsOlderExpiredMeta = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 20, reset_time: expiredRecent } },
      { gemini: { remaining_percentage: 10, reset_time: expiredOlder } },
      { gemini: { remaining_percentage: 20, reset_time: expiredRecent } }
    );
    assert.strictEqual(mergedExpiredLsOlderExpiredMeta.gemini.remaining_percentage, 20, 'Even older expired meta.quota must NOT overwrite more recent expired LS bucket');
    assert.strictEqual(mergedExpiredLsOlderExpiredMeta.gemini.reset_time, expiredRecent);

    // Already-expired meta.quota inside 60s grace must NOT overwrite >60s-expired or long-expired LS bucket via isFreshExpired or isNewerWindow
    const expiredGrace10s = new Date(nowR40F - 10 * 1000).toISOString();
    const expiredBeyondGrace90s = new Date(nowR40F - 90 * 1000).toISOString();
    const expiredLongAgo10h = new Date(nowR40F - 10 * 3600 * 1000).toISOString();
    const mergedExpiredVsGraceMeta = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 20, reset_time: expiredBeyondGrace90s } },
      { gemini: { remaining_percentage: 10, reset_time: expiredGrace10s } },
      { gemini: { remaining_percentage: 20, reset_time: expiredBeyondGrace90s } }
    );
    assert.strictEqual(mergedExpiredVsGraceMeta.gemini.remaining_percentage, 20, 'Already-expired meta.quota (now-10s) must NOT overwrite expired LS bucket (now-90s)');
    assert.strictEqual(mergedExpiredVsGraceMeta.gemini.reset_time, expiredBeyondGrace90s);

    const mergedLongExpiredVsGraceMeta = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 20, reset_time: expiredLongAgo10h } },
      { gemini: { remaining_percentage: 10, reset_time: expiredGrace10s } },
      { gemini: { remaining_percentage: 20, reset_time: expiredLongAgo10h } }
    );
    assert.strictEqual(mergedLongExpiredVsGraceMeta.gemini.remaining_percentage, 20, 'Already-expired meta.quota (now-10s) must NOT pass isNewerWindow against long-expired LS bucket (now-10h)');
    assert.strictEqual(mergedLongExpiredVsGraceMeta.gemini.reset_time, expiredLongAgo10h);

    // Reset-less fresh 100% LS bucket must NOT be overwritten by older unexpired meta.quota (60%, now+1h)
    const mergedResetlessFreshVsStaleMeta = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 100 } },
      { gemini: { remaining_percentage: 60, reset_time: olderUnexpired5h } },
      { gemini: { remaining_percentage: 100 } }
    );
    assert.strictEqual(mergedResetlessFreshVsStaleMeta.gemini.remaining_percentage, 100, 'Reset-less fresh 100% LS bucket must block stale unexpired meta.quota (60%)');
    assert.strictEqual(mergedResetlessFreshVsStaleMeta.gemini.reset_time, undefined);

    // Retained future baseEntry paired with stale expired freshLsEntry must NOT let older unexpired meta.quota overwrite baseEntry
    const mergedFutureBaseExpiredFresh = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 100, reset_time: newerFuture5h } },
      { gemini: { remaining_percentage: 60, reset_time: olderUnexpired5h } },
      { gemini: { remaining_percentage: 20, reset_time: expiredRecent } }
    );
    assert.strictEqual(mergedFutureBaseExpiredFresh.gemini.remaining_percentage, 100, 'Future base bucket (now+5h) must NOT be overwritten by older meta.quota (now+1h) even if freshLsEntry was expired');
    assert.strictEqual(mergedFutureBaseExpiredFresh.gemini.reset_time, newerFuture5h);

    // Invalid array freshLsBuckets must gracefully fall back to standard mergeQuotaBuckets
    const mergedArrayFreshFallback = mergeMetaQuotaBuckets(
      { gemini: { remaining_percentage: 90, reset_time: newerFuture5h } },
      { gemini: { remaining_percentage: 85, reset_time: newerFuture5h } },
      []
    );
    assert.strictEqual(mergedArrayFreshFallback.gemini.remaining_percentage, 85);

    // E2E: fresh LS returns newer window (100%, now+5h) while stdin meta.quota carries older unexpired window (60%, now+1h)
    const homeR40F = makeTempHome({
      email: 'user@example.com',
      updatedAt: nowR40F - 30000,
      lsUpdatedAt: nowR40F - 30000,
      shortTerm: { gemini: { remaining_percentage: 60, reset_time: olderUnexpired5h } },
      weekly: { gemini: { remaining_percentage: 40, reset_time: olderUnexpiredWeekly, window: 'weekly' } }
    }, settingsR40);
    try {
      const hooksDirR40F = join(homeR40F, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR40F, { recursive: true });
      const targetCacheR40F = join(homeR40F, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR40F, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR40F}", JSON.stringify({
  email: 'user@example.com',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: { gemini: { remaining_percentage: 100, reset_time: ${JSON.stringify(newerFuture5h)} } },
  weekly: { gemini: { remaining_percentage: 100, reset_time: ${JSON.stringify(newerFutureWeekly)}, window: 'weekly' } },
  models: {},
  modelPools: { gemini4neon: 'gemini' },
  modelLimits: {}
}, null, 2), 'utf8');
`, 'utf8');

      const resR40F = await runStatusline({
        email: 'user@example.com',
        model: { display_name: 'Gemini 4 Neon (High)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.6, reset_time: olderUnexpired5h },
          'gemini-weekly': { remaining_fraction: 0.4, reset_time: olderUnexpiredWeekly }
        },
        terminal_width: 200
      }, homeR40F, SCRIPT_PATH, { STATUSLINE_QUOTA_WAIT_MS: '3000' });
      const plainR40F = stripAnsi(resR40F.stdout).trim();
      assert.strictEqual(resR40F.code, 0);
      assert.ok(plainR40F.includes('5-hr Available: 100%'), `Fresh newer 5h LS window must beat older unexpired meta.quota 60%, got: "${plainR40F}"`);
      assert.ok(plainR40F.includes('7-day Available: 100%'), `Fresh newer weekly LS window must beat older unexpired meta.quota 40%, got: "${plainR40F}"`);
      const diskR40F = JSON.parse(readFileSync(join(homeR40F, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskR40F.shortTerm.gemini.remaining_percentage, 100);
      assert.strictEqual(diskR40F.shortTerm.gemini.reset_time, newerFuture5h);
      assert.strictEqual(diskR40F.weekly.gemini.remaining_percentage, 100);
      assert.strictEqual(diskR40F.weekly.gemini.reset_time, newerFutureWeekly);
    } finally {
      try { rmSync(homeR40F, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 40G: triggerQuotaUpdateIfNeededAsync must NOT rewind lsUpdatedAt or overwrite models/modelPools/buckets with older disk snapshot (e.g. when needsInitialSync is true)
    const nowR40G = Date.now();
    const olderLsTsR40G = nowR40G - 60000;
    const newerLsTsR40G = nowR40G - 5000;
    const homeR40G = makeTempHome({
      email: 'user@example.com',
      updatedAt: olderLsTsR40G,
      lsUpdatedAt: olderLsTsR40G,
      shortTerm: { gemini: { remaining_percentage: 70, reset_time: same5hResetR40 } },
      weekly: { gemini: { remaining_percentage: 68, reset_time: sameWeeklyResetR40, window: 'weekly' } },
      models: { gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 70, reset_time: same5hResetR40 } },
      modelPools: { oldmodel: 'gemini' }
    }, settingsR40);
    try {
      const hooksDirR40G = join(homeR40G, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR40G, { recursive: true });
      // Mock updater exits cleanly without writing a newer snapshot (leaves older disk snapshot in place)
      writeFileSync(join(hooksDirR40G, 'fetch-local-quota.mjs'), `process.exit(0);\n`, 'utf8');

      const inMemNewerR40G = {
        email: 'user@example.com',
        needsInitialSync: true,
        updatedAt: newerLsTsR40G,
        lsUpdatedAt: newerLsTsR40G,
        lastPollAttemptAt: newerLsTsR40G,
        shortTerm: { gemini: { remaining_percentage: 95, reset_time: same5hResetR40 } },
        weekly: { gemini: { remaining_percentage: 92, reset_time: sameWeeklyResetR40, window: 'weekly' } },
        models: { gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 95, reset_time: same5hResetR40 } },
        modelPools: { gemini4neon: 'gemini', claudeopus55: '3p' }
      };
      const trigOlderDiskRes = await triggerQuotaUpdateIfNeededAsync(
        { ...inMemNewerR40G },
        { email: 'user@example.com' },
        {
          cachePath: join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR40G, 'fetch-local-quota.mjs'),
          waitMs: 3000
        }
      );
      assert.strictEqual(trigOlderDiskRes.freshlyFetchedFromLs, false, 'Older same-account disk lsUpdatedAt must NOT be treated as fresh LS update');
      assert.strictEqual(trigOlderDiskRes.cache.lsUpdatedAt, newerLsTsR40G, 'lsUpdatedAt must NOT rewind to older disk timestamp');
      assert.strictEqual(trigOlderDiskRes.cache.shortTerm.gemini.remaining_percentage, 95, 'Newer in-memory 5h quota must NOT be overwritten by older disk snapshot');
      assert.strictEqual(trigOlderDiskRes.cache.weekly.gemini.remaining_percentage, 92, 'Newer in-memory weekly quota must NOT be overwritten by older disk snapshot');
      assert.strictEqual(trigOlderDiskRes.cache.models.gemini4neonhigh.remaining_percentage, 95, 'Newer models entry must NOT be overwritten by older disk snapshot');
      assert.deepStrictEqual(trigOlderDiskRes.cache.modelPools, { gemini4neon: 'gemini', claudeopus55: '3p' }, 'Newer modelPools must NOT be overwritten by older disk snapshot');

      // Same-account non-LS disk snapshot (freshLsTs === 0, updatedAt > prevLsTs) must NOT overwrite LS models/modelPools/buckets or wipe planTier
      writeFileSync(join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'), JSON.stringify({
        email: 'user@example.com',
        updatedAt: nowR40G + 5000,
        shortTerm: { gemini: { remaining_percentage: 70, reset_time: same5hResetR40 } },
        weekly: { gemini: { remaining_percentage: 68, reset_time: sameWeeklyResetR40, window: 'weekly' } },
        models: { gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 70, reset_time: same5hResetR40 } },
        modelPools: { oldmodel: 'gemini' }
      }, null, 2), 'utf8');
      const trigMetaOnlyDiskRes = await triggerQuotaUpdateIfNeededAsync(
        { ...inMemNewerR40G, planTier: 'Google AI Ultra', planStatus: { tier: 'ultra' } },
        { email: 'user@example.com' },
        {
          cachePath: join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR40G, 'fetch-local-quota.mjs'),
          waitMs: 3000
        }
      );
      assert.strictEqual(trigMetaOnlyDiskRes.freshlyFetchedFromLs, false, 'Same-account non-LS disk snapshot (lsUpdatedAt=0) must NOT be treated as fresh LS update when prevLsTs > 0');
      assert.strictEqual(trigMetaOnlyDiskRes.cache.lsUpdatedAt, newerLsTsR40G);
      assert.strictEqual(trigMetaOnlyDiskRes.cache.planTier, 'Google AI Ultra', 'Same-account non-LS disk snapshot must NOT wipe planTier');
      assert.strictEqual(trigMetaOnlyDiskRes.cache.shortTerm.gemini.remaining_percentage, 95);
      assert.deepStrictEqual(trigMetaOnlyDiskRes.cache.modelPools, { gemini4neon: 'gemini', claudeopus55: '3p' });

      // Same-account equal lsUpdatedAt disk snapshot must NOT overwrite newer in-memory state even when needsInitialSync is true
      writeFileSync(join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'), JSON.stringify({
        email: 'user@example.com',
        updatedAt: newerLsTsR40G,
        lsUpdatedAt: newerLsTsR40G,
        shortTerm: { gemini: { remaining_percentage: 70, reset_time: same5hResetR40 } },
        weekly: { gemini: { remaining_percentage: 68, reset_time: sameWeeklyResetR40, window: 'weekly' } },
        models: { gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 70, reset_time: same5hResetR40 } },
        modelPools: { oldmodel: 'gemini' }
      }, null, 2), 'utf8');
      const trigSameLsTsRes = await triggerQuotaUpdateIfNeededAsync(
        { ...inMemNewerR40G },
        { email: 'user@example.com' },
        {
          cachePath: join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR40G, 'fetch-local-quota.mjs'),
          waitMs: 3000
        }
      );
      assert.strictEqual(trigSameLsTsRes.freshlyFetchedFromLs, false, 'Equal same-account lsUpdatedAt must NOT be treated as fresh LS update even when needsInitialSync is true');
      assert.strictEqual(trigSameLsTsRes.cache.shortTerm.gemini.remaining_percentage, 95);
      assert.deepStrictEqual(trigSameLsTsRes.cache.modelPools, { gemini4neon: 'gemini', claudeopus55: '3p' });

      // Partial newer same-account LS snapshot (empty email/planTier/planStatus + expired bucket vs retained future bucket) must preserve account metadata and expose retained future bucket in freshLsShortTerm
      const newerLsTsPartialR40G = nowR40G + 10000;
      const expiredBucketR40G = new Date(nowR40G - 5 * 60 * 1000).toISOString();
      writeFileSync(join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'), JSON.stringify({
        email: '',
        planTier: '',
        planStatus: {},
        updatedAt: newerLsTsPartialR40G,
        lsUpdatedAt: newerLsTsPartialR40G,
        shortTerm: { gemini: { remaining_percentage: 20, reset_time: expiredBucketR40G } },
        weekly: { gemini: { remaining_percentage: 94, reset_time: sameWeeklyResetR40, window: 'weekly' } },
        models: { modelplaceholderm26: { name: 'Claude Opus 5.5 (High)', remaining_percentage: 100 } },
        modelPools: { gemini4neon: 'gemini', modelplaceholderm26: 'gemini' }
      }, null, 2), 'utf8');
      const trigPartialNewerRes = await triggerQuotaUpdateIfNeededAsync(
        {
          ...inMemNewerR40G,
          planTier: 'Google AI Ultra',
          planStatus: { tier: 'ultra' },
          shortTerm: { gemini: { remaining_percentage: 100, reset_time: newerFuture5h } }
        },
        { email: 'user@example.com' },
        {
          cachePath: join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR40G, 'fetch-local-quota.mjs'),
          waitMs: 3000
        }
      );
      assert.strictEqual(trigPartialNewerRes.freshlyFetchedFromLs, true);
      assert.strictEqual(trigPartialNewerRes.cache.email, 'user@example.com', 'Partial newer LS snapshot must preserve prev email');
      assert.strictEqual(trigPartialNewerRes.cache.planTier, 'Google AI Ultra', 'Partial newer LS snapshot must preserve prev planTier');
      assert.deepStrictEqual(trigPartialNewerRes.cache.planStatus, { tier: 'ultra' }, 'Partial newer LS snapshot must preserve prev planStatus');
      assert.deepStrictEqual(trigPartialNewerRes.cache.modelPools, { gemini4neon: 'gemini' }, 'Placeholder cross-brand poisoning must be sanitized via merged models');
      assert.strictEqual(trigPartialNewerRes.freshLsShortTerm.gemini.reset_time, newerFuture5h, 'freshLsShortTerm must reflect retained future bucket rather than discarded expired entry');

      // Different account on disk with older lsUpdatedAt must still be accepted as an account switch
      writeFileSync(join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'), JSON.stringify({
        email: 'other@example.com',
        updatedAt: olderLsTsR40G,
        lsUpdatedAt: olderLsTsR40G,
        shortTerm: { gemini: { remaining_percentage: 55, reset_time: same5hResetR40 } },
        weekly: { gemini: { remaining_percentage: 50, reset_time: sameWeeklyResetR40, window: 'weekly' } },
        models: {},
        modelPools: { gemini4neon: 'gemini' }
      }, null, 2), 'utf8');
      const trigDiffAcctOlderTs = await triggerQuotaUpdateIfNeededAsync(
        { ...inMemNewerR40G },
        { email: 'other@example.com' },
        {
          cachePath: join(homeR40G, '.gemini', 'tmp', 'real_quota_cache.json'),
          updaterScript: join(hooksDirR40G, 'fetch-local-quota.mjs'),
          waitMs: 3000
        }
      );
      assert.strictEqual(trigDiffAcctOlderTs.freshlyFetchedFromLs, true, 'Cross-account disk snapshot must still be accepted even if its lsUpdatedAt is older than previous account');
      assert.strictEqual(trigDiffAcctOlderTs.cache.email, 'other@example.com');
      assert.strictEqual(trigDiffAcctOlderTs.cache.shortTerm.gemini.remaining_percentage, 55);
    } finally {
      try { rmSync(homeR40G, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }

    // 40H: Multi-frame cooldown protection against repeated stale lower meta.quota + immediate cooldown disk modelPools sanitization
    const homeR40H = makeTempHome({
      email: 'user@example.com',
      updatedAt: nowR40 - 30000,
      lsUpdatedAt: nowR40 - 30000,
      shortTerm: { gemini: { remaining_percentage: 75.17, reset_time: same5hResetR40 } },
      weekly: { gemini: { remaining_percentage: 75.49, reset_time: sameWeeklyResetR40, window: 'weekly' } }
    }, settingsR40);
    try {
      const hooksDirR40H = join(homeR40H, '.gemini', 'antigravity-cli', 'hooks');
      mkdirSync(hooksDirR40H, { recursive: true });
      const targetCacheR40H = join(homeR40H, '.gemini', 'tmp', 'real_quota_cache.json').replace(/\\/g, '/');
      writeFileSync(join(hooksDirR40H, 'fetch-local-quota.mjs'), `
import { writeFileSync } from 'fs';
const now = Date.now();
writeFileSync("${targetCacheR40H}", JSON.stringify({
  email: 'user@example.com',
  updatedAt: now,
  lsUpdatedAt: now,
  shortTerm: { gemini: { remaining_percentage: 90.7, reset_time: ${JSON.stringify(same5hResetR40)} } },
  weekly: { gemini: { remaining_percentage: 89.2, reset_time: ${JSON.stringify(sameWeeklyResetR40)}, window: 'weekly' } },
  models: {},
  modelPools: { gemini4neon: 'gemini' },
  modelLimits: {}
}, null, 2), 'utf8');
`, 'utf8');

      // Frame 1: Expired cache triggers live LS upward update (90.7% / 89.2%) while stale lower meta.quota (0.7517 / 0.7549) arrives
      const resFrame1 = await runStatusline({
        email: 'user@example.com',
        model: { display_name: 'Gemini 4 Neon (High)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.7517, reset_time: same5hResetR40 },
          'gemini-weekly': { remaining_fraction: 0.7549, reset_time: sameWeeklyResetR40 }
        },
        terminal_width: 200
      }, homeR40H, SCRIPT_PATH, { STATUSLINE_QUOTA_WAIT_MS: '3000' });
      const plainFrame1 = stripAnsi(resFrame1.stdout).trim();
      assert.strictEqual(resFrame1.code, 0);
      assert.ok(plainFrame1.includes('91%'), `Frame 1 5h must show 91%, got: "${plainFrame1}"`);
      assert.ok(plainFrame1.includes('89%'), `Frame 1 7d must show 89%, got: "${plainFrame1}"`);
      const diskAfterF1 = JSON.parse(readFileSync(join(homeR40H, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskAfterF1.suppressedMetaQuota?.shortTerm?.gemini?.remaining_percentage, 75.17);
      assert.strictEqual(diskAfterF1.suppressedMetaQuota?.weekly?.gemini?.remaining_percentage, 75.49);

      // Frame 2: Immediately inside 15s cooldown (freshlyFetchedFromLs=false), CLI still sends identical stale lower meta.quota (0.7517 / 0.7549)
      const resFrame2 = await runStatusline({
        email: 'user@example.com',
        model: { display_name: 'Gemini 4 Neon (High)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.7517, reset_time: same5hResetR40 },
          'gemini-weekly': { remaining_fraction: 0.7549, reset_time: sameWeeklyResetR40 }
        },
        terminal_width: 200
      }, homeR40H);
      const plainFrame2 = stripAnsi(resFrame2.stdout).trim();
      assert.strictEqual(resFrame2.code, 0);
      assert.ok(plainFrame2.includes('91%'), `Frame 2 in cooldown must stay 91% despite repeated stale meta.quota 75.17%, got: "${plainFrame2}"`);
      assert.ok(plainFrame2.includes('89%'), `Frame 2 in cooldown must stay 89% despite repeated stale meta.quota 75.49%, got: "${plainFrame2}"`);
      const diskAfterF2 = JSON.parse(readFileSync(join(homeR40H, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskAfterF2.shortTerm.gemini.remaining_percentage, 90.7);
      assert.strictEqual(diskAfterF2.weekly.gemini.remaining_percentage, 89.2);

      // Frame 3: Still in cooldown, CLI meta.quota refreshes to a genuine new lower consumption (0.884 / 0.881) -> suppression clears immediately
      const resFrame3 = await runStatusline({
        email: 'user@example.com',
        model: { display_name: 'Gemini 4 Neon (High)' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.884, reset_time: same5hResetR40 },
          'gemini-weekly': { remaining_fraction: 0.881, reset_time: sameWeeklyResetR40 }
        },
        terminal_width: 200
      }, homeR40H);
      const plainFrame3 = stripAnsi(resFrame3.stdout).trim();
      assert.strictEqual(resFrame3.code, 0);
      assert.ok(plainFrame3.includes('5-hr Available: 88%'), `Frame 3 must accept genuine new consumption 88%, got: "${plainFrame3}"`);
      assert.ok(plainFrame3.includes('7-day Available: 88%'), `Frame 3 must accept genuine new weekly consumption 88%, got: "${plainFrame3}"`);
      const diskAfterF3 = JSON.parse(readFileSync(join(homeR40H, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(diskAfterF3.shortTerm.gemini.remaining_percentage, 88.4);
      assert.strictEqual(diskAfterF3.weekly.gemini.remaining_percentage, 88.1);
      assert.strictEqual(diskAfterF3.suppressedMetaQuota, undefined, 'Suppression map must clear once meta.quota refreshes');
    } finally {
      try { rmSync(homeR40H, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (_) {}
    }

    // Cooldown-period immediate disk modelPools sanitization (no LS polling triggered)
    const homeR40CooldownSanitize = makeTempHome({
      email: 'user@example.com',
      updatedAt: Date.now(),
      lsUpdatedAt: Date.now(),
      lastPollAttemptAt: Date.now(),
      shortTerm: {
        gemini: { remaining_percentage: 91, reset_time: same5hResetR40 },
        '3p': { remaining_percentage: 100 }
      },
      weekly: {
        gemini: { remaining_percentage: 89, reset_time: sameWeeklyResetR40, window: 'weekly' },
        '3p': { remaining_percentage: 100, window: 'weekly' }
      },
      modelPools: {
        claudeopus55: '3p',
        claudeopus55high: 'gemini'
      }
    }, settingsR40);
    try {
      const resCooldownSanitize = await runStatusline({
        email: 'user@example.com',
        model: { display_name: 'Claude Opus 5.5 (High)' },
        terminal_width: 200
      }, homeR40CooldownSanitize);
      const plainCooldownSanitize = stripAnsi(resCooldownSanitize.stdout).trim();
      assert.strictEqual(resCooldownSanitize.code, 0);
      assert.ok(plainCooldownSanitize.includes('100%'), `Claude must render 3p 100% during cooldown, got: "${plainCooldownSanitize}"`);
      const sanitizedDisk = JSON.parse(readFileSync(join(homeR40CooldownSanitize, '.gemini', 'tmp', 'real_quota_cache.json'), 'utf8'));
      assert.strictEqual(sanitizedDisk.modelPools.claudeopus55, '3p');
      assert.strictEqual(sanitizedDisk.modelPools.claudeopus55high, undefined, 'Poisoned modelPools key must be purged from disk immediately even during cooldown');
    } finally {
      try { rmSync(homeR40CooldownSanitize, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (_) {}
    }

    console.log("✅ Test R40 passed!");
  } catch (err) {
    console.error("Test execution failed:", err);
    testsPassed = false;
  }

  if (testsPassed) {
    console.log("\n🎉 All quota-and-context.test.mjs (R1-R7, R9-R15, R28-R33, R35-R40) tests passed successfully!");
    process.exit(0);
  } else {
    console.error("\n❌ Some quota-and-context.test.mjs (R1-R7, R9-R15, R28-R33, R35-R40) tests failed.");
    process.exit(1);
  }
}

main();
