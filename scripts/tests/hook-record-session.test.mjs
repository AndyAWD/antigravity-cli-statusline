import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { maybeAutoSyncCliHooksSync } from '../../skills/agy-cli-statusline/scripts/lib/core/cli-deploy.mjs';
import { hasBOM } from '../../skills/agy-cli-statusline/scripts/lib/core/fs-utils.mjs';
import { readPluginManifestFromDirSync } from '../../skills/agy-cli-statusline/scripts/lib/core/plugin-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK_SCRIPT = path.join(ROOT, 'scripts', 'hooks', 'record-session.mjs');

function runHook(eventName, stdinJson, envExtra = {}) {
  return spawnSync(process.execPath, [HOOK_SCRIPT, eventName], {
    input: typeof stdinJson === 'string' ? stdinJson : JSON.stringify(stdinJson),
    encoding: 'utf8',
    env: { ...process.env, ...envExtra }
  });
}

test('record-session.mjs writes sessions.json & ls_env.json without BOM and isolates from ~/.gemini/tmp', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-test-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const r1 = runHook('SessionStart', {
      conversationId: 'conv-abc-123',
      workspacePaths: ['/tmp/my-proj'],
      modelName: 'Gemini 4 Neon',
      transcriptPath: '/tmp/t.jsonl',
      artifactDirectoryPath: '/tmp/art'
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-xyz'
    });
    assert.equal(r1.status, 0);
    assert.deepEqual(JSON.parse(r1.stdout), {});

    const rStop = runHook('Stop', {
      conversationId: 'conv-abc-123',
      fullyIdle: true
    }, { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(rStop.status, 0);
    assert.deepEqual(JSON.parse(rStop.stdout), { decision: 'allow' });

    const sessionsPath = path.join(pluginData, 'sessions.json');
    const lsEnvPath = path.join(pluginData, 'ls_env.json');
    assert.equal(hasBOM(fs.readFileSync(sessionsPath)), false);
    assert.equal(hasBOM(fs.readFileSync(lsEnvPath)), false);

    const sessionsData = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    assert.equal(sessionsData.latestConversationId, 'conv-abc-123');
    assert.equal(sessionsData.sessions['conv-abc-123'].agentState, 'idle');

    // 確認絕不寫入 ~/.gemini/tmp/*
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('record-session.mjs prunes to 20 sessions and fails open on malformed stdin', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-prune-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    for (let i = 0; i < 23; i++) {
      const res = runHook('PreInvocation', { conversationId: `conv-${i}` }, {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PLUGIN_DATA: pluginData
      });
      assert.equal(res.status, 0);
    }
    const data = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(Object.keys(data.sessions).length, 20);

    const bad = runHook('Stop', '{broken json', { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(bad.status, 0);
    assert.deepEqual(JSON.parse(bad.stdout), { decision: 'allow' });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('record-session.mjs exits within 200ms stdin timeout when pipe stays open and isolates fallback PLUGIN_DATA', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-openpipe-'));
  try {
    const start = Date.now();
    const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome };
    delete env.PLUGIN_DATA;

    const { code, stdout } = await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [HOOK_SCRIPT, 'SessionStart'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env
      });
      let out = '';
      proc.stdout.on('data', (c) => { out += c; });
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error('record-session.mjs hung on open stdin pipe'));
      }, 1500);
      proc.on('close', (exitCode) => {
        clearTimeout(timer);
        resolve({ code: exitCode, stdout: out });
      });
      // 刻意不呼叫 proc.stdin.end() 測試非同步 200ms 逾時保護
    });

    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), {});
    assert.equal(Date.now() - start < 1500, true);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false, 'Fallback without PLUGIN_DATA must never touch ~/.gemini/tmp');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('record-session.mjs preserves lastPlannerModel across worker turns and auto-syncs outdated CLI hooks without touching settings', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-sync-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const manifest = readPluginManifestFromDirSync(ROOT);
    assert.ok(manifest?.version);

    // 1. 保留 planner，不因後續 worker 呼叫被覆寫
    const plannerTurn = runHook('PreInvocation', {
      conversationId: 'conv-planner-keep',
      modelName: 'gemini-4-carbon-high'
    }, { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(plannerTurn.status, 0);

    const workerTurn = runHook('PreInvocation', {
      conversationId: 'conv-planner-keep',
      modelName: 'gemini-flash-worker-agy'
    }, { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(workerTurn.status, 0);

    const unknownPlaceholderTurn = runHook('PreInvocation', {
      conversationId: 'conv-planner-keep',
      modelName: 'MODEL_PLACEHOLDER_M669'
    }, { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(unknownPlaceholderTurn.status, 0);

    const sessData = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(sessData.sessions['conv-planner-keep'].lastPlannerModel, 'gemini-4-carbon-high');
    assert.equal(sessData.sessions['conv-planner-keep'].modelName, 'MODEL_PLACEHOLDER_M669');

    // 2. 不存在的 hooks 目錄不得自動建立
    assert.deepEqual(maybeAutoSyncCliHooksSync({ homeDir: tmpHome, pluginRootDir: ROOT }).reason, 'hook_missing');
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'hooks')), false);

    // 3. 既有舊版 hooks（如 2.1.1）於 record-session 執行時自動同步至新版，且不碰 settings.json 或 ~/.gemini/tmp
    const hooksDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'statusline-quota.mjs'), '// old 2.1.1\n', 'utf8');
    fs.writeFileSync(path.join(hooksDir, 'fetch-local-quota.mjs'), '// old 2.1.1\n', 'utf8');
    fs.writeFileSync(path.join(hooksDir, '.hook-version.json'), JSON.stringify({ pluginVersion: '2.1.1' }), 'utf8');

    const syncRun = runHook('SessionStart', { conversationId: 'conv-sync-1' }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(syncRun.status, 0);

    const updatedMeta = JSON.parse(fs.readFileSync(path.join(hooksDir, '.hook-version.json'), 'utf8'));
    assert.equal(updatedMeta.pluginVersion, manifest.version);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false);

    // 4. 若 hooks 版本新於外掛，絕不降級覆寫
    fs.writeFileSync(path.join(hooksDir, '.hook-version.json'), JSON.stringify({ pluginVersion: '99.0.0' }), 'utf8');
    const newerRes = maybeAutoSyncCliHooksSync({ homeDir: tmpHome, pluginRootDir: ROOT, verifyContentHashes: true });
    assert.equal(newerRes.synced, false);
    assert.equal(newerRes.reason, 'hook_newer');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('record-session.mjs sanitizes incoming conversationTitle / conversation_title and preserves it across subsequent hooks', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-title-test-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const r1 = runHook('SessionStart', {
      conversationId: 'conv-title-hook-1',
      conversationTitle: '\x1b[33m  Sanitized\tHook Title  \nIgnored Second Line'
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(r1.status, 0);

    // Subsequent hook event without conversationTitle must preserve existing sanitized title
    const r2 = runHook('Stop', {
      conversationId: 'conv-title-hook-1',
      fullyIdle: true
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(r2.status, 0);

    // Snake_case conversation_title overrides cleanly when provided
    const r3 = runHook('SessionStart', {
      conversationId: 'conv-title-hook-2',
      conversation_title: '\x1b[32mSnake Case Title\r\nExtra Line'
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(r3.status, 0);

    const sessionsDoc = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(sessionsDoc.sessions['conv-title-hook-1'].conversationTitle, 'Sanitized Hook Title');
    assert.equal(sessionsDoc.sessions['conv-title-hook-2'].conversationTitle, 'Snake Case Title');

    // session_id fallback when conversationId is omitted
    const r4 = runHook('SessionStart', {
      session_id: 'sess-fallback-hook-1',
      model: { display_name: 'Gemini 4 Flash' }
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(r4.status, 0);
    const sessionsDocAfter = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(sessionsDocAfter.sessions['sess-fallback-hook-1'].conversationId, 'sess-fallback-hook-1');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('record-session.mjs marks subagent turns via rootConversationId without hijacking latestConversationId', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-subagent-test-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const rParent = runHook('SessionStart', {
      conversationId: 'root-conv-1',
      modelName: 'Gemini 4 Neon'
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(rParent.status, 0);

    const beforeSub = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    const parentUpdatedBefore = beforeSub.sessions['root-conv-1'].updatedAt;

    const rSub = runHook('PreInvocation', {
      conversationId: 'subagent-conv-1',
      rootConversationId: 'root-conv-1',
      modelName: 'Gemini 4 Flash'
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(rSub.status, 0);

    const afterSub = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(afterSub.latestConversationId, 'root-conv-1', 'Subagent turn must not overwrite latestConversationId');
    assert.equal(afterSub.sessions['subagent-conv-1'].isSubagent, true);
    assert.equal(afterSub.sessions['subagent-conv-1'].rootConversationId, 'root-conv-1');
    assert.ok(afterSub.sessions['root-conv-1'].updatedAt >= parentUpdatedBefore);

    // Non-subagent turn clears stale subagent markers if same ID acts as root
    const rReset = runHook('PreInvocation', {
      conversationId: 'subagent-conv-1',
      rootConversationId: 'subagent-conv-1',
      modelName: 'Gemini 4 Flash'
    }, {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PLUGIN_DATA: pluginData
    });
    assert.equal(rReset.status, 0);
    const afterReset = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(afterReset.latestConversationId, 'subagent-conv-1');
    assert.equal(afterReset.sessions['subagent-conv-1'].isSubagent, undefined);
    assert.equal(afterReset.sessions['subagent-conv-1'].rootConversationId, undefined);

    // Switching to root-conv-2 while subagent of root-conv-1 stops must keep latestConversationId on root-conv-2
    const rRoot2 = runHook('SessionStart', {
      conversationId: 'root-conv-2',
      modelName: 'Gemini 4 Carbon'
    }, { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(rRoot2.status, 0);

    const beforeLateSub = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    const root1UpdatedBefore = beforeLateSub.sessions['root-conv-1'].updatedAt;
    const root2UpdatedBefore = beforeLateSub.sessions['root-conv-2'].updatedAt;

    const rLateSub = runHook('Stop', {
      conversationId: 'subagent-conv-1',
      rootConversationId: 'root-conv-1',
      error: 'transient',
      fullyIdle: true
    }, { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(rLateSub.status, 0);

    const afterLateSub = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(afterLateSub.latestConversationId, 'root-conv-2', 'Background subagent Stop from old root A must not hijack active root B');
    assert.equal(afterLateSub.sessions['root-conv-1'].updatedAt, root1UpdatedBefore);
    assert.ok(afterLateSub.sessions['root-conv-2'].updatedAt >= root2UpdatedBefore);

    // Subsequent clean Stop clears stale error field
    const rCleanStop = runHook('Stop', {
      conversationId: 'subagent-conv-1',
      rootConversationId: 'root-conv-1',
      fullyIdle: true
    }, { HOME: tmpHome, USERPROFILE: tmpHome, PLUGIN_DATA: pluginData });
    assert.equal(rCleanStop.status, 0);
    const afterCleanStop = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(afterCleanStop.sessions['subagent-conv-1'].error, undefined);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('hooks.json fallback command transparently runs record-session.mjs when bare node is missing from PATH and fails open when no Node.js exists', () => {
  if (process.platform === 'win32') return;
  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8'));
  const group = hooksJson['statusline-session-tracker'];
  const startCmd = group.SessionStart[0].command;
  const stopCmd = group.Stop[0].command;

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-fallback-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const fakeNvmNode = path.join(tmpHome, '.nvm', 'versions', 'node', 'v24.14.0', 'bin', 'node');
    fs.mkdirSync(path.dirname(fakeNvmNode), { recursive: true });
    fs.symlinkSync(process.execPath, fakeNvmNode);

    const resStart = spawnSync('/bin/sh', ['-c', startCmd], {
      cwd: ROOT,
      input: JSON.stringify({ conversationId: 'conv-sh-fallback-1', modelName: 'Gemini 4 Neon' }),
      encoding: 'utf8',
      env: {
        PATH: '',
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PLUGIN_DATA: pluginData,
        STATUSLINE_LAUNCHER_NO_SYSTEM_PATHS: '1'
      }
    });
    assert.equal(resStart.status, 0, `hooks.json fallback SessionStart should succeed (stderr: ${resStart.stderr})`);
    assert.deepEqual(JSON.parse(resStart.stdout), {});

    const sessions = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    assert.equal(sessions.latestConversationId, 'conv-sh-fallback-1');
    assert.equal(sessions.sessions['conv-sh-fallback-1'].agentState, 'initializing');

    fs.rmSync(path.join(tmpHome, '.nvm'), { recursive: true, force: true });
    const resNoNodeStart = spawnSync('/bin/sh', ['-c', startCmd], {
      cwd: ROOT,
      input: '{"conversationId":"conv-missing-node"}',
      encoding: 'utf8',
      env: {
        PATH: '',
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PLUGIN_DATA: pluginData,
        STATUSLINE_LAUNCHER_NO_SYSTEM_PATHS: '1'
      }
    });
    assert.equal(resNoNodeStart.status, 0);
    assert.deepEqual(JSON.parse(resNoNodeStart.stdout), {});

    const resNoNodeStop = spawnSync('/bin/sh', ['-c', stopCmd], {
      cwd: ROOT,
      input: '{"conversationId":"conv-missing-node"}',
      encoding: 'utf8',
      env: {
        PATH: '',
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PLUGIN_DATA: pluginData,
        STATUSLINE_LAUNCHER_NO_SYSTEM_PATHS: '1'
      }
    });
    assert.equal(resNoNodeStop.status, 0);
    assert.deepEqual(JSON.parse(resNoNodeStop.stdout), { decision: 'allow' });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
