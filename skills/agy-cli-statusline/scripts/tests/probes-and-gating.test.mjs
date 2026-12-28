import { writeFileSync, readFileSync, mkdirSync, rmSync, mkdtempSync, existsSync, readdirSync, statSync, utimesSync } from 'fs';
import { join } from 'path';
import os from 'os';
import { spawn, execFileSync } from 'child_process';
import assert from 'assert';
import {
  stripAnsi,
  getDisplayWidth,
  getGitBranch,
  getGitDirty,
  extractMetricsAsync,
  calculateContextUsageAsync
} from '../statusline-quota.mjs';
import {
  startIndependentProbes
} from '../lib/collectors/probes.mjs';
import {
  GREEN,
  RED
} from '../lib/renderers/ansi.mjs';
import {
  runStatusline
} from './helpers.mjs';

async function main() {
  console.log("=== Running probes-and-gating.test.mjs (R34) ===");

  let testsPassed = true;

  try {
    // =========================================================================
    // Test Case R34: Gate subprocess & filesystem probes on configured footer items (Issue #33)
    // =========================================================================
    console.log("\n[Test R34] Verifying extractMetricsAsync gates subprocess and filesystem probes on footerItems...");
    const sandboxR34 = mkdtempSync(join(os.tmpdir(), 'statusline-issue33-'));
    const homeR34 = join(sandboxR34, 'home');
    const projR34 = join(sandboxR34, 'repo');
    const convIdR34 = 'conv-r34-probe-gate';
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;

    try {
      mkdirSync(join(homeR34, '.gemini', 'tmp', 'background-processes'), { recursive: true });
      mkdirSync(join(homeR34, '.gemini', 'antigravity-cli', 'brain', convIdR34), { recursive: true });
      mkdirSync(join(projR34, '.agents', 'worker-1'), { recursive: true });

      writeFileSync(join(homeR34, '.gemini', 'tmp', 'real_quota_cache.json'), JSON.stringify({ updatedAt: Date.now() }), 'utf8');
      writeFileSync(join(homeR34, '.gemini', 'tmp', 'pending_input_count'), '4', 'utf8');
      writeFileSync(join(homeR34, '.gemini', 'tmp', 'background-processes', 'job-1.json'), '{}', 'utf8');
      writeFileSync(join(projR34, '.agents', 'worker-1', 'progress.md'), 'active', 'utf8');
      writeFileSync(join(homeR34, '.gemini', 'antigravity-cli', 'brain', convIdR34, 'artifact.metadata.json'), '{}', 'utf8');
      writeFileSync(join(homeR34, '.gemini', 'antigravity-cli', 'cli.log'), 'applyAuthResult: email=r34-user@example.com\n', 'utf8');

      execFileSync('git', ['init', '-b', 'feat-r34'], { cwd: projR34, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projR34, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projR34, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: projR34, windowsHide: true, stdio: 'ignore' });
      writeFileSync(join(projR34, 'dirty.txt'), 'uncommitted', 'utf8');

      const metaR34 = {
        conversation_id: convIdR34,
        model: { display_name: 'Gemini 3.5 Flash' },
        project: { path: projR34 },
        terminal_width: 240
      };
      const quotaInfoR34 = { remaining_percentage: 100, refreshes_in: '' };
      const ctxInfoR34 = { totalInput: 0, contextSize: 1000000, effectiveTokenCeiling: 256000, usedPctNum: 0 };

      process.env.HOME = homeR34;
      process.env.USERPROFILE = homeR34;

      // 1. All 7 probes disabled when footerItems only enables 'model-name'
      const execCallsDisabled = [];
      const spyExecDisabled = async (cmd) => {
        execCallsDisabled.push(cmd);
        return { stdout: '', ok: false, notFound: false };
      };
      const disabledMetrics = await extractMetricsAsync(
        metaR34, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        { footerItems: new Set(['model-name']), execFn: spyExecDisabled }
      );
      assert.strictEqual(execCallsDisabled.length, 0, `Disabled probes must not spawn subprocesses, got: ${JSON.stringify(execCallsDisabled)}`);
      assert.strictEqual(disabledMetrics.gitBranch, 'No VC', 'Disabled git-branch must not probe git');
      assert.strictEqual(disabledMetrics.vcsDirtyFlag, false, 'Disabled vcs-dirty must not probe git status');
      assert.strictEqual(disabledMetrics.memUsage, '0MB', 'Disabled memory-usage must not probe process memory');
      assert.strictEqual(disabledMetrics.pendingInputCount, 0, 'Disabled pending-input must not probe filesystem');
      assert.strictEqual(disabledMetrics.backgroundTasksCount, 0, 'Disabled background-tasks must not probe filesystem');
      assert.strictEqual(disabledMetrics.subagentsCount, 0, 'Disabled subagents must not probe filesystem');
      assert.strictEqual(disabledMetrics.artifactsCount, 0, 'Disabled artifacts must not probe filesystem');

      // 2. Single-item gating: enabling one probe runs only that probe
      const branchCalls = [];
      const branchOpts = [];
      const branchMetrics = await extractMetricsAsync(
        metaR34, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        {
          footerItems: ['git-branch'],
          execFn: async (cmd, opts) => {
            branchCalls.push(cmd);
            branchOpts.push(opts);
            return { stdout: 'feat-r34', ok: true, notFound: false };
          }
        }
      );
      assert.strictEqual(branchCalls.length, 1);
      assert.ok(branchCalls[0].includes('branch'), `Expected git branch probe, got: ${branchCalls[0]}`);
      assert.strictEqual(branchOpts[0]?.execArgs?.[0], '--no-optional-locks', 'git-branch probe must pass --no-optional-locks');
      assert.strictEqual(branchOpts[0]?.env?.GIT_OPTIONAL_LOCKS, '0', 'git-branch probe must set GIT_OPTIONAL_LOCKS=0');
      assert.strictEqual(branchOpts[0]?.killSignal, 'SIGTERM', 'git-branch probe must use SIGTERM instead of SIGKILL');
      assert.strictEqual(branchMetrics.gitBranch, 'feat-r34');
      assert.strictEqual(branchMetrics.vcsDirtyFlag, false);
      assert.strictEqual(branchMetrics.memUsage, '0MB');
      assert.strictEqual(branchMetrics.pendingInputCount, 0);
      assert.strictEqual(branchMetrics.backgroundTasksCount, 0);
      assert.strictEqual(branchMetrics.subagentsCount, 0);
      assert.strictEqual(branchMetrics.artifactsCount, 0);

      const dirtyCalls = [];
      const dirtyOpts = [];
      const dirtyMetrics = await extractMetricsAsync(
        metaR34, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        {
          footerItems: ['vcs-dirty'],
          execFn: async (cmd, opts) => {
            dirtyCalls.push(cmd);
            dirtyOpts.push(opts);
            return { stdout: '?? dirty.txt', ok: true, notFound: false };
          }
        }
      );
      assert.strictEqual(dirtyCalls.length, 1);
      assert.ok(dirtyCalls[0].includes('status --porcelain'), `Expected git status probe, got: ${dirtyCalls[0]}`);
      assert.strictEqual(dirtyOpts[0]?.execArgs?.[0], '--no-optional-locks', 'vcs-dirty probe must pass --no-optional-locks');
      assert.strictEqual(dirtyOpts[0]?.env?.GIT_OPTIONAL_LOCKS, '0', 'vcs-dirty probe must set GIT_OPTIONAL_LOCKS=0');
      assert.strictEqual(dirtyOpts[0]?.killSignal, 'SIGTERM', 'vcs-dirty probe must use SIGTERM instead of SIGKILL');
      assert.strictEqual(dirtyMetrics.vcsDirtyFlag, true);
      assert.strictEqual(dirtyMetrics.gitBranch, 'No VC');
      assert.strictEqual(dirtyMetrics.memUsage, '0MB');

      const memCalls = [];
      const memMetrics = await extractMetricsAsync(
        metaR34, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        {
          footerItems: ['memory-usage'],
          execFn: async (cmd) => {
            memCalls.push(cmd);
            return { stdout: process.platform === 'win32' ? String(256 * 1024 * 1024) : String(256 * 1024), ok: true, notFound: false };
          }
        }
      );
      assert.strictEqual(memCalls.length, 1);
      assert.ok(
        process.platform === 'win32' ? memCalls[0].includes('powershell.exe') : memCalls[0].includes('ps '),
        `Expected memory probe command, got: ${memCalls[0]}`
      );
      assert.strictEqual(memMetrics.memUsage, '256MB');
      assert.strictEqual(memMetrics.gitBranch, 'No VC');
      assert.strictEqual(memMetrics.vcsDirtyFlag, false);

      const fsGateExpectations = [
        { item: 'pending-input', field: 'pendingInputCount', expected: 4 },
        { item: 'background-tasks', field: 'backgroundTasksCount', expected: 1 },
        { item: 'subagents', field: 'subagentsCount', expected: 1 },
        { item: 'artifacts', field: 'artifactsCount', expected: 1 }
      ];
      for (const { item, field, expected } of fsGateExpectations) {
        const calls = [];
        const m = await extractMetricsAsync(
          metaR34, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
          {
            footerItems: [item],
            execFn: async (cmd) => {
              calls.push(cmd);
              return { stdout: '', ok: false, notFound: false };
            }
          }
        );
        assert.strictEqual(calls.length, 0, `${item} must not trigger subprocess probes`);
        assert.strictEqual(m[field], expected, `${item} must still resolve ${field}=${expected}`);
        for (const other of fsGateExpectations) {
          if (other.item !== item) {
            assert.strictEqual(m[other.field], 0, `${other.item} must stay 0 when only ${item} is enabled`);
          }
        }
      }

      // Subagent filtering tolerates null entries and leaves the caller's meta unchanged
      const rawSubagents = [null, { status: 'completed' }, { status: 'running' }, 'legacy-entry'];
      const metaSubagents = { ...metaR34, subagents: rawSubagents };
      const subagentMetrics = await extractMetricsAsync(
        metaSubagents, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        { footerItems: ['subagents'] }
      );
      assert.strictEqual(subagentMetrics.subagentsCount, 2, 'Only active, non-null subagents must be counted');
      assert.strictEqual(metaSubagents.subagents, rawSubagents, 'meta.subagents must not be reassigned');
      assert.strictEqual(rawSubagents.length, 4, 'meta.subagents entries must not be removed');

      // project.path === '/' must fall back to '/' instead of empty basename('')
      const rootMetrics = await extractMetricsAsync(
        { ...metaR34, project: { path: '/' } }, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        { footerItems: ['project-path'] }
      );
      assert.strictEqual(rootMetrics.projectName, '/', 'Root path projectName must fall back to "/"');

      // 3. Enabled real probes & E2E output stay unchanged
      const allProbeItems = [
        'model-name', 'git-branch', 'vcs-dirty', 'memory-usage',
        'pending-input', 'background-tasks', 'subagents', 'artifacts'
      ];
      const enabledRealMetrics = await extractMetricsAsync(
        metaR34, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        { footerItems: new Set(allProbeItems) }
      );
      assert.strictEqual(enabledRealMetrics.gitBranch, 'feat-r34');
      assert.strictEqual(enabledRealMetrics.vcsDirtyFlag, true);
      assert.ok(parseInt(enabledRealMetrics.memUsage, 10) > 0, `Expected positive RAM MB, got: ${enabledRealMetrics.memUsage}`);
      assert.strictEqual(enabledRealMetrics.pendingInputCount, 4);
      assert.strictEqual(enabledRealMetrics.backgroundTasksCount, 1);
      assert.strictEqual(enabledRealMetrics.subagentsCount, 1);
      assert.strictEqual(enabledRealMetrics.artifactsCount, 1);

      const tmpDirR34 = join(homeR34, '.gemini', 'tmp');
      const quotaCachePathR34 = join(tmpDirR34, 'real_quota_cache.json');
      const quotaCacheBefore = readFileSync(quotaCachePathR34, 'utf8');
      writeFileSync(join(homeR34, '.gemini', 'settings.json'), JSON.stringify({
        ui: { language: 'us', footer: { items: allProbeItems } }
      }), 'utf8');
      const resE2eEnabled = await runStatusline(metaR34, homeR34);
      const plainE2eEnabled = stripAnsi(resE2eEnabled.stdout).trim();
      assert.strictEqual(resE2eEnabled.code, 0);
      assert.ok(plainE2eEnabled.includes('Branch: feat-r34'), `Expected Branch: feat-r34 in: ${plainE2eEnabled}`);
      assert.ok(plainE2eEnabled.includes('VCS Status: uncommitted'), `Expected VCS Status: uncommitted in: ${plainE2eEnabled}`);
      assert.ok(/RAM: \d+MB/.test(plainE2eEnabled), `Expected RAM in: ${plainE2eEnabled}`);
      assert.ok(plainE2eEnabled.includes('Queue: 4'), `Expected Queue: 4 in: ${plainE2eEnabled}`);
      assert.ok(plainE2eEnabled.includes('BG: 1'), `Expected BG: 1 in: ${plainE2eEnabled}`);
      assert.ok(plainE2eEnabled.includes('Subagents: 1'), `Expected Subagents: 1 in: ${plainE2eEnabled}`);
      assert.ok(plainE2eEnabled.includes('Outputs: 1'), `Expected Outputs: 1 in: ${plainE2eEnabled}`);

      writeFileSync(join(homeR34, '.gemini', 'settings.json'), JSON.stringify({
        ui: { language: 'us', footer: { items: ['model-name'] } }
      }), 'utf8');
      const resE2eDisabled = await runStatusline(metaR34, homeR34);
      const plainE2eDisabled = stripAnsi(resE2eDisabled.stdout).trim();
      assert.strictEqual(resE2eDisabled.code, 0);
      assert.strictEqual(plainE2eDisabled, 'Model: Gemini 3.5 Flash');

      // main() skips quota, context and CLI log I/O when no footer item needs them
      assert.strictEqual(readFileSync(quotaCachePathR34, 'utf8'), quotaCacheBefore, 'Quota cache must stay untouched without quota/account items');
      const ctxFiles = readdirSync(tmpDirR34).filter(f => f.startsWith('ctx_'));
      assert.deepStrictEqual(ctxFiles, [], 'Context cache must not be written without context/token items');
      const accountCachePathR34 = join(tmpDirR34, 'account_meta_cache.json');
      const accountCacheAfter = existsSync(accountCachePathR34) ? JSON.parse(readFileSync(accountCachePathR34, 'utf8')) : {};
      assert.strictEqual(accountCacheAfter.email, undefined, 'CLI log must not be scanned without account-email');

      writeFileSync(join(homeR34, '.gemini', 'settings.json'), JSON.stringify({
        ui: { language: 'us', footer: { items: ['account-email'] } }
      }), 'utf8');
      const resE2eEmail = await runStatusline(metaR34, homeR34);
      assert.strictEqual(resE2eEmail.code, 0);
      assert.ok(stripAnsi(resE2eEmail.stdout).includes('r34-user@example.com'), `account-email must still read the CLI log, got: ${resE2eEmail.stdout}`);

      // 4. prestartedProbes must start probes early and reuse results without re-invoking execFn
      let prestartExecCount = 0;
      const prestartExec = async (cmd) => {
        prestartExecCount++;
        if (cmd.includes('branch')) return { stdout: 'pre-branch', ok: true, notFound: false };
        if (cmd.includes('status')) return { stdout: ' M file.js', ok: true, notFound: false };
        return { stdout: '', ok: false, notFound: false };
      };
      const prestartedProbes = startIndependentProbes(metaR34, 'us', {
        footerItems: ['git-branch', 'vcs-dirty'],
        workspacePath: projR34,
        execFn: prestartExec
      });
      const prestartResolved = await extractMetricsAsync(
        metaR34, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        {
          footerItems: ['git-branch', 'vcs-dirty'],
          workspacePath: projR34,
          prestartedProbes,
          execFn: async () => {
            throw new Error('execFn must not be called again when prestartedProbes is supplied');
          }
        }
      );
      assert.strictEqual(prestartExecCount, 2, 'startIndependentProbes must invoke git branch & status once');
      assert.strictEqual(prestartResolved.gitBranch, 'pre-branch');
      assert.strictEqual(prestartResolved.vcsDirtyFlag, true);

      // Verify conversation-title extraction & truncation without spawning subprocesses
      const longTitle = 'refactor: implement cross-platform conversation-title metric cleanly';
      const titleMeta = {
        ...metaR34,
        conversation_title: `\x1b[36m${longTitle}\nignored-second-line`
      };
      const clampedCliTitle = await extractMetricsAsync(
        titleMeta, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        {
          footerItems: ['conversation-title'],
          termWidth: 40, // 40 - 16 = 24
          execFn: async () => {
            throw new Error('execFn must not be called for conversation-title');
          }
        }
      );
      assert.strictEqual(getDisplayWidth(clampedCliTitle.conversationTitle), 24);
      assert.strictEqual(clampedCliTitle.conversationTitle.length, 23);
      assert.ok(clampedCliTitle.conversationTitle.endsWith('…'));

      const minClampedTitle = await extractMetricsAsync(
        titleMeta, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        { footerItems: ['conversation-title'], termWidth: 20 } // max(12, 20-16) = 12
      );
      assert.strictEqual(minClampedTitle.conversationTitle, 'refactor:…');
      assert.ok(getDisplayWidth(minClampedTitle.conversationTitle) <= 12);

      const appTitle = await extractMetricsAsync(
        titleMeta, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
        { footerItems: ['conversation-title'], maxTitleWidth: 60 }
      );
      assert.strictEqual(getDisplayWidth(appTitle.conversationTitle), 60);
      assert.strictEqual(appTitle.conversationTitle.length, 59);
      assert.ok(appTitle.conversationTitle.endsWith('…'));

      // Verify cache-hit gating:
      // 1) Enabling cache-hit with meta.context_window.current_usage spawns 0 subprocesses
      const cacheHitExecCalls = [];
      const metaWithCacheUsage = {
        ...metaR34,
        context_window: {
          context_window_size: 1000000,
          current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 }
        }
      };
      const ctxWithCacheUsage = await calculateContextUsageAsync(metaWithCacheUsage, convIdR34, {}, {}, { allowTranscriptFallback: true });
      const cacheHitMetrics = await extractMetricsAsync(
        metaWithCacheUsage, 'us', 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxWithCacheUsage, quotaInfoR34,
        {
          footerItems: ['cache-hit', 'cache-hit-bar'],
          execFn: async (cmd) => {
            cacheHitExecCalls.push(cmd);
            return { stdout: '', ok: false, notFound: false };
          }
        }
      );
      assert.strictEqual(cacheHitExecCalls.length, 0, 'cache-hit with meta current_usage must spawn 0 subprocesses');
      assert.strictEqual(cacheHitMetrics.cacheHitRatePct, 90);
      assert.strictEqual(cacheHitMetrics.cacheHitRateVal, '90.0%');

      // 2) Disabling cache-hit & context metrics skips transcript.jsonl & ctx_<id>.json I/O
      const convGateNoCtx = 'conv-r34-no-ctx-io';
      const logsNoCtx = join(homeR34, '.gemini', 'antigravity-cli', 'brain', convGateNoCtx, '.system_generated', 'logs');
      mkdirSync(logsNoCtx, { recursive: true });
      writeFileSync(
        join(logsNoCtx, 'transcript.jsonl'),
        JSON.stringify({ type: 'assistant', usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 } }) + '\n',
        'utf8'
      );
      writeFileSync(
        join(homeR34, '.gemini', 'settings.json'),
        JSON.stringify({ ui: { language: 'us', footer: { items: ['model-name'] } } }),
        'utf8'
      );
      const resNoCacheMetric = await runStatusline({
        conversation_id: convGateNoCtx,
        model: { display_name: 'Gemini 3.5 Flash' },
        terminal_width: 120
      }, homeR34);
      assert.strictEqual(resNoCacheMetric.code, 0);
      assert.strictEqual(
        existsSync(join(homeR34, '.gemini', 'tmp', `ctx_${convGateNoCtx}.json`)),
        false,
        'Disabling context/cache metrics must not touch or create ctx_<id>.json'
      );

      // 4. session_id fallback in extractMetricsAsync for conversation-id & artifacts directory scan
      const sessionOnlyMetrics = await extractMetricsAsync(
        { session_id: convIdR34, model: { display_name: 'Gemini 3.5 Flash' }, project: { path: projR34 }, terminal_width: 240 },
        'us',
        'Gemini 3.5 Flash',
        null,
        {},
        quotaInfoR34,
        ctxInfoR34,
        quotaInfoR34,
        { footerItems: ['artifacts', 'conversation-id'] }
      );
      assert.strictEqual(sessionOnlyMetrics.artifactsCount, 1, 'extractMetricsAsync must fall back to meta.session_id when scanning artifacts');
      assert.strictEqual(sessionOnlyMetrics.conversationIdShort, convIdR34.replace(/-/g, '').slice(0, 8), 'extractMetricsAsync must fall back to meta.session_id for conversation-id');

      // 5. Enabling all 41 metrics (52 items) without env wait overrides completes cleanly within budget and exits 0
      const all41Items = [
        'model-name', 'active-model', 'account-email', 'plan-tier', 'sandbox-status', 'n',
        'agent-profile', 'agent-state', 'subagents', 'artifacts', 'pending-input', 'background-tasks', 'tool-confirmation', 'n', 'n',
        'context-used', 'context-used-bar', 'token-count', 'token-count-bar', 'cache-hit', 'cache-hit-bar', 'cache-hit-total', 'cache-hit-total-bar', 'n',
        'quota', 'quota-bar', 'quota-reset-countdown', 'quota-reset-time', 'n',
        'quota-weekly', 'quota-weekly-bar', 'quota-weekly-countdown', 'quota-weekly-reset-time', 'n', 'n',
        'vcs-dirty', 'vcs-type', 'git-branch', 'n', 'project-path', 'project-full-path', 'n', 'n',
        'mode', 'conversation-id', 'conversation-title', 'memory-usage', 'cli-version', 'app-version', 'plugin-version', 'n', 'plugin-update'
      ];
      writeFileSync(join(homeR34, '.gemini', 'settings.json'), JSON.stringify({
        ui: { language: 'zh-tw', footer: { items: all41Items } }
      }), 'utf8');
      const allStart = Date.now();
      const resAll41 = await runStatusline({
        ...metaR34,
        conversation_id: 'conv-r34-all41',
        terminal_width: 140
      }, homeR34);
      const allElapsed = Date.now() - allStart;
      assert.strictEqual(resAll41.code, 0, `All 41 metrics statusline failed: ${resAll41.stderr}`);
      assert.ok(allElapsed < 2500, `All 41 metrics statusline took too long (${allElapsed}ms)`);

      // 6. getGitBranch fast-path via .git/HEAD without subprocess & detached HEAD fallback
      const fastHeadRepo = join(sandboxR34, 'fast-head-repo');
      mkdirSync(join(fastHeadRepo, '.git'), { recursive: true });
      writeFileSync(join(fastHeadRepo, '.git', 'HEAD'), 'ref: refs/heads/feat/fast-head\n', 'utf8');
      const fastBranch = await getGitBranch('us', fastHeadRepo);
      assert.strictEqual(fastBranch, 'feat/fast-head', 'getGitBranch must resolve ref: refs/heads/... directly from .git/HEAD');

      // Detached HEAD or real git repo falls back cleanly via git CLI
      const detachedRepo = join(sandboxR34, 'detached-repo');
      mkdirSync(detachedRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: detachedRepo, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: detachedRepo, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: detachedRepo, windowsHide: true, stdio: 'ignore' });
      writeFileSync(join(detachedRepo, 'a.txt'), 'hi', 'utf8');
      execFileSync('git', ['add', 'a.txt'], { cwd: detachedRepo, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: detachedRepo, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['checkout', '--detach'], { cwd: detachedRepo, windowsHide: true, stdio: 'ignore' });
      const detachedBranch = await getGitBranch('us', detachedRepo);
      assert.strictEqual(detachedBranch, 'HEAD', 'Detached HEAD must still fall back to git CLI cleanly');

      // 7. Hard watchdog timeout guarantees clean exit code 0 and non-empty fallback output
      const watchdogStart = Date.now();
      const resWatchdog = await runStatusline(
        {
          ...metaR34,
          conversation_id: 'conv-r34-watchdog',
          model: { display_name: 'Gemini 4 Neon (High)' },
          terminal_width: 140
        },
        homeR34,
        undefined,
        { STATUSLINE_HARD_TIMEOUT_MS: '1' }
      );
      const watchdogElapsed = Date.now() - watchdogStart;
      assert.strictEqual(resWatchdog.code, 0, `Watchdog statusline must exit 0, stderr: ${resWatchdog.stderr}`);
      assert.ok(resWatchdog.stdout.trim().length > 0, 'Watchdog statusline must always emit non-empty output');
      assert.ok(watchdogElapsed < 2000, `Watchdog statusline took too long (${watchdogElapsed}ms)`);

      // 8. getGitDirty must never acquire index.lock or rewrite .git/index (even with stale index mtime or existing lock)
      const lockSafeRepo = join(sandboxR34, 'lock-safe-repo');
      mkdirSync(lockSafeRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: lockSafeRepo, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: lockSafeRepo, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: lockSafeRepo, windowsHide: true, stdio: 'ignore' });
      const trackedPath = join(lockSafeRepo, 'tracked.txt');
      writeFileSync(trackedPath, 'clean\n', 'utf8');
      execFileSync('git', ['add', 'tracked.txt'], { cwd: lockSafeRepo, windowsHide: true, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: lockSafeRepo, windowsHide: true, stdio: 'ignore' });

      const indexPath = join(lockSafeRepo, '.git', 'index');
      const lockPath = join(lockSafeRepo, '.git', 'index.lock');
      const oldTime = new Date('2020-01-01T00:00:00.000Z');
      utimesSync(indexPath, oldTime, oldTime);
      const touchedTime = new Date('2021-01-01T00:00:00.000Z');
      utimesSync(trackedPath, touchedTime, touchedTime);

      assert.strictEqual(await getGitDirty(lockSafeRepo), false, 'Untouched content must report clean without rewriting index');
      assert.strictEqual(existsSync(lockPath), false, 'getGitDirty must not leave behind .git/index.lock');
      assert.strictEqual(
        Math.floor(statSync(indexPath).mtimeMs / 1000),
        Math.floor(oldTime.getTime() / 1000),
        'getGitDirty must not rewrite .git/index when refreshing stat cache'
      );

      writeFileSync(lockPath, '', 'utf8');
      writeFileSync(trackedPath, 'modified\n', 'utf8');
      assert.strictEqual(await getGitDirty(lockSafeRepo), true, 'getGitDirty must still detect dirty worktree when .git/index.lock exists');

      // 9. sandbox-status follows binary official spec (meta.sandbox.enabled only) across 4 locales & E2E
      const sandboxExpectations = {
        'zh-tw': { on: '啟用', off: '關閉' },
        'zh-cn': { on: '启用', off: '关闭' },
        'us': { on: 'on', off: 'off' },
        'jp': { on: 'オン', off: 'オフ' }
      };
      const disabledSandboxCases = [
        { desc: 'enabled=false', patch: { sandbox: { enabled: false } } },
        { desc: 'missing sandbox', patch: {} },
        { desc: 'sandbox=null', patch: { sandbox: null } },
        { desc: 'sandbox={}', patch: { sandbox: {} } }
      ];
      for (const [locale, exp] of Object.entries(sandboxExpectations)) {
        const mOn = await extractMetricsAsync(
          { ...metaR34, sandbox: { enabled: true } },
          locale, 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
          { footerItems: ['sandbox-status'], execFn: async () => ({ stdout: '', ok: false, notFound: false }) }
        );
        assert.strictEqual(mOn.sandboxEnabled, true, `[${locale}] enabled=true must set sandboxEnabled=true`);
        assert.strictEqual(mOn.sandboxStatusVal, exp.on, `[${locale}] enabled=true mismatch`);
        assert.deepStrictEqual(
          Object.keys(mOn).filter(k => k.toLowerCase().includes('sandbox')).sort(),
          ['sandboxEnabled', 'sandboxStatusVal'],
          `[${locale}] must only expose binary sandbox fields`
        );

        for (const c of disabledSandboxCases) {
          const mOff = await extractMetricsAsync(
            { ...metaR34, ...c.patch },
            locale, 'Gemini 3.5 Flash', null, {}, quotaInfoR34, ctxInfoR34, quotaInfoR34,
            { footerItems: ['sandbox-status'], execFn: async () => ({ stdout: '', ok: false, notFound: false }) }
          );
          assert.strictEqual(mOff.sandboxEnabled, false, `[${locale}] ${c.desc} must set sandboxEnabled=false`);
          assert.strictEqual(mOff.sandboxStatusVal, exp.off, `[${locale}] ${c.desc} mismatch`);
          assert.deepStrictEqual(
            Object.keys(mOff).filter(k => k.toLowerCase().includes('sandbox')).sort(),
            ['sandboxEnabled', 'sandboxStatusVal'],
            `[${locale}] ${c.desc} must only expose binary sandbox fields`
          );
        }
      }

      writeFileSync(join(homeR34, '.gemini', 'settings.json'), JSON.stringify({
        ui: { language: 'zh-tw', footer: { items: ['sandbox-status'] } }
      }), 'utf8');
      const resSandboxOn = await runStatusline({ ...metaR34, sandbox: { enabled: true } }, homeR34);
      assert.strictEqual(resSandboxOn.code, 0, resSandboxOn.stderr);
      assert.ok(resSandboxOn.stdout.includes(GREEN), `Expected GREEN for sandbox enabled in: ${JSON.stringify(resSandboxOn.stdout)}`);
      assert.strictEqual(stripAnsi(resSandboxOn.stdout).trim(), '沙盒狀態: 啟用');

      const resSandboxOff = await runStatusline({ ...metaR34, sandbox: { enabled: false } }, homeR34);
      assert.strictEqual(resSandboxOff.code, 0, resSandboxOff.stderr);
      assert.ok(resSandboxOff.stdout.includes(RED), `Expected RED for sandbox disabled in: ${JSON.stringify(resSandboxOff.stdout)}`);
      assert.strictEqual(stripAnsi(resSandboxOff.stdout).trim(), '沙盒狀態: 關閉');

      console.log("✅ Test R34 passed! (Subprocess and filesystem probes are gated on configured footer items)");
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      try { rmSync(sandboxR34, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    }
    } catch (err) {
      console.error("Test R34 execution failed:", err);
      testsPassed = false;
    }

  if (testsPassed) {
    console.log("\n🎉 All probes-and-gating.test.mjs (R34) tests passed successfully!");
    process.exit(0);
  } else {
    console.error("\n❌ Some probes-and-gating.test.mjs (R34) tests failed.");
    process.exit(1);
  }
}

main();
