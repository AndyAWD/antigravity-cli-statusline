import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasBOM } from '../../skills/agy-cli-statusline/scripts/lib/core/fs-utils.mjs';
import {
  extractConversationTitle,
  parseAnnotationPbtxtTitle,
  readAnnotationTitleAsync
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/ls-rpc.mjs';
import { parseMetricRenderPayload } from '../mcp/ansi-segments.mjs';
import { validateCliLayoutInput } from '../mcp/cli-settings-bridge.mjs';
import { collectLsTelemetryAsync, requestConversation, resetLsTelemetryMemoryCache } from '../mcp/ls-telemetry.mjs';
import { StatuslineMcpHandler } from '../mcp/server.mjs';
import { isOutdatedCliHookSync, StatuslineService } from '../mcp/statusline-service.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_SCRIPT = path.join(ROOT, 'scripts', 'mcp', 'server.mjs');

test('MCP server hides statusline_save_config from non-UI clients (CLI) and enforces uiSessionToken for UI clients', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-test-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const cliSettingsPath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      statusLine: { enabled: true, type: 'command', command: '/usr/local/bin/node /custom/statusline-quota.mjs' },
      ui: { language: 'us', footer: { items: ['model-name', 'quota'], labelStyle: 'emoji' } }
    }), 'utf8');

    const mockService = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '1.12.0', latestTag: 'v1.12.0' }),
      collectLsTelemetryFn: async () => ({
        cache: {
          shortTerm: { gemini: { remaining_percentage: 82, reset_time: new Date(Date.now() + 3600 * 1000).toISOString() } },
          weekly: { gemini: { remaining_percentage: 90, reset_time: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString() } },
          email: 'user@example.com',
          planTier: 'Pro'
        },
        runtimeTelemetry: {
          modelDisplayName: 'Gemini 4 Neon',
          maxContextTokens: 512000,
          estimatedTokensUsed: 120000,
          tokenBreakdown: [{ name: 'System Prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 5000 }]
        },
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
      })
    });

    // 1. 模擬 CLI（未宣告 io.modelcontextprotocol/ui）
    const cliHandler = new StatuslineMcpHandler({ service: mockService });
    await cliHandler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} } });
    const cliTools = await cliHandler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(cliTools.result.tools.map(t => t.name), ['statusline_dashboard']);

    const cliSaveAttempt = await cliHandler.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'statusline_save_config', arguments: { uiSessionToken: 'fake', action: 'save-both' } }
    });
    assert.equal(cliSaveAttempt.result.isError, true);

    // 2. 模擬 Antigravity 2.0 App（宣告 io.modelcontextprotocol/ui）
    const appHandler = new StatuslineMcpHandler({ service: mockService });
    await appHandler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } }
    });
    const appTools = await appHandler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(appTools.result.tools.map(t => t.name), ['statusline_dashboard', 'statusline_save_config']);

    const dashRes = await appHandler.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'statusline_dashboard', arguments: {} }
    });
    const token = dashRes.result.structuredContent.uiSessionToken;
    assert.ok(token && token.length >= 32);
    assert.equal(dashRes.result.content[0].text.includes(token), false, 'uiSessionToken must never leak into plain-text content');
    assert.equal(dashRes.result.structuredContent.session.hasWorkspace, false, 'No workspace must not leak PLUGIN_ROOT');
    assert.equal(
      dashRes.result.structuredContent.renderedItems.text['project-path'].valueText.includes('antigravity-cli-statusline'),
      false,
      'project-path must not leak PLUGIN_ROOT basename when no workspace'
    );
    assert.equal(
      dashRes.result.structuredContent.renderedItems.text['project-full-path'].valueText.includes(ROOT),
      false,
      'project-full-path must not leak PLUGIN_ROOT path when no workspace'
    );

    // 錯誤 token 必須被拒絕
    const badSave = await appHandler.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'statusline_save_config', arguments: { uiSessionToken: 'wrong', action: 'save-panel' } }
    });
    assert.equal(badSave.result.isError, true);

    // 正確 token 同步寫回 CLI 設定（保留原 statusLine.command、無 BOM）
    const goodSave = await appHandler.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'statusline_save_config',
        arguments: {
          uiSessionToken: token,
          action: 'save-both',
          deployHooks: true,
          layout: {
            lang: 'zh-tw',
            items: ['model-name', 'n', 'quota'],
            itemStyles: { quota: 'emoji' },
            labelStyle: 'text',
            timeFormat: '24h',
            barLength: 12
          }
        }
      }
    });
    assert.equal(goodSave.result.structuredContent.ok, true);
    const updatedCli = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(hasBOM(fs.readFileSync(cliSettingsPath)), false);
    assert.equal(updatedCli.statusLine.command, '/usr/local/bin/node /custom/statusline-quota.mjs');
    assert.deepEqual(updatedCli.ui.footer.items, ['model-name', 'n', 'quota']);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'hooks', '.hook-version.json')), true);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false, '2.0 service must never write ~/.gemini/tmp');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('MCP stdio server handles Content-Length framing and resources/read', async () => {
  const proc = spawn(process.execPath, [SERVER_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const sendFramed = (obj) => {
      const json = JSON.stringify(obj);
      proc.stdin.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    };
    const responses = [];
    let buf = Buffer.alloc(0);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MCP stdio timeout')), 4000);
      proc.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const headerEnd = buf.indexOf('\r\n\r\n');
          if (headerEnd === -1) break;
          const header = buf.subarray(0, headerEnd).toString('utf8');
          const m = /Content-Length:\s*(\d+)/i.exec(header);
          const len = m ? Number(m[1]) : 0;
          if (buf.length < headerEnd + 4 + len) break;
          const body = buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
          buf = buf.subarray(headerEnd + 4 + len);
          responses.push(JSON.parse(body));
          if (responses.length >= 2) {
            clearTimeout(timer);
            resolve();
            break;
          }
        }
      });
      sendFramed({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} } });
      sendFramed({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'ui://statusline/app.html' } });
    });

    assert.equal(responses[0].id, 1);
    assert.equal(responses[1].result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(responses[1].result.contents[0].text.includes('<!doctype html>'));
  } finally {
    proc.kill();
  }
});

test('parseMetricRenderPayload extracts valueSegments without repeating label prefix', () => {
  const payload = parseMetricRenderPayload('\x1b[38;2;255;255;255m模型:\x1b[0m \x1b[38;2;71;150;227m\x1b[1mGemini\x1b[0m');
  assert.equal(payload.label, '模型');
  assert.equal(payload.valueText, 'Gemini');
  assert.equal(payload.valueSegments.map(s => s.text).join(''), 'Gemini');
  assert.equal(payload.valueSegments[0].color, '#4796e3');
});

test('parse-order-expression resolves non-active metrics & save-both preserves CLI R27 contract', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r27-test-'));
  try {
    const cliSettingsPath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    // CLI R27：labelStyle: 'emoji' + itemStyles: {} 在 CLI 等效於全文字
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'zh-tw', footer: { items: ['model-name', 'quota'], labelStyle: 'emoji', itemStyles: {} } }
    }), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      fetchReleaseFn: async () => ({ ok: false }),
      collectLsTelemetryFn: async () => ({
        cache: null,
        runtimeTelemetry: null,
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'public_only', warning: '' }
      })
    });

    const snapRes = await svc.getDashboardSnapshot();
    assert.equal(snapRes.snapshot.cliLayout.labelStyle, 'text', 'CLI R27 itemStyles: {} must inherit as text');
    assert.equal(snapRes.snapshot.quotas.argon, undefined, 'Removed Argon quota must not exist in snapshot.quotas');
    assert.equal(snapRes.plainText.includes('Quota (5h / 7d):'), true, 'Plain text summary must show Quota (5h / 7d)');
    assert.equal(snapRes.plainText.includes('Argon'), false, 'Plain text summary must not mention Argon');
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false, 'StatuslineService fallback must never touch ~/.gemini/tmp');

    const parsedRes = await svc.saveConfig({
      action: 'parse-order-expression',
      layout: { items: ['model-name'] },
      orderExpression: 'e:quota-weekly, 12, n, model-name'
    });
    assert.deepEqual(parsedRes.parsed.items, ['quota-weekly', 'quota-weekly-countdown', 'n', 'model-name']);
    assert.equal(parsedRes.parsed.itemStyles['quota-weekly'], 'emoji');

    // 舊設定若仍殘留 quota-argon*，getDashboardSnapshot() 須自動過濾而不影響其他有效指標
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'zh-tw', footer: { items: ['model-name', 'quota-argon', 'quota-argon-bar', 'quota'] } }
    }), 'utf8');
    const legacySnapRes = await svc.getDashboardSnapshot({ forceRefresh: true });
    assert.deepEqual(legacySnapRes.snapshot.cliLayout.items, ['model-name', 'quota']);

    // 全 Emoji 同步至 CLI 時應刪除 itemStyles 鍵
    await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'quota'], itemStyles: {}, labelStyle: 'emoji' }
    });
    const cliAllEmoji = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(cliAllEmoji.ui.footer.labelStyle, 'emoji');
    assert.equal('itemStyles' in cliAllEmoji.ui.footer, false);

    // 混搭（全域 emoji + 單項 text）同步至 CLI 時應具象化為 labelStyle: 'text' + itemStyles
    await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'quota'], itemStyles: { 'model-name': 'text' }, labelStyle: 'emoji' }
    });
    const cliMixed = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.equal(cliMixed.ui.footer.labelStyle, 'text');
    assert.deepEqual(cliMixed.ui.footer.itemStyles, { quota: 'emoji' });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('collectLsTelemetryAsync paginates >256 generatorMetadata items and reads IPv6 ls_env', async () => {
  resetLsTelemetryMemoryCache();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-page-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '[::1]:54321',
      csrf_token: 'tok'
    }), 'utf8');

    const offsets = [];
    const res = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-long-300',
      env: {},
      requestTrajectoryGeneratorMetadataFn: async (_port, _csrf, _id, offset) => {
        offsets.push(offset);
        if (offset === 0) {
          return {
            generatorMetadata: Array.from({ length: 256 }, () => ({
              chatModel: { chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 1000 } } }
            }))
          };
        }
        return {
          generatorMetadata: [{
            chatModel: {
              chatStartMetadata: {
                contextWindowMetadata: {
                  maxContextTokens: 512000,
                  estimatedTokensUsed: 99000,
                  tokenBreakdown: { groups: [{ name: 'History', type: 'TOKEN_TYPE_HISTORY', numTokens: 88000 }] }
                }
              },
              usage: { inputTokens: 99000, outputTokens: 1200, thinkingOutputTokens: 300, cacheReadTokens: 45000 }
            }
          }]
        };
      }
    });

    assert.deepEqual(offsets, [0, 256]);
    assert.equal(res.runtimeTelemetry.estimatedTokensUsed, 99000);
    assert.equal(res.runtimeTelemetry.tokenBreakdown[0].name, 'History');
    assert.equal(res.runtimeTelemetry.usage.cacheReadTokens, 45000);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('collectLsTelemetryAsync re-reads last step when streaming fills tokens later and preserves context_cache', async () => {
  resetLsTelemetryMemoryCache();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-stream-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:54322',
      csrf_token: 'tok'
    }), 'utf8');

    let phase = 1;
    const seenOffsets = [];
    const mockReq = async (_port, _csrf, _id, offset) => {
      seenOffsets.push(offset);
      if (phase === 1) {
        // 第 1 次輪詢：串流剛開始，只有 maxContextTokens，尚未回填 estimatedTokensUsed 與 usage
        return {
          generatorMetadata: [
            { chatModel: { modelDisplayName: 'Gemini 4 Hydrogen (High)', chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } } } }
          ].slice(offset)
        };
      }
      if (phase === 2) {
        // 第 2 次輪詢：第 0 筆補齊了 estimatedTokensUsed、usage 與 tokenBreakdown
        return {
          generatorMetadata: [
            {
              chatModel: {
                modelDisplayName: 'Gemini 4 Hydrogen (High)',
                chatStartMetadata: {
                  contextWindowMetadata: {
                    maxContextTokens: 512000,
                    estimatedTokensUsed: 120000,
                    tokenBreakdown: { groups: [{ name: 'System Prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 4000 }] }
                  }
                },
                usage: { inputTokens: 5000, cacheReadTokens: 115000, outputTokens: 800 }
              }
            }
          ].slice(offset)
        };
      }
      // 第 3 次輪詢：新增第 1 筆正在串流（尚無 usage/estimatedTokensUsed），不得把第 0 筆的 120000 洗回 0
      return {
        generatorMetadata: [
          {
            chatModel: {
              modelDisplayName: 'Gemini 4 Hydrogen (High)',
              chatStartMetadata: {
                contextWindowMetadata: {
                  maxContextTokens: 512000,
                  estimatedTokensUsed: 120000,
                  tokenBreakdown: { groups: [{ name: 'System Prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 4000 }] }
                }
              },
              usage: { inputTokens: 5000, cacheReadTokens: 115000, outputTokens: 800 }
            }
          },
          {
            chatModel: {
              modelDisplayName: 'Gemini 4 Hydrogen (High)',
              chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } }
            }
          }
        ].slice(offset)
      };
    };

    const r1 = await collectLsTelemetryAsync({ homeDir: tmpHome, pluginDataDir: pluginData, conversationId: 'conv-stream', env: {}, requestTrajectoryGeneratorMetadataFn: mockReq });
    assert.equal(r1.runtimeTelemetry.maxContextTokens, 512000);
    assert.equal(r1.runtimeTelemetry.estimatedTokensUsed, 0);

    phase = 2;
    const r2 = await collectLsTelemetryAsync({ homeDir: tmpHome, pluginDataDir: pluginData, conversationId: 'conv-stream', env: {}, requestTrajectoryGeneratorMetadataFn: mockReq });
    assert.equal(seenOffsets[1], 0, 'Must re-read last index (offset 0) instead of skipping to 1');
    assert.equal(r2.runtimeTelemetry.estimatedTokensUsed, 120000);
    assert.equal(r2.runtimeTelemetry.tokenBreakdown.length, 1);

    phase = 3;
    const r3 = await collectLsTelemetryAsync({ homeDir: tmpHome, pluginDataDir: pluginData, conversationId: 'conv-stream', env: {}, requestTrajectoryGeneratorMetadataFn: mockReq });
    assert.equal(r3.runtimeTelemetry.estimatedTokensUsed, 120000, 'Incomplete streaming step must not overwrite cached estimatedTokensUsed with 0');
    assert.equal(r3.runtimeTelemetry.tokenBreakdown.length, 1);

    // 清空記憶體快取後即使斷線，仍可自 pluginDataDir/context_cache.json 還原
    resetLsTelemetryMemoryCache();
    fs.rmSync(path.join(pluginData, 'ls_env.json'));
    const r4 = await collectLsTelemetryAsync({ homeDir: tmpHome, pluginDataDir: pluginData, conversationId: 'conv-stream', env: {} });
    assert.equal(r4.runtimeTelemetry.estimatedTokensUsed, 120000);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService computes cacheReadTokens + dual context/token percentages + tokenCeiling override', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-pct-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const cliSettingsPath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'zh-tw', footer: { items: ['context-used', 'token-count'] } }
    }), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      collectLsTelemetryFn: async () => ({
        cache: {
          modelLimits: {
            gemini4hydrogenhigh: { limit: 512000, maxTokens: 1048576, displayName: 'Gemini 4 Hydrogen (High)' }
          }
        },
        runtimeTelemetry: {
          modelDisplayName: 'Gemini 4 Hydrogen (High)',
          maxContextTokens: 512000,
          estimatedTokensUsed: 0,
          usage: { inputTokens: 3000, cacheReadTokens: 197000, outputTokens: 500 },
          tokenBreakdown: []
        },
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
      })
    });

    const { snapshot } = await svc.getDashboardSnapshot();
    assert.equal(snapshot.context.totalInput, 200000);
    assert.equal(snapshot.context.contextSize, 1048576);
    assert.equal(snapshot.context.effectiveCeiling, 512000);
    assert.equal(snapshot.context.usedPct, 19.1, 'usedPct must be relative to physical contextSize (1.0M)');
    assert.equal(snapshot.context.tokenPct, 39.1, 'tokenPct must be relative to effectiveCeiling (512k)');
    assert.equal(snapshot.renderedItems.text['context-used'].valueText, '19.1%');
    assert.equal(snapshot.renderedItems.text['token-count'].valueText, '200.0k / 512.0k');

    // 驗證 CLI tokenCeiling 覆寫 (第 1b 層)
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'zh-tw', footer: { items: ['context-used', 'token-count'], tokenCeiling: '400k' } }
    }), 'utf8');
    const overridden = await svc.getDashboardSnapshot();
    assert.equal(overridden.snapshot.context.effectiveCeiling, 400000);
    assert.equal(overridden.snapshot.context.tokenPct, 50);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService skips ghost 404 hook sessions in auto-follow mode and falls back read-only for CLI sessions', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ghost-sess-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    const validId = '11111111-1111-1111-1111-111111111111';
    const ghostId = '22222222-2222-2222-2222-222222222222';
    const cliId = '33333333-3333-3333-3333-333333333333';

    const validBrain = path.join(tmpHome, '.gemini', 'antigravity', 'brain', validId, '.system_generated', 'logs');
    fs.mkdirSync(validBrain, { recursive: true });
    fs.writeFileSync(path.join(validBrain, 'transcript.jsonl'), '{"type":"USER_INPUT"}\n', 'utf8');

    const cliBrain = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', cliId, '.system_generated', 'logs');
    fs.mkdirSync(cliBrain, { recursive: true });
    fs.writeFileSync(path.join(cliBrain, 'transcript.jsonl'), '{"type":"USER_INPUT"}\n', 'utf8');

    const tmpDir = path.join(tmpHome, '.gemini', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, `ctx_${cliId}.json`), JSON.stringify({
      total_input_tokens: 77777,
      context_window_size: 1048576,
      runtime_max_context_tokens: 512000,
      runtime_model_display_name: 'Gemini 4 Hydrogen (High)'
    }), 'utf8');

    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: ghostId,
      sessions: {
        [ghostId]: {
          conversationId: ghostId,
          transcriptPath: path.join(tmpHome, '.gemini', 'antigravity', 'brain', ghostId, 'missing.jsonl'),
          updatedAt: Date.now() + 5000
        }
      }
    }), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      collectLsTelemetryFn: async ({ conversationId }) => {
        if (conversationId === ghostId) {
          return {
            cache: null,
            runtimeTelemetry: null,
            conversationNotFound: true,
            telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
          };
        }
        return {
          cache: null,
          runtimeTelemetry: {
            modelDisplayName: 'Gemini 4 Hydrogen (High)',
            maxContextTokens: 512000,
            estimatedTokensUsed: 88000,
            tokenBreakdown: []
          },
          conversationNotFound: false,
          telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
        };
      }
    });

    const autoRes = await svc.getDashboardSnapshot();
    assert.equal(autoRes.snapshot.session.conversationId, validId, 'Auto-follow must skip ghost 404 session');
    assert.equal(autoRes.snapshot.session.isAutoFollow, true);
    assert.equal(autoRes.snapshot.context.totalInput, 88000);
    assert.equal(autoRes.snapshot.sessions.some(s => s.conversationId === ghostId), false, 'Ghost session should be excluded from dropdown');

    // 真實 collectLsTelemetryAsync 在 CLI 對話遇到 HTTP 404 時唯讀退讓 ctx_<id>.json
    const cliLsRes = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: cliId,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54323', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      requestTrajectoryGeneratorMetadataFn: async () => { throw new Error('HTTP 404'); }
    });
    assert.equal(cliLsRes.conversationNotFound, true);
    assert.equal(cliLsRes.runtimeTelemetry.estimatedTokensUsed, 77777);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService shares resolveContextMetricsPure and guards Layer-2 model mismatch on switch', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-switch-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: 'conv-switch',
      sessions: {
        'conv-switch': {
          conversationId: 'conv-switch',
          modelName: 'Claude Opus 4.6',
          updatedAt: Date.now()
        }
      }
    }), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      collectLsTelemetryFn: async () => ({
        cache: {
          modelLimits: {
            claudeopus46: { limit: 200000, maxTokens: 200000, slug: 'claude-opus-4-6' }
          }
        },
        runtimeTelemetry: {
          // 模擬切換模型時，LS 尚未更新 runtimeTelemetry 模型，仍殘留舊 Gemini 模型的 512k
          modelDisplayName: '',
          model: 'gemini-4-neon',
          maxContextTokens: 512000,
          estimatedTokensUsed: 100000
        },
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
      })
    });

    const res = await svc.getDashboardSnapshot({ conversationId: 'conv-switch' });
    assert.equal(res.snapshot.context.effectiveCeiling, 200000, 'Must skip mismatched Layer-2 runtime ceiling and resolve Layer-4 catalog limit');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('MCP resources/read enforces strict CSP and save-both enforces workspacePath allowlist', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-p5-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  const allowedWs = path.join(tmpHome, 'allowed-ws');
  const unknownWs = path.join(tmpHome, 'unknown-ws');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.mkdirSync(path.join(allowedWs, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(unknownWs, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(allowedWs, '.gemini', 'settings.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(unknownWs, '.gemini', 'settings.json'), '{"keep":"untouched"}', 'utf8');
    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      sessions: {
        s1: { conversationId: 's1', workspacePaths: [allowedWs], updatedAt: Date.now() }
      }
    }), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      collectLsTelemetryFn: async () => ({
        cache: null,
        runtimeTelemetry: null,
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'public_only', warning: '' }
      })
    });
    const handler = new StatuslineMcpHandler({ service: svc });
    const resRead = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: 'ui://statusline/app.html' }
    });
    assert.deepEqual(resRead.result.contents[0]._meta.ui.csp, { connectDomains: [], resourceDomains: [] });

    await svc.saveConfig({
      action: 'save-both',
      workspacePath: unknownWs,
      layout: { lang: 'us', items: ['model-name', 'quota'] }
    });
    assert.equal(
      fs.readFileSync(path.join(unknownWs, '.gemini', 'settings.json'), 'utf8'),
      '{"keep":"untouched"}',
      'Unknown workspacePath outside sessions.json allowlist must not be modified'
    );

    await svc.saveConfig({
      action: 'save-both',
      workspacePath: allowedWs,
      layout: { lang: 'us', items: ['model-name', 'quota'] }
    });
    const updatedAllowed = JSON.parse(fs.readFileSync(path.join(allowedWs, '.gemini', 'settings.json'), 'utf8'));
    assert.deepEqual(updatedAllowed.ui.footer.items, ['model-name', 'quota']);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService resolves and caches both cli-version and app-version in Antigravity 2.0 snapshots', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-svc-versions-'));
  try {
    const pluginData = path.join(tmpHome, 'plugin_data');
    fs.mkdirSync(pluginData, { recursive: true });

    let cliCalls = 0;
    let appCalls = 0;
    let cliVer = 'v1.5.15';
    let appVer = 'v2.34.0';

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      collectLsTelemetryFn: async () => ({
        cache: null,
        runtimeTelemetry: null,
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'public_only', warning: '' }
      }),
      resolveCliVersionFn: async () => {
        cliCalls++;
        return { version: cliVer.replace(/^v/, ''), tag: cliVer, installed: Boolean(cliVer), source: 'mock' };
      },
      resolveAppVersionFn: async () => {
        appCalls++;
        return { version: appVer.replace(/^v/, ''), tag: appVer, installed: Boolean(appVer), source: 'mock' };
      }
    });

    // 1. Both installed -> both rendered in text & emoji modes in Antigravity 2.0 panel
    const res1 = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw' });
    assert.equal(cliCalls, 1);
    assert.equal(appCalls, 1);
    assert.equal(res1.snapshot.renderedItems.text['cli-version'].plainText, 'Agy CLI 版本: v1.5.15');
    assert.equal(res1.snapshot.renderedItems.text['app-version'].plainText, 'Agy 2.0 版本: v2.34.0');
    assert.equal(res1.snapshot.renderedItems.emoji['cli-version'].plainText, '🚀 v1.5.15');
    assert.equal(res1.snapshot.renderedItems.emoji['app-version'].plainText, '💻 v2.34.0');

    // 2. Non-forced refresh reuses 60s version cache
    const res2 = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw' });
    assert.equal(cliCalls, 1, 'Cached cli-version should not re-probe within TTL');
    assert.equal(appCalls, 1, 'Cached app-version should not re-probe within TTL');
    assert.equal(res2.snapshot.renderedItems.text['cli-version'].plainText, 'Agy CLI 版本: v1.5.15');
    assert.equal(res2.snapshot.renderedItems.text['app-version'].plainText, 'Agy 2.0 版本: v2.34.0');

    // 3. forceRefresh bypasses cache & uninstalled version falls back to Unknown/未知
    cliVer = '';
    appVer = 'v2.35.0';
    const res3 = await svc.getDashboardSnapshot({ hostLocale: 'us', forceRefresh: true });
    assert.equal(cliCalls, 2);
    assert.equal(appCalls, 2);
    assert.equal(res3.snapshot.renderedItems.text['cli-version'].plainText, 'Agy CLI Version: Unknown');
    assert.equal(res3.snapshot.renderedItems.text['app-version'].plainText, 'Agy 2.0 Version: v2.35.0');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService renders active-model for Orchestrator sessions and red off for single-model sessions', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-svc-orch-'));
  try {
    const pluginData = path.join(tmpHome, 'plugin_data');
    const cliDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(pluginData, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });

    const convId = 'conv-svc-orch';
    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify({
      orchestrator: {
        planner: 'gemini-4-carbon-high',
        executor: 'gemini-4-hydrogen-high'
      },
      ui: {
        language: 'zh-tw',
        footer: { items: ['model-name', 'active-model'] }
      }
    }), 'utf8');

    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: convId,
      sessions: {
        [convId]: {
          conversationId: convId,
          modelName: 'Orchestrator (Carbon)',
          agentState: 'working',
          updatedAt: Date.now()
        }
      }
    }), 'utf8');

    let runtimeModelName = 'Gemini 4 Hydrogen (High)';
    let runtimeModelSlug = 'gemini-4-hydrogen-high';
    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ version: '1.5.15', tag: 'v1.5.15', installed: true, source: 'mock' }),
      resolveAppVersionFn: async () => ({ version: '2.34.0', tag: 'v2.34.0', installed: true, source: 'mock' }),
      collectLsTelemetryFn: async () => ({
        cache: null,
        runtimeTelemetry: runtimeModelName
          ? { maxContextTokens: 512000, estimatedTokensUsed: 1000, modelDisplayName: runtimeModelName, model: runtimeModelSlug, tokenBreakdown: [] }
          : null,
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
      })
    });

    const resOrch = await svc.getDashboardSnapshot({ conversationId: convId, hostLocale: 'zh-tw' });
    assert.equal(resOrch.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Carbon)');
    assert.equal(resOrch.snapshot.renderedItems.text['active-model'].plainText, '執行者: Gemini 4 Hydrogen (High)');
    assert.equal(resOrch.snapshot.renderedItems.text['active-model'].label, '執行者');
    assert.equal(resOrch.snapshot.renderedItems.emoji['active-model'].plainText, '🪄 執行者 → Gemini 4 Hydrogen (High)');

    // 切換為一般模型時，active-model 一律以紅色顯示關閉
    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: convId,
      sessions: {
        [convId]: {
          conversationId: convId,
          modelName: 'Gemini 4 Neon (High)',
          agentState: 'idle',
          updatedAt: Date.now() + 1000
        }
      }
    }), 'utf8');
    runtimeModelName = 'Gemini 4 Neon (High)';
    runtimeModelSlug = 'gemini-4-neon-high';

    const resSingle = await svc.getDashboardSnapshot({ conversationId: convId, hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resSingle.snapshot.renderedItems.text['model-name'].plainText, '模型: Gemini 4 Neon (High)');
    assert.equal(resSingle.snapshot.renderedItems.text['active-model'].plainText, '協調器: 關閉');
    assert.equal(resSingle.snapshot.renderedItems.emoji['active-model'].plainText, '🪄 關閉');
    assert.equal(resSingle.snapshot.renderedItems.text['active-model'].valueSegments[0].color, '#ff7daf');
    assert.equal(resSingle.snapshot.renderedItems.emoji['active-model'].segments.at(-1).color, '#ff7daf');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService detects 2.0 Orchestrator via antigravity_state.pbtxt and merges CLI sessions.json', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-svc-pbtxt-'));
  try {
    const pluginData = path.join(tmpHome, 'plugin_data');
    const cliDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const cliPluginData = path.join(cliDir, 'plugin_data', 'antigravity-cli-statusline');
    const appStateDir = path.join(tmpHome, '.gemini', 'antigravity');
    fs.mkdirSync(pluginData, { recursive: true });
    fs.mkdirSync(cliPluginData, { recursive: true });
    fs.mkdirSync(appStateDir, { recursive: true });

    const appConvId = 'app-conv-1';
    const cliConvId = 'cli-conv-1';
    const cliWorkspace = path.join(tmpHome, 'proj-cli');
    fs.mkdirSync(cliWorkspace, { recursive: true });

    // CLI settings 設為單一模型（不應汙染 2.0 對話的 Orchestrator 判定）
    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify({
      model: 'Gemini 4 Hydrogen (Low)',
      orchestrator: { planner: 'Gemini 4 Neon (XHigh)' },
      ui: {
        language: 'zh-tw',
        footer: { items: ['model-name', 'active-model'] }
      }
    }), 'utf8');

    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: appConvId,
      sessions: {
        [appConvId]: {
          conversationId: appConvId,
          modelName: 'gemini-4-neon-high',
          agentState: 'working',
          updatedAt: 2000
        }
      }
    }), 'utf8');

    // CLI 自己的 sessions.json 記錄更晚時間戳的 CLI 對話
    fs.writeFileSync(path.join(cliPluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: cliConvId,
      sessions: {
        [cliConvId]: {
          conversationId: cliConvId,
          workspacePaths: [cliWorkspace],
          cwd: cliWorkspace,
          transcriptPath: path.join(cliDir, 'brain', cliConvId, '.system_generated', 'logs', 'transcript_full.jsonl'),
          modelName: 'gemini-4-hydrogen-low',
          agentState: 'idle',
          updatedAt: 5000
        }
      }
    }), 'utf8');

    const pbtxtPath = path.join(appStateDir, 'antigravity_state.pbtxt');
    fs.writeFileSync(pbtxtPath, 'last_selected_agent_model: MODEL_PLACEHOLDER_M537\n', 'utf8');

    const cache = {
      modelLimits: {
        modelplaceholderm537: { slug: 'gemini-pro-orchestrator-neon', model: 'MODEL_PLACEHOLDER_M537', displayName: 'Orchestrator (Neon)' },
        modelplaceholderm532: { slug: 'gemini-4-neon-high', model: 'MODEL_PLACEHOLDER_M532', displayName: 'Gemini 4 Neon (High)' },
        modelplaceholderm525: { slug: 'gemini-4-hydrogen-high', model: 'MODEL_PLACEHOLDER_M525', displayName: 'Gemini 4 Hydrogen (High)' }
      }
    };

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ version: '1.5.15', tag: 'v1.5.15', installed: true, source: 'mock' }),
      resolveAppVersionFn: async () => ({ version: '2.34.0', tag: 'v2.34.0', installed: true, source: 'mock' }),
      collectLsTelemetryFn: async ({ conversationId }) => ({
        cache,
        runtimeTelemetry: conversationId === appConvId
          ? { maxContextTokens: 512000, estimatedTokensUsed: 1200, modelDisplayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M532', tokenBreakdown: [] }
          : null,
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
      })
    });

    // 1. Auto-follow 維持選取 2.0 對話，model-name 顯示外層 Orchestrator (Neon)，active-model 顯示底層規劃模型
    const resAuto = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw' });
    assert.equal(resAuto.snapshot.session.conversationId, appConvId);
    assert.equal(resAuto.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Neon)');
    assert.equal(resAuto.snapshot.renderedItems.text['active-model'].plainText, '規劃者: Gemini 4 Neon (High)');
    assert.equal(resAuto.snapshot.renderedItems.text['active-model'].label, '規劃者');
    assert.equal(resAuto.snapshot.renderedItems.emoji['active-model'].plainText, '🪄 規劃者 → Gemini 4 Neon (High)');

    // 2. 切回單一模型代號後，model-name 恢復顯示實際模型，active-model 顯示紅色關閉
    fs.writeFileSync(pbtxtPath, 'last_selected_agent_model: MODEL_PLACEHOLDER_M525\n', 'utf8');
    const resOff = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resOff.snapshot.renderedItems.text['model-name'].plainText, '模型: Gemini 4 Neon (High)');
    assert.equal(resOff.snapshot.renderedItems.text['active-model'].plainText, '協調器: 關閉');

    // 3. 明確切換檢視 CLI 對話時，可從合併後的 CLI sessions.json 拿到工作區與模型
    const resCli = await svc.getDashboardSnapshot({ conversationId: cliConvId, hostLocale: 'zh-tw' });
    assert.equal(resCli.snapshot.session.product, 'antigravity-cli');
    assert.equal(resCli.snapshot.session.projectPath, cliWorkspace);
    assert.equal(resCli.snapshot.renderedItems.text['model-name'].plainText, '模型: gemini-4-hydrogen-low');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('isOutdatedCliHookSync accurately distinguishes outdated vs synced, newer, and missing hooks', () => {
  assert.equal(isOutdatedCliHookSync({ status: 'version_mismatch', hookVersion: '1.11.4', pluginVersion: '1.13.0' }), true);
  assert.equal(isOutdatedCliHookSync({ status: 'version_mismatch', hookVersion: '99.0.0', pluginVersion: '1.13.0' }), false);
  assert.equal(isOutdatedCliHookSync({ status: 'content_mismatch', hookVersion: '1.13.0', pluginVersion: '1.13.0' }), true);
  assert.equal(isOutdatedCliHookSync({ status: 'legacy_mismatch', hookVersion: '', pluginVersion: '1.13.0' }), true);
  assert.equal(isOutdatedCliHookSync({ status: 'legacy_no_meta', hookVersion: '', pluginVersion: '1.13.0' }), true);
  assert.equal(isOutdatedCliHookSync({ status: 'in_sync', hookVersion: '1.13.0', pluginVersion: '1.13.0' }), false);
  assert.equal(isOutdatedCliHookSync({ status: 'hook_missing', hookVersion: '', pluginVersion: '1.13.0' }), false);
  assert.equal(isOutdatedCliHookSync({ status: 'plugin_not_found', hookVersion: '1.11.4', pluginVersion: '' }), false);
  assert.equal(isOutdatedCliHookSync(null), false);
});

test('save-both automatically updates outdated CLI hooks without mutating statusLine, skips in_sync/newer/missing, and save-panel never touches CLI hooks', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auto-hook-'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  try {
    const cliDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const hooksDir = path.join(cliDir, 'hooks');
    const cliSettingsPath = path.join(cliDir, 'settings.json');
    const hookMetaPath = path.join(hooksDir, '.hook-version.json');
    fs.mkdirSync(hooksDir, { recursive: true });

    // 1. 模擬既有舊版 CLI 掛鉤 v1.11.4，且使用者將 statusLine.enabled 設為 false
    fs.writeFileSync(path.join(hooksDir, 'statusline-quota.mjs'), '// legacy v1.11.4\n', 'utf8');
    fs.writeFileSync(path.join(hooksDir, 'fetch-local-quota.mjs'), '// legacy v1.11.4\n', 'utf8');
    fs.writeFileSync(hookMetaPath, JSON.stringify({
      pluginVersion: '1.11.4',
      syncedAt: '2026-01-01T00:00:00.000Z',
      files: {}
    }), 'utf8');
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      statusLine: {
        enabled: false,
        type: 'command',
        command: '/custom/node /custom/statusline-quota.mjs'
      },
      ui: { language: 'zh-tw', footer: { items: ['model-name'] } }
    }), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: path.join(tmpHome, 'plugin_data'),
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ version: '1.5.15', tag: 'v1.5.15', installed: true, source: 'mock' }),
      resolveAppVersionFn: async () => ({ version: '2.34.0', tag: 'v2.34.0', installed: true, source: 'mock' }),
      collectLsTelemetryFn: async () => ({
        cache: null,
        runtimeTelemetry: null,
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'public_only', warning: '' }
      })
    });

    const snapBefore = await svc.getDashboardSnapshot();
    assert.equal(snapBefore.snapshot.hookSync.status, 'version_mismatch');
    assert.equal(snapBefore.snapshot.hookSync.hookVersion, '1.11.4');
    assert.equal(snapBefore.snapshot.hookSync.needsAutoUpdate, true);

    // 2. save-panel 絕不可動到 CLI 掛鉤或 settings.json
    await svc.saveConfig({
      action: 'save-panel',
      layout: { lang: 'zh-tw', items: ['model-name', 'app-version'] }
    });
    assert.equal(JSON.parse(fs.readFileSync(hookMetaPath, 'utf8')).pluginVersion, '1.11.4');
    assert.deepEqual(JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8')).ui.footer.items, ['model-name']);

    // 3. save-both（不傳 deployHooks）偵測到過舊掛鉤，自動更新掛鉤腳本但保留既有 statusLine
    const syncRes1 = await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'app-version'] }
    });
    assert.equal(syncRes1.cliSyncResult.deployHooks, true);
    assert.equal(syncRes1.cliSyncResult.hooksAutoUpdated, true);
    assert.equal(syncRes1.cliSyncResult.hookSyncBefore.status, 'version_mismatch');
    const updatedMeta1 = JSON.parse(fs.readFileSync(hookMetaPath, 'utf8'));
    assert.equal(updatedMeta1.pluginVersion, pkg.version);
    assert.equal(fs.existsSync(path.join(hooksDir, 'lib', 'collectors', 'versions.mjs')), true);
    const updatedSettings1 = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    assert.deepEqual(updatedSettings1.ui.footer.items, ['model-name', 'app-version']);
    assert.equal(updatedSettings1.statusLine.enabled, false, 'Auto-updating outdated hooks must not override statusLine.enabled');
    assert.equal(updatedSettings1.statusLine.command, '/custom/node /custom/statusline-quota.mjs');

    // 4. 已同步（in_sync）時再執行 save-both，不可重複寫入掛鉤
    const syncedAtAfterUpdate = updatedMeta1.syncedAt;
    const snapSynced = await svc.getDashboardSnapshot();
    assert.equal(snapSynced.snapshot.hookSync.status, 'in_sync');
    assert.equal(snapSynced.snapshot.hookSync.needsAutoUpdate, false);

    const syncRes2 = await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'cli-version', 'app-version'] }
    });
    assert.equal(syncRes2.cliSyncResult.deployHooks, false);
    assert.equal(syncRes2.cliSyncResult.hooksAutoUpdated, false);
    assert.equal(JSON.parse(fs.readFileSync(hookMetaPath, 'utf8')).syncedAt, syncedAtAfterUpdate);

    // 5. 同版本但檔案內容不同步（content_mismatch）應自動修復
    fs.writeFileSync(path.join(hooksDir, 'statusline-quota.mjs'), '// drifted content\n', 'utf8');
    const syncRes3 = await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'app-version'] }
    });
    assert.equal(syncRes3.cliSyncResult.hooksAutoUpdated, true);
    assert.equal(syncRes3.cliSyncResult.hookSyncBefore.status, 'content_mismatch');
    assert.equal(fs.readFileSync(path.join(hooksDir, 'statusline-quota.mjs'), 'utf8').includes('drifted content'), false);

    // 6. 掛鉤版本高於外掛版本（99.0.0）時不可自動降級覆寫
    fs.writeFileSync(hookMetaPath, JSON.stringify({
      pluginVersion: '99.0.0',
      syncedAt: '2099-01-01T00:00:00.000Z',
      files: {}
    }), 'utf8');
    const syncRes4 = await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'app-version'] }
    });
    assert.equal(syncRes4.cliSyncResult.hooksAutoUpdated, false);
    assert.equal(syncRes4.cliSyncResult.deployHooks, false);
    assert.equal(JSON.parse(fs.readFileSync(hookMetaPath, 'utf8')).pluginVersion, '99.0.0');

    // 7. 本機尚未部署過掛鉤（hook_missing）時，save-both 不可擅自建立掛鉤或覆寫第三方 statusLine.command
    fs.rmSync(hooksDir, { recursive: true, force: true });
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      statusLine: { enabled: true, type: 'command', command: '/usr/local/bin/other-statusline' },
      ui: { language: 'zh-tw', footer: { items: ['model-name'] } }
    }), 'utf8');
    const syncRes5 = await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'app-version'] }
    });
    assert.equal(syncRes5.cliSyncResult.hooksAutoUpdated, false);
    assert.equal(syncRes5.cliSyncResult.deployHooks, false);
    assert.equal(fs.existsSync(hooksDir), false);
    assert.equal(JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8')).statusLine.command, '/usr/local/bin/other-statusline');

    // 8. 若既有 CLI settings.json 指向「已不存在的舊版 Node.js + 本機部署之 hooksDir/statusline-quota.mjs」，
    //    且掛鉤需更新、enabled 非 false，save-both 應僅自癒升級該死路徑層，絕不誤覆寫全域 disabled 或專案第三方 statusLine
    const globalSettingsPath = path.join(tmpHome, '.gemini', 'settings.json');
    const mockWorkspaceDir = path.join(tmpHome, 'allowed-workspace');
    const projSettingsPath = path.join(mockWorkspaceDir, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(projSettingsPath), { recursive: true });
    fs.writeFileSync(globalSettingsPath, JSON.stringify({
      statusLine: { enabled: false, type: 'command', command: '/custom/disabled' },
      ui: { language: 'zh-tw', footer: { items: ['model-name'] } }
    }), 'utf8');
    fs.writeFileSync(projSettingsPath, JSON.stringify({
      statusLine: { enabled: true, type: 'command', command: '/usr/local/bin/other-statusline' },
      ui: { language: 'zh-tw', footer: { items: ['model-name'] } }
    }), 'utf8');

    const svcWithWorkspace = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: path.join(tmpHome, 'plugin_data'),
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ version: '1.5.15', tag: 'v1.5.15', installed: true, source: 'mock' }),
      resolveAppVersionFn: async () => ({ version: '2.34.0', tag: 'v2.34.0', installed: true, source: 'mock' }),
      collectLsTelemetryFn: async () => ({
        cache: null,
        runtimeTelemetry: null,
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'public_only', warning: '' }
      })
    });

    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'statusline-quota.mjs'), '// legacy v1.11.4\n', 'utf8');
    fs.writeFileSync(path.join(hooksDir, 'fetch-local-quota.mjs'), '// legacy v1.11.4\n', 'utf8');
    fs.writeFileSync(hookMetaPath, JSON.stringify({ pluginVersion: '1.11.4', syncedAt: '2026-01-01T00:00:00.000Z', files: {} }), 'utf8');
    const deadNodeBin = path.join(tmpHome, 'removed-node-v20', 'bin', 'node');
    const deployedQuotaPath = path.join(hooksDir, 'statusline-quota.mjs');
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      statusLine: {
        enabled: true,
        type: 'command',
        command: `${deadNodeBin} ${deployedQuotaPath}`
      },
      ui: { language: 'zh-tw', footer: { items: ['model-name'] } }
    }), 'utf8');

    const syncRes6 = await svcWithWorkspace.saveConfig({
      action: 'save-both',
      workspacePath: mockWorkspaceDir,
      layout: { lang: 'zh-tw', items: ['model-name', 'app-version'] }
    });
    assert.equal(syncRes6.cliSyncResult.hooksAutoUpdated, true);
    const healedSettings = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'));
    const expectedLauncher = process.platform === 'win32' ? 'run-statusline.cmd' : 'run-statusline.sh';
    assert.equal(healedSettings.statusLine.command.includes(expectedLauncher), true);
    const untouchedGlobal = JSON.parse(fs.readFileSync(globalSettingsPath, 'utf8'));
    assert.equal(untouchedGlobal.statusLine.enabled, false);
    assert.equal(untouchedGlobal.statusLine.command, '/custom/disabled');
    const untouchedProj = JSON.parse(fs.readFileSync(projSettingsPath, 'utf8'));
    assert.equal(untouchedProj.statusLine.command, '/usr/local/bin/other-statusline');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService shares update_cache.json with CLI without clobbering checkedSessions and picks newer quota cache read-only', async () => {
  resetLsTelemetryMemoryCache();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shared-cache-'));
  const pluginData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    const updateCachePath = path.join(pluginData, 'update_cache.json');
    fs.writeFileSync(updateCachePath, JSON.stringify({
      latestVersion: '2.0.0',
      latestTag: 'v2.0.0',
      checkedAt: 1000,
      lastSessionKey: '9001:cli',
      lastSessionStatus: 'ok',
      lastAttemptAt: 1000,
      checkedSessions: {
        '9001:cli': { status: 'ok', attemptAt: 1000 }
      }
    }, null, 2), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.1.0', latestTag: 'v2.1.0' }),
      resolveCliVersionFn: async () => ({ version: '1.5.16', tag: 'v1.5.16', installed: true, source: 'mock' }),
      resolveAppVersionFn: async () => ({ version: '2.34.0', tag: 'v2.34.0', installed: true, source: 'mock' }),
      collectLsTelemetryFn: async () => ({
        cache: null,
        runtimeTelemetry: null,
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'public_only', warning: '' }
      })
    });

    const snap = await svc.getDashboardSnapshot({ checkUpdate: true });
    assert.equal(snap.snapshot.updateInfo.latestTag, 'v2.1.0');
    const savedUpdate = JSON.parse(fs.readFileSync(updateCachePath, 'utf8'));
    assert.equal(savedUpdate.latestVersion, '2.1.0');
    assert.deepEqual(savedUpdate.checkedSessions['9001:cli'], { status: 'ok', attemptAt: 1000 });
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false, 'StatuslineService update check must never create ~/.gemini/tmp');

    // 離線退讓時比對 pluginData/quota_cache.json 與 ~/.gemini/tmp/real_quota_cache.json 擇新回傳（唯讀）
    const tmpDir = path.join(tmpHome, '.gemini', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const pluginQuotaPath = path.join(pluginData, 'quota_cache.json');
    const cliQuotaPath = path.join(tmpDir, 'real_quota_cache.json');
    fs.writeFileSync(pluginQuotaPath, JSON.stringify({
      lsUpdatedAt: 1000,
      shortTerm: { gemini: { remaining_percentage: 50 } }
    }), 'utf8');
    fs.writeFileSync(cliQuotaPath, JSON.stringify({
      lsUpdatedAt: 2000,
      shortTerm: { gemini: { remaining_percentage: 90 } }
    }), 'utf8');

    const pickedCli = await collectLsTelemetryAsync({ homeDir: tmpHome, pluginDataDir: pluginData, env: {} });
    assert.equal(pickedCli.telemetryStatus.source, 'cli_cache');
    assert.equal(pickedCli.cache.shortTerm.gemini.remaining_percentage, 90);

    fs.writeFileSync(pluginQuotaPath, JSON.stringify({
      lsUpdatedAt: 3000,
      shortTerm: { gemini: { remaining_percentage: 75 } }
    }), 'utf8');
    const pickedPlugin = await collectLsTelemetryAsync({ homeDir: tmpHome, pluginDataDir: pluginData, env: {} });
    assert.equal(pickedPlugin.telemetryStatus.source, 'plugin_cache');
    assert.equal(pickedPlugin.cache.shortTerm.gemini.remaining_percentage, 75);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService resolves 2.0 orchestrator_model (Carbon/Argon) from antigravity_state.pbtxt and CLI Orchestrator planner from settings.json', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-svc-orch-planner-'));
  try {
    const pluginData = path.join(tmpHome, 'plugin_data');
    const cliDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const cliPluginData = path.join(cliDir, 'plugin_data', 'antigravity-cli-statusline');
    const appStateDir = path.join(tmpHome, '.gemini', 'antigravity');
    fs.mkdirSync(pluginData, { recursive: true });
    fs.mkdirSync(cliPluginData, { recursive: true });
    fs.mkdirSync(appStateDir, { recursive: true });

    const appConvId = 'app-orch-conv-1';
    const cliConvId = 'cli-orch-conv-1';
    const cliWorkspace = path.join(tmpHome, 'proj-cli-orch');
    fs.mkdirSync(cliWorkspace, { recursive: true });

    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify({
      model: 'Orchestrator (Neon)',
      orchestrator: {
        planner: { model: 'gemini-4-carbon', effort: 'high' },
        executor: { model: 'gemini-4-hydrogen', effort: 'high' }
      },
      ui: {
        language: 'zh-tw',
        footer: { items: ['model-name', 'active-model', 'quota'] }
      }
    }), 'utf8');

    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: appConvId,
      sessions: {
        [appConvId]: {
          conversationId: appConvId,
          modelName: 'gemini-4-carbon-high',
          agentState: 'working',
          updatedAt: 3000
        }
      }
    }), 'utf8');

    fs.writeFileSync(path.join(cliPluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: cliConvId,
      sessions: {
        [cliConvId]: {
          conversationId: cliConvId,
          workspacePaths: [cliWorkspace],
          cwd: cliWorkspace,
          transcriptPath: path.join(cliDir, 'brain', cliConvId, '.system_generated', 'logs', 'transcript.jsonl'),
          modelName: 'Orchestrator (Neon)',
          agentState: 'working',
          updatedAt: 5000
        }
      }
    }), 'utf8');

    const pbtxtPath = path.join(appStateDir, 'antigravity_state.pbtxt');
    fs.writeFileSync(pbtxtPath, [
      'last_selected_agent_model: MODEL_PLACEHOLDER_M537',
      'user_settings {',
      '  orchestrator_model: MODEL_PLACEHOLDER_M670',
      '  orchestrator_executor_model: MODEL_PLACEHOLDER_M525',
      '}'
    ].join('\n'), 'utf8');

    const cache = {
      modelPools: {
        modelplaceholderm537: 'gemini',
        orchestratorneon: 'gemini'
      },
      shortTerm: {
        gemini: { remaining_percentage: 88, refreshes_in: '3h' },
        '3p': { remaining_percentage: 42, refreshes_in: '2h' }
      },
      modelLimits: {
        modelplaceholderm537: { slug: 'gemini-pro-orchestrator-neon', model: 'MODEL_PLACEHOLDER_M537', displayName: 'Orchestrator (Neon)', limit: 512000, maxTokens: 1048576 },
        modelplaceholderm670: { slug: 'gemini-4-carbon-high', model: 'MODEL_PLACEHOLDER_M670', displayName: 'Gemini 4 Carbon (High)', limit: 512000, maxTokens: 1048576 },
        modelplaceholderm418: { slug: 'gemini-4-argon-medium', model: 'MODEL_PLACEHOLDER_M418', displayName: 'Gemini 4 Argon (Medium)', limit: 512000, maxTokens: 1048576 },
        modelplaceholderm525: { slug: 'gemini-4-hydrogen-high', model: 'MODEL_PLACEHOLDER_M525', displayName: 'Gemini 4 Hydrogen (High)', limit: 512000, maxTokens: 1048576 },
        modelplaceholderm601: { slug: 'claude-opus-5-5', model: 'MODEL_PLACEHOLDER_M601', displayName: 'Claude Opus 5.5', limit: 160000, maxTokens: 200000 }
      }
    };

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ version: '1.5.17', tag: 'v1.5.17', installed: true, source: 'mock' }),
      resolveAppVersionFn: async () => ({ version: '2.34.0', tag: 'v2.34.0', installed: true, source: 'mock' }),
      collectLsTelemetryFn: async ({ conversationId }) => ({
        cache,
        runtimeTelemetry: conversationId === appConvId
          ? { maxContextTokens: 512000, estimatedTokensUsed: 1200, modelDisplayName: 'Gemini 4 Carbon (High)', model: 'MODEL_PLACEHOLDER_M670', tokenBreakdown: [] }
          : null,
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
      })
    });

    // 1. 2.0 對話：即使 last_selected_agent_model 指向靜態 Orchestrator (Neon)，仍依 orchestrator_model 顯示 Carbon
    const resAppCarbon = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw' });
    assert.equal(resAppCarbon.snapshot.session.conversationId, appConvId);
    assert.equal(resAppCarbon.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Carbon)');
    assert.equal(resAppCarbon.snapshot.renderedItems.text['active-model'].plainText, '規劃者: Gemini 4 Carbon (High)');

    // 2. 切換 2.0 orchestrator_model 至 Argon
    fs.writeFileSync(pbtxtPath, [
      'last_selected_agent_model: MODEL_PLACEHOLDER_M537',
      'user_settings {',
      '  orchestrator_model: MODEL_PLACEHOLDER_M418',
      '  orchestrator_executor_model: MODEL_PLACEHOLDER_M525',
      '}'
    ].join('\n'), 'utf8');
    const resAppArgon = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resAppArgon.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Argon)');

    // 3. 2.0 orchestrator_model 為 Claude 時，顯示 Orchestrator (Claude Opus 5.5) 並正確路由至 3p 額度池（不遭 M537=gemini 劫持）
    fs.writeFileSync(pbtxtPath, [
      'last_selected_agent_model: MODEL_PLACEHOLDER_M537',
      'user_settings {',
      '  orchestrator_model: MODEL_PLACEHOLDER_M601',
      '  orchestrator_executor_model: MODEL_PLACEHOLDER_M525',
      '}'
    ].join('\n'), 'utf8');
    const resAppClaude = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resAppClaude.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Claude Opus 5.5)');
    assert.equal(resAppClaude.snapshot.renderedItems.text['quota'].plainText, '五小時可用: 42%');

    // 4. 2.0 orchestrator_model 為 MODEL_UNSPECIFIED 時，不得外洩 CLI settings.orchestrator（應維持靜態 Orchestrator (Neon)）
    fs.writeFileSync(pbtxtPath, [
      'last_selected_agent_model: MODEL_PLACEHOLDER_M537',
      'user_settings {',
      '  orchestrator_model: MODEL_UNSPECIFIED',
      '}'
    ].join('\n'), 'utf8');
    const resAppIsolated = await svc.getDashboardSnapshot({ hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resAppIsolated.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Neon)');

    // 5. 切換檢視 CLI Orchestrator 對話（即使 2.0 orchestrator_model 為 MODEL_UNSPECIFIED）：仍依 CLI settings.orchestrator.planner 顯示 Carbon
    const resCliOrch = await svc.getDashboardSnapshot({ conversationId: cliConvId, hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resCliOrch.snapshot.session.product, 'antigravity-cli');
    assert.equal(resCliOrch.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Carbon)');

    // 6. CLI 僅設定頂層 settings.model = "Orchestrator (Carbon)" 且子代理搶走 cliLatestId 時，仍為 working 中的父對話顯示 Carbon
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({
      model: 'Orchestrator (Carbon)',
      ui: {
        language: 'zh-tw',
        footer: { items: ['model-name', 'quota'] }
      }
    }), 'utf8');
    const cliSessFile = JSON.parse(fs.readFileSync(path.join(cliPluginData, 'sessions.json'), 'utf8'));
    cliSessFile.latestConversationId = 'subagent-conv-99';
    cliSessFile.sessions[cliConvId] = {
      ...cliSessFile.sessions[cliConvId],
      modelName: '',
      agentState: 'working',
      updatedAt: 9000
    };
    cliSessFile.sessions['subagent-conv-99'] = {
      conversationId: 'subagent-conv-99',
      transcriptPath: path.join(cliDir, 'brain', 'subagent-conv-99', '.system_generated', 'logs', 'transcript.jsonl'),
      artifactDirectoryPath: path.join(cliDir, 'brain', 'subagent-conv-99'),
      modelName: 'gemini-3-flash',
      agentState: 'idle',
      updatedAt: 9500
    };
    fs.writeFileSync(path.join(cliPluginData, 'sessions.json'), JSON.stringify(cliSessFile), 'utf8');
    const resCliParentWorking = await svc.getDashboardSnapshot({ conversationId: cliConvId, hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resCliParentWorking.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Carbon)');

    // 7. 模擬真實 2.0 antigravity_state.pbtxt（僅含 last_selected_agent_model: M537，無 orchestrator_model 欄位）且 transcript 含 Carbon planner
    const realAppTrPath = path.join(tmpHome, '.gemini', 'antigravity', 'brain', appConvId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(realAppTrPath), { recursive: true });
    const appSessFile = JSON.parse(fs.readFileSync(path.join(pluginData, 'sessions.json'), 'utf8'));
    appSessFile.sessions[appConvId].transcriptPath = realAppTrPath;
    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify(appSessFile), 'utf8');
    fs.writeFileSync(pbtxtPath, 'last_selected_agent_model: MODEL_PLACEHOLDER_M537\n', 'utf8');
    const pastPbTime = new Date(Date.now() - 10000);
    fs.utimesSync(pbtxtPath, pastPbTime, pastPbTime);
    fs.writeFileSync(realAppTrPath, [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-carbon-high',
        tool_calls: [{ name: 'exit_plan_mode', args: {} }]
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        model: 'gemini-flash-worker-agy'
      })
    ].join('\n'), 'utf8');
    const resAppTranscriptFallback = await svc.getDashboardSnapshot({ conversationId: appConvId, hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resAppTranscriptFallback.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Carbon)');

    // 8. 若 antigravity_state.pbtxt 之後更新（使用者在 UI 切回 Neon），舊 transcript 不覆蓋 Neon
    const futurePbTime = new Date(Date.now() + 10000);
    fs.utimesSync(pbtxtPath, futurePbTime, futurePbTime);
    const resAppAfterUiReset = await svc.getDashboardSnapshot({ conversationId: appConvId, hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resAppAfterUiReset.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Neon)');

    // 9. config.json（userSettings.orchestratorModel）亦能提供 Antigravity 2.0 Carbon planner
    const cfgDir = path.join(tmpHome, '.gemini', 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({
      userSettings: { orchestratorModel: 'MODEL_PLACEHOLDER_M670' }
    }), 'utf8');
    const resAppConfigJson = await svc.getDashboardSnapshot({ conversationId: appConvId, hostLocale: 'zh-tw', forceRefresh: true });
    assert.equal(resAppConfigJson.snapshot.renderedItems.text['model-name'].plainText, '模型: Orchestrator (Carbon)');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('extractConversationTitle prefers annotations.title and falls back to sanitized state.summary', () => {
  assert.equal(
    extractConversationTitle({
      annotations: { title: '  Explicit Title  ' },
      state: { summary: 'Fallback Summary' }
    }),
    'Explicit Title'
  );
  assert.equal(
    extractConversationTitle({
      annotations: { title: '   \n  ' },
      state: { summary: '\x1b[32mFallback\nSummary\tLine' }
    }),
    'Fallback'
  );
  assert.equal(extractConversationTitle({}), '');
  assert.equal(extractConversationTitle(null), '');
});

test('collectLsTelemetryAsync fetches conversationTitle when enabled, caches in pluginDataDir only, and gates correctly', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-title-test-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  resetLsTelemetryMemoryCache();
  try {
    const convId = 'conv-title-ls-001';
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:44444',
      csrf_token: 'csrf-title-token'
    }), 'utf8');

    let getConvCalls = 0;

    // 1. Disabled -> must not call requestConversationFn
    const resDisabled = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: false,
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
      requestConversationFn: async () => {
        getConvCalls += 1;
        return { annotations: { title: 'Should Not Fetch' } };
      }
    });
    assert.equal(getConvCalls, 0);
    assert.equal(resDisabled.conversationTitle, '');

    // 2. Enabled -> calls GetConversation, picks state.summary fallback, writes context_cache.json in pluginDataDir only
    const resTitle = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity',
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
      requestConversationFn: async (_port, csrf, id) => {
        getConvCalls += 1;
        assert.equal(csrf, 'csrf-title-token');
        assert.equal(id, convId);
        return {
          annotations: { title: '' },
          state: { summary: 'Fallback Summary Title' }
        };
      }
    });
    assert.equal(getConvCalls, 1);
    assert.equal(resTitle.conversationTitle, 'Fallback Summary Title');
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false, 'Must never create ~/.gemini/tmp');
    const cachedRaw = JSON.parse(fs.readFileSync(path.join(pluginData, 'context_cache.json'), 'utf8'));
    assert.equal(cachedRaw.contexts[convId].conversationTitle, 'Fallback Summary Title');

    // 3. GetConversation 404 preserves cached title and must NOT flip conversationNotFound
    const res404 = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity',
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
      requestConversationFn: async () => { throw new Error('HTTP 404'); }
    });
    assert.equal(res404.conversationNotFound, false);
    assert.equal(res404.conversationTitle, 'Fallback Summary Title');

    // 3b. GetConversation HTTP 200 with empty title/summary clears stale cached title
    const resCleared = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity',
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
      requestConversationFn: async () => ({ annotations: { title: '' }, state: { summary: '' } })
    });
    assert.equal(resCleared.conversationTitle, '');
    const cacheAfterClear = JSON.parse(fs.readFileSync(path.join(pluginData, 'context_cache.json'), 'utf8'));
    assert.equal(cacheAfterClear.contexts?.[convId]?.conversationTitle || '', '');

    // 3c. titleOnly: true only calls requestConversationFn, skips trajectory/quota RPC, and never writes quota_cache.json
    let titleOnlyCalls = 0;
    const resTitleOnly = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: true,
      titleOnly: true,
      sessionProduct: 'antigravity',
      requestTrajectoryGeneratorMetadataFn: async () => {
        throw new Error('requestTrajectoryGeneratorMetadataFn must not run in titleOnly mode');
      },
      requestConversationFn: async () => {
        titleOnlyCalls += 1;
        return { annotations: { title: 'Title Only Fast Path' } };
      }
    });
    assert.equal(titleOnlyCalls, 1);
    assert.equal(resTitleOnly.conversationTitle, 'Title Only Fast Path');
    assert.equal(fs.existsSync(path.join(pluginData, 'quota_cache.json')), false, 'titleOnly mode must not touch quota_cache.json');

    // 4. sessionProduct === 'antigravity' gates out cli_ls_env for GetConversation
    fs.rmSync(path.join(pluginData, 'ls_env.json'), { force: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'tmp', 'antigravity_ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:44445',
      csrf_token: 'cli-csrf-token'
    }), 'utf8');
    let cliCandConvCalls = 0;
    await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity',
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
      requestConversationFn: async () => {
        cliCandConvCalls += 1;
        return { annotations: { title: 'Should Not Call CLI LS' } };
      }
    });
    assert.equal(cliCandConvCalls, 0);

    // 5. Title-only context_cache entry must NOT block readCliCtxTelemetryFallbackAsync
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'tmp', `ctx_${convId}.json`), JSON.stringify({
      total_input_tokens: 12345,
      runtime_max_context_tokens: 256000,
      runtime_model_display_name: 'Gemini 4 Flash'
    }), 'utf8');
    const resCliFallback = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'cli',
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
      requestConversationFn: async () => { throw new Error('HTTP 404'); }
    });
    assert.equal(resCliFallback.conversationTitle, 'Title Only Fast Path');
    assert.equal(resCliFallback.runtimeTelemetry?.estimatedTokensUsed, 12345);
    assert.equal(resCliFallback.runtimeTelemetry?.maxContextTokens, 256000);
  } finally {
    resetLsTelemetryMemoryCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('requestConversation sends x-antigravity-csrf-token header and POSTs GetConversation', async () => {
  let receivedMethod = null;
  let receivedUrl = null;
  let receivedHeaders = null;
  let receivedBody = '';

  const server = http.createServer((req, res) => {
    receivedMethod = req.method;
    receivedUrl = req.url;
    receivedHeaders = req.headers;
    req.on('data', (chunk) => { receivedBody += chunk.toString('utf8'); });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ annotations: { title: 'Loopback Title' } }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const res = await requestConversation(addr.port, 'csrf-abc-123', 'conv-loop-1', '127.0.0.1', false);
    assert.equal(receivedMethod, 'POST');
    assert.equal(receivedUrl, '/product.v1.ConversationService/GetConversation');
    assert.equal(receivedHeaders['x-antigravity-csrf-token'], 'csrf-abc-123');
    assert.equal(receivedHeaders['x-codeium-csrf-token'], 'csrf-abc-123');
    assert.deepEqual(JSON.parse(receivedBody), { conversationId: 'conv-loop-1' });
    assert.equal(res.annotations.title, 'Loopback Title');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('StatuslineService gates conversation-title, renders Session/📝 cleanly, and StatuslineMcpHandler reads root_conversation_id', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-svc-title-test-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const cliSettingsPath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: {
        language: 'us',
        footer: {
          labelStyle: 'text',
          items: ['model-name', 'conversation-title'],
          itemStyles: {}
        }
      }
    }), 'utf8');

    const observedFlags = [];
    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.1.4', latestTag: 'v2.1.4' }),
      collectLsTelemetryFn: async (opts) => {
        observedFlags.push(Boolean(opts.includeConversationTitle));
        return {
          cache: {
            shortTerm: { gemini: { remaining_percentage: 85, reset_time: new Date(Date.now() + 3600 * 1000).toISOString() } },
            weekly: { gemini: { remaining_percentage: 90, reset_time: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString() } },
            email: 'dev@example.com',
            planTier: 'Pro'
          },
          runtimeTelemetry: { modelDisplayName: 'Gemini 4 Carbon' },
          conversationTitle: 'fix: auth bug',
          lsReachable: true,
          conversationNotFound: false,
          telemetryStatus: { lsConnected: true, lsEnvSource: 'plugin_data', source: 'live', warning: '' }
        };
      }
    });

    const snap = await svc.getDashboardSnapshot({ conversationId: 'conv-svc-1', hostLocale: 'en', forceRefresh: true });
    assert.equal(observedFlags[0], true);
    assert.equal(snap.snapshot.session.conversationTitle, 'fix: auth bug');
    assert.equal(snap.snapshot.renderedItems.text['conversation-title'].plainText, 'Session: fix: auth bug');
    assert.equal(snap.snapshot.renderedItems.text['conversation-title'].label, 'Session');
    assert.equal(snap.snapshot.renderedItems.emoji['conversation-title'].plainText, '📝 fix: auth bug');

    // Empty title renders gray None cleanly (mirroring active-model pending style)
    const svcEmpty = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.1.4', latestTag: 'v2.1.4' }),
      collectLsTelemetryFn: async () => ({
        cache: { shortTerm: {}, weekly: {}, email: 'dev@example.com', planTier: 'Pro' },
        runtimeTelemetry: { modelDisplayName: 'Gemini 4 Carbon' },
        conversationTitle: '',
        lsReachable: true,
        conversationNotFound: false,
        telemetryStatus: { lsConnected: true, lsEnvSource: 'plugin_data', source: 'live', warning: '' }
      })
    });
    const snapEmpty = await svcEmpty.getDashboardSnapshot({ conversationId: 'conv-svc-empty', hostLocale: 'en', forceRefresh: true });
    assert.equal(snapEmpty.snapshot.session.conversationTitle, '');
    assert.equal(snapEmpty.snapshot.renderedItems.text['conversation-title'].plainText, 'Session: None');
    assert.equal(snapEmpty.snapshot.renderedItems.text['conversation-title'].label, 'Session');
    assert.equal(snapEmpty.snapshot.renderedItems.text['conversation-title'].valueText, 'None');
    assert.equal(snapEmpty.snapshot.renderedItems.text['conversation-title'].valueSegments[0]?.color, '#6e7b8f');
    assert.equal(snapEmpty.snapshot.renderedItems.emoji['conversation-title'].plainText, '📝 None');

    // A pure right-hand CLI layout must request the title on the first probe, not a second RPC.
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'us', footer: { rightItems: ['conversation-title'] } }
    }), 'utf8');
    observedFlags.length = 0;
    const rightOnly = await svc.getDashboardSnapshot({ conversationId: 'conv-right', hostLocale: 'us', forceRefresh: true });
    assert.deepEqual(observedFlags, [true]);
    assert.deepEqual(rightOnly.snapshot.layout.items, []);
    assert.deepEqual(rightOnly.snapshot.layout.rightItems, ['conversation-title']);
    assert.equal(rightOnly.snapshot.renderedItems.text['conversation-title'].valueText, 'fix: auth bug');

    // Disabled metric in footer -> includeConversationTitle: false
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'us', footer: { labelStyle: 'text', items: ['model-name'] } }
    }), 'utf8');
    const gatedFlags = [];
    const svcGated = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.1.4', latestTag: 'v2.1.4' }),
      collectLsTelemetryFn: async (opts) => {
        gatedFlags.push(Boolean(opts.includeConversationTitle));
        return {
          cache: { shortTerm: {}, weekly: {} },
          runtimeTelemetry: {},
          conversationTitle: '',
          lsReachable: true,
          telemetryStatus: { lsConnected: true, lsEnvSource: 'plugin_data', source: 'live', warning: '' }
        };
      }
    });
    await svcGated.getDashboardSnapshot({ conversationId: 'conv-svc-gated', hostLocale: 'en', forceRefresh: true });
    assert.equal(gatedFlags[0], false);

    // Workspace-level settings enabling conversation-title triggers lightweight titleOnly follow-up probe,
    // and hook conversationTitle fallback is sanitized in snapshot.session.conversationTitle
    const wsDir = path.join(tmpHome, 'workspace-proj');
    fs.mkdirSync(path.join(wsDir, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.gemini', 'settings.json'), JSON.stringify({
      ui: { language: 'us', footer: { labelStyle: 'text', items: ['model-name', 'conversation-title'] } }
    }), 'utf8');
    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      sessions: {
        'conv-ws-title': {
          conversationId: 'conv-ws-title',
          product: 'antigravity',
          workspacePaths: [wsDir],
          conversationTitle: '\x1b[31mHook\tRaw\nSecondLine',
          agentState: 'idle',
          updatedAt: Date.now()
        }
      }
    }), 'utf8');

    const wsCalls = [];
    const svcWs = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.1.4', latestTag: 'v2.1.4' }),
      collectLsTelemetryFn: async (opts) => {
        wsCalls.push({ includeConversationTitle: Boolean(opts.includeConversationTitle), titleOnly: Boolean(opts.titleOnly) });
        if (opts.titleOnly) {
          return { conversationTitle: 'Workspace Fallback Title' };
        }
        return {
          cache: { shortTerm: {}, weekly: {} },
          runtimeTelemetry: {},
          conversationTitle: '',
          lsReachable: true,
          telemetryStatus: { lsConnected: true, lsEnvSource: 'plugin_data', source: 'live', warning: '' }
        };
      }
    });
    const snapWs = await svcWs.getDashboardSnapshot({ conversationId: 'conv-ws-title', hostLocale: 'en', forceRefresh: true });
    assert.deepEqual(wsCalls, [
      { includeConversationTitle: false, titleOnly: false },
      { includeConversationTitle: true, titleOnly: true }
    ]);
    assert.equal(snapWs.snapshot.session.conversationTitle, 'Workspace Fallback Title');
    assert.equal(snapWs.snapshot.renderedItems.text['conversation-title'].plainText, 'Session: Workspace Fallback Title');

    const svcHookFallback = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.1.4', latestTag: 'v2.1.4' }),
      collectLsTelemetryFn: async () => ({
        cache: { shortTerm: {}, weekly: {} },
        runtimeTelemetry: {},
        conversationTitle: '',
        lsReachable: true,
        telemetryStatus: { lsConnected: true, lsEnvSource: 'plugin_data', source: 'live', warning: '' }
      })
    });
    const snapHook = await svcHookFallback.getDashboardSnapshot({ conversationId: 'conv-ws-title', hostLocale: 'en', forceRefresh: true });
    assert.equal(snapHook.snapshot.session.conversationTitle, 'Hook Raw');

    // MCP _meta['antigravity.google/root_conversation_id'] fallback
    let seenMetaConvId = null;
    const handler = new StatuslineMcpHandler({
      service: {
        getDashboardSnapshot: async (opts) => {
          seenMetaConvId = opts.metaConversationId;
          return { snapshot: { activeWorkspace: null, config: { language: 'us' }, session: {} }, uiSessionToken: 'tok' };
        },
        getCachedSnapshot: async () => null
      },
      uiHtml: '<html></html>'
    });
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name: 'statusline_dashboard',
        arguments: {},
        _meta: { 'antigravity.google/root_conversation_id': 'root-conv-xyz' }
      }
    });
    assert.equal(seenMetaConvId, 'root-conv-xyz');

    // Verify parseMetricRenderPayload + src/app/main.js empty rowGrid guard
    const parsedEmojiColon = parseMetricRenderPayload('\x1b[37m📝 \x1b[1mfix: auth bug\x1b[0m');
    assert.equal(parsedEmojiColon.plainText, '📝 fix: auth bug');
    const mainJsSrc = fs.readFileSync(path.join(ROOT, 'src', 'app', 'main.js'), 'utf8');
    assert.match(mainJsSrc, /if\s*\(\s*rowGrid\.childNodes\.length\s*>\s*0\s*\)\s*\{\s*container\.appendChild\(rowGrid\);\s*\}/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService computes cacheHitRate via 3-tier fallback, timestamp arbitration, normalized usage fields, and plainText summary', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-hit-svc-'));
  try {
    const convId = '11223344-5566-7788-99aa-bbccddeeff00';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const trOlderTs = Date.parse('2026-12-01T10:00:00Z');
    const trNewerTs = Date.parse('2026-12-01T10:10:00Z');
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'MODEL_PLACEHOLDER_M401',
      input_tokens: 100,
      output_tokens: 30,
      cache_read_tokens: 850,
      cache_creation_tokens: 50,
      created_at: new Date(trOlderTs).toISOString()
    }) + '\n', 'utf8');

    let telemetryMode = 'ls-with-usage';
    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      fetchReleaseFn: async () => ({ tag: '' }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      execFn: async () => ({ stdout: '', ok: false, notFound: true }),
      collectLsTelemetryFn: async () => {
        if (telemetryMode === 'ls-with-usage') {
          return {
            cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
            telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' },
            runtimeTelemetry: {
              conversationId: convId,
              modelDisplayName: 'Gemini 3.8 Flash (High)',
              usage: {
                inputTokens: 40,
                outputTokens: 20,
                cacheReadTokens: 900,
                cacheCreationTokens: 60
              },
              hasCacheBreakdown: true,
              estimatedTokensUsed: 42000,
              maxContextTokens: 256000,
              tokenBreakdown: [{ name: 'Messages', type: 'CHAT', numTokens: 42000 }]
            }
          };
        }
        if (telemetryMode === 'cli-ctx-without-breakdown') {
          return {
            cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
            telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'cli_cache', warning: 'LS offline' },
            runtimeTelemetry: {
              conversationId: convId,
              modelDisplayName: 'Gemini 3.8 Flash (High)',
              usage: { inputTokens: 18500, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
              hasCacheBreakdown: false,
              estimatedTokensUsed: 18500,
              maxContextTokens: 256000,
              tokenBreakdown: []
            }
          };
        }
        if (telemetryMode === 'stale-disk-cache') {
          return {
            cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
            telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'plugin_cache', warning: 'LS offline' },
            runtimeTelemetry: {
              conversationId: convId,
              modelDisplayName: 'Gemini 3.8 Flash (High)',
              usage: { inputTokens: 500, outputTokens: 10, cacheReadTokens: 500, cacheCreationTokens: 0 },
              hasCacheBreakdown: true,
              usageUpdatedAt: trOlderTs,
              updatedAt: trNewerTs + 60000, // titleOnly bump must not fool timestamp arbitration
              estimatedTokensUsed: 20000,
              maxContextTokens: 256000,
              tokenBreakdown: []
            }
          };
        }
        return {
          cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
          telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'cli_cache', warning: 'LS offline' },
          runtimeTelemetry: {
            conversationId: convId,
            modelDisplayName: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 600, cacheCreationTokens: 200 },
            hasCacheBreakdown: true,
            usageUpdatedAt: trNewerTs + 1000,
            estimatedTokensUsed: 25000,
            maxContextTokens: 256000,
            tokenBreakdown: []
          }
        };
      }
    });

    // Tier 1: LS live telemetry usage (900 / (40 + 900 + 60) = 90.0%) + all 6 usage fields normalized
    const resLs = await svc.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resLs.snapshot.context.cacheHitRate, 90);
    assert.equal(resLs.snapshot.context.cacheReadTokens, 900);
    assert.equal(resLs.snapshot.context.uncachedInputTokens, 40);
    assert.equal(resLs.snapshot.context.cacheCreationTokens, 60);
    assert.deepEqual(resLs.snapshot.context.usage, {
      inputTokens: 40,
      outputTokens: 20,
      thinkingOutputTokens: 0,
      responseOutputTokens: 0,
      cacheReadTokens: 900,
      cacheCreationTokens: 60
    });
    assert.ok(resLs.snapshot.renderedItems.text['cache-hit']?.plainText.startsWith('單輪快取命中: 90.0%'));
    assert.ok(resLs.snapshot.renderedItems.text['cache-hit-bar']?.plainText.includes('█'));
    assert.ok(resLs.snapshot.renderedItems.text['cache-hit+bar']?.plainText.startsWith('單輪快取命中: 90.0%'));
    assert.ok(resLs.plainText.includes(' | Cache Hit: 90.0%'), `Expected Cache Hit in plainText, got:\n${resLs.plainText}`);

    // Tier 2: cli-ctx legacy (hasCacheBreakdown: false) falls back to transcript.jsonl lastUsage (850 / 1000 = 85.0%)
    telemetryMode = 'cli-ctx-without-breakdown';
    const resTranscriptFallback = await svc.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resTranscriptFallback.snapshot.context.cacheHitRate, 85);
    assert.equal(resTranscriptFallback.snapshot.context.cacheReadTokens, 850);
    assert.ok(resTranscriptFallback.plainText.includes(' | Cache Hit: 85.0%'));

    // Tier 2b: Offline timestamp arbitration — newer transcript (trNewerTs) beats stale disk cache (usageUpdatedAt = trOlderTs) even if updatedAt was bumped
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'MODEL_PLACEHOLDER_M401',
      input_tokens: 100,
      output_tokens: 30,
      cache_read_tokens: 850,
      cache_creation_tokens: 50,
      created_at: new Date(trNewerTs).toISOString()
    }) + '\n', 'utf8');
    telemetryMode = 'stale-disk-cache';
    const resNewerTranscript = await svc.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resNewerTranscript.snapshot.context.cacheHitRate, 85, 'Newer transcript must supersede stale disk cache usageUpdatedAt');

    // Tier 2c: Causal precedence — when transcript contains cache's usage as an earlier step, transcript wins even if disk usageUpdatedAt is later (polling inversion) and cache has thinkingOutputTokens
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M401',
        input_tokens: 500,
        output_tokens: 10,
        cache_read_tokens: 500,
        cache_creation_tokens: 0,
        created_at: new Date(trOlderTs).toISOString()
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M401',
        input_tokens: 100,
        output_tokens: 30,
        cache_read_tokens: 850,
        cache_creation_tokens: 50,
        created_at: new Date(trNewerTs).toISOString()
      })
    ].join('\n') + '\n', 'utf8');
    const svcInversion = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      fetchReleaseFn: async () => ({ tag: '' }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      execFn: async () => ({ stdout: '', ok: false, notFound: true }),
      collectLsTelemetryFn: async () => ({
        cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'plugin_cache', warning: 'LS offline' },
        runtimeTelemetry: {
          conversationId: convId,
          modelDisplayName: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens: 500, outputTokens: 10, thinkingOutputTokens: 4, responseOutputTokens: 6, cacheReadTokens: 500, cacheCreationTokens: 0 },
          hasCacheBreakdown: true,
          usageUpdatedAt: trNewerTs + 30_000,
          estimatedTokensUsed: 20000,
          maxContextTokens: 256000,
          tokenBreakdown: []
        }
      })
    });
    const resCausalInversion = await svcInversion.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resCausalInversion.snapshot.context.cacheHitRate, 85, 'Causal history in transcript must beat inverted polling usageUpdatedAt');

    // Tier 2d: Same-turn preservation keeps cache thinkingOutputTokens/responseOutputTokens; usageEventAt arbitrates on same-clock basis
    const svcSameTurnAndEvent = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      fetchReleaseFn: async () => ({ tag: '' }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      execFn: async () => ({ stdout: '', ok: false, notFound: true }),
      collectLsTelemetryFn: async () => ({
        cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'plugin_cache', warning: 'LS offline' },
        runtimeTelemetry: {
          conversationId: convId,
          modelDisplayName: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens: 100, outputTokens: 30, thinkingOutputTokens: 12, responseOutputTokens: 18, cacheReadTokens: 850, cacheCreationTokens: 50 },
          hasCacheBreakdown: true,
          usageUpdatedAt: trOlderTs,
          estimatedTokensUsed: 20000,
          maxContextTokens: 256000,
          tokenBreakdown: []
        }
      })
    });
    const resSameTurn = await svcSameTurnAndEvent.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resSameTurn.snapshot.context.usage?.thinkingOutputTokens, 12, 'Same-turn match must preserve cache thinkingOutputTokens');

    const svcEventAt = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      fetchReleaseFn: async () => ({ tag: '' }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      execFn: async () => ({ stdout: '', ok: false, notFound: true }),
      collectLsTelemetryFn: async () => ({
        cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'plugin_cache', warning: 'LS offline' },
        runtimeTelemetry: {
          conversationId: convId,
          modelDisplayName: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 600, cacheCreationTokens: 200 },
          hasCacheBreakdown: true,
          usageEventAt: trNewerTs - 5000,
          usageUpdatedAt: trNewerTs + 30_000,
          estimatedTokensUsed: 25000,
          maxContextTokens: 256000,
          tokenBreakdown: []
        }
      })
    });
    const resEventAt = await svcEventAt.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resEventAt.snapshot.context.cacheHitRate, 85, 'Newer transcript event time must beat older cache usageEventAt even if cache usageUpdatedAt is later');

    // Tier 3: Newer cli-ctx breakdown (usageUpdatedAt > trNewerTs) beats older transcript (600 / (200 + 600 + 200) = 60.0%)
    telemetryMode = 'cli-ctx-with-breakdown';
    const resCliBreakdown = await svc.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resCliBreakdown.snapshot.context.cacheHitRate, 60);
    assert.ok(resCliBreakdown.plainText.includes(' | Cache Hit: 60.0%'));

    // Legacy CLI ctx without breakdown AND no transcript usage -> cacheHitRate === null, UI displays '--', plainText omits Cache Hit
    fs.rmSync(logsDir, { recursive: true, force: true });
    telemetryMode = 'cli-ctx-without-breakdown';
    const resLegacyNull = await svc.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(resLegacyNull.snapshot.context.cacheHitRate, null);
    assert.ok(resLegacyNull.snapshot.renderedItems.text['cache-hit']?.plainText.endsWith('--'));
    assert.ok(!resLegacyNull.plainText.includes('Cache Hit:'), `Expected no Cache Hit when null, got:\n${resLegacyNull.plainText}`);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('collectLsTelemetryAsync ignores orphan current_usage_updated_at when current_usage lacks input breakdown', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-orphan-ts-'));
  try {
    const pluginData = path.join(tmpHome, 'plugin_data');
    const tmpDir = path.join(tmpHome, '.gemini', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(pluginData, { recursive: true });
    const convId = 'conv-orphan-ts';
    fs.writeFileSync(path.join(tmpDir, `ctx_${convId}.json`), JSON.stringify({
      context_window_size: 256000,
      current_usage: { input_tokens: 0, output_tokens: 50 },
      current_usage_updated_at: 9999999999999,
      runtime_usage: { inputTokens: 15, cacheReadTokens: 85, cacheCreationTokens: 0 },
      runtime_usage_updated_at: 1700000001000
    }), 'utf8');

    const res = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {}
    });
    assert.equal(res.runtimeTelemetry?.usage?.cacheReadTokens, 85);
    assert.equal(res.runtimeTelemetry?.usageUpdatedAt, 1700000001000);
  } finally {
    resetLsTelemetryMemoryCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService arbitrates transcript over stale runtimeTelemetrySource cli_ctx even when quota telemetryStatus is live', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-quota-stale-ctx-'));
  try {
    const convId = '22334455-6677-8899-aabb-ccddeeff0011';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const trOlderTs = Date.parse('2026-12-01T10:00:00Z');
    const trNewerTs = Date.parse('2026-12-01T10:15:00Z');
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'MODEL_PLACEHOLDER_M401',
      input_tokens: 150,
      output_tokens: 25,
      cache_read_tokens: 850,
      cache_creation_tokens: 0,
      created_at: new Date(trNewerTs).toISOString()
    }) + '\n', 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      fetchReleaseFn: async () => ({ tag: '' }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      execFn: async () => ({ stdout: '', ok: false, notFound: true }),
      collectLsTelemetryFn: async () => ({
        cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
        telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' },
        runtimeTelemetrySource: 'cli_ctx',
        runtimeTelemetry: {
          conversationId: convId,
          modelDisplayName: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens: 500, outputTokens: 10, cacheReadTokens: 500, cacheCreationTokens: 0 },
          hasCacheBreakdown: true,
          usageUpdatedAt: trOlderTs,
          estimatedTokensUsed: 20000,
          maxContextTokens: 256000,
          tokenBreakdown: []
        }
      })
    });

    const res = await svc.getDashboardSnapshot({ conversationId: convId, forceRefresh: true });
    assert.equal(res.snapshot.context.cacheHitRate, 85, 'Newer transcript must win when quota RPC is live but runtimeTelemetrySource is cli_ctx');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('collectLsTelemetryAsync enriches empty-usage plugin_cache from cli_ctx and reports runtimeTelemetrySource accurately', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-source-enrich-'));
  try {
    const pluginData = path.join(tmpHome, 'plugin_data');
    const tmpDir = path.join(tmpHome, '.gemini', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(pluginData, { recursive: true });
    const convId = 'conv-source-enrich';
    const ctxCachePath = path.join(pluginData, 'context_cache.json');
    fs.writeFileSync(ctxCachePath, JSON.stringify({
      contexts: {
        [convId]: {
          maxContextTokens: 256000,
          estimatedTokensUsed: 12000,
          updatedAt: 1700000000000
        }
      }
    }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, `ctx_${convId}.json`), JSON.stringify({
      context_window_size: 256000,
      current_usage: { input_tokens: 100, cache_read_tokens: 900 },
      current_usage_updated_at: 1700000002000
    }), 'utf8');

    const resPlugin = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {}
    });
    assert.equal(resPlugin.runtimeTelemetrySource, 'plugin_cache');
    assert.equal(resPlugin.runtimeTelemetry?.hasCacheBreakdown, true);
    assert.equal(resPlugin.runtimeTelemetry?.usage?.cacheReadTokens, 900);
    assert.equal(resPlugin.runtimeTelemetry?.usageUpdatedAt, 1700000002000);

    fs.rmSync(ctxCachePath, { force: true });
    resetLsTelemetryMemoryCache();
    const resCliCtx = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {}
    });
    assert.equal(resCliCtx.runtimeTelemetrySource, 'cli_ctx');
    assert.equal(resCliCtx.runtimeTelemetry?.hasCacheBreakdown, true);
    assert.equal(resCliCtx.runtimeTelemetry?.usage?.cacheReadTokens, 900);
  } finally {
    resetLsTelemetryMemoryCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('save-both unlocks follow-CLI mode, save-lang does not lock items, and legacy custom layout auto-syncs when CLI settings are newer', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-layout-'));
  const pluginData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline');
  try {
    const cliSettingsPath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'zh-tw', footer: { items: ['model-name', 'quota'], labelStyle: 'text' } }
    }), 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      collectLsTelemetryFn: async () => ({
        cache: { shortTerm: { gemini: { remaining_percentage: 88 } }, weekly: { gemini: { remaining_percentage: 95 } } },
        runtimeTelemetry: { modelDisplayName: 'Gemini 4 Neon', usage: { inputTokens: 100, cacheReadTokens: 900 } },
        conversationTitle: 'Sync Verification Title',
        telemetryStatus: { lsConnected: true, lsEnvSource: 'plugin_data', source: 'live', warning: '' }
      })
    });

    // 1. save-both keeps hasCustomLayout: false so subsequent CLI changes sync automatically
    await svc.saveConfig({
      action: 'save-both',
      layout: { lang: 'zh-tw', items: ['model-name', 'quota'], itemStyles: {}, labelStyle: 'text' }
    });
    const prefsAfterBoth = JSON.parse(fs.readFileSync(path.join(pluginData, 'panel-preferences.json'), 'utf8'));
    assert.equal(prefsAfterBoth.hasCustomLayout, false);

    // 2. save-lang in follow-CLI mode overrides lang without locking items
    await svc.saveConfig({ action: 'save-lang', layout: { lang: 'us' } });
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'zh-tw', footer: { items: ['model-name', 'cache-hit', 'conversation-title'], labelStyle: 'text' } }
    }), 'utf8');
    const snapAfterCliAdd = await svc.getDashboardSnapshot({ conversationId: 'conv-sync-1', forceRefresh: true });
    assert.equal(snapAfterCliAdd.snapshot.hasCustomLayout, false);
    assert.equal(snapAfterCliAdd.snapshot.layout.lang, 'us');
    assert.deepEqual(snapAfterCliAdd.snapshot.layout.items, ['model-name', 'cache-hit', 'conversation-title']);
    assert.equal(snapAfterCliAdd.snapshot.renderedItems.text['cache-hit'].valueText, '90.0%');
    assert.equal(snapAfterCliAdd.snapshot.renderedItems.text['conversation-title'].valueText, 'Sync Verification Title');

    // 3. Legacy panel-preferences.json (without layoutSource: 'panel-only') unlocks when CLI settings.json is newer
    const prefsPath = path.join(pluginData, 'panel-preferences.json');
    fs.writeFileSync(prefsPath, JSON.stringify({
      version: 1,
      hasCustomLayout: true,
      layout: { lang: 'zh-tw', items: ['model-name'], labelStyle: 'text' }
    }), 'utf8');
    const pastTime = new Date(Date.now() - 10000);
    fs.utimesSync(prefsPath, pastTime, pastTime);
    const futureTime = new Date(Date.now() + 2000);
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: { language: 'zh-tw', footer: { items: ['model-name', 'cache-hit'], labelStyle: 'text' } }
    }), 'utf8');
    fs.utimesSync(cliSettingsPath, futureTime, futureTime);

    const snapUnlocked = await svc.getDashboardSnapshot({ conversationId: 'conv-sync-1', forceRefresh: true });
    assert.equal(snapUnlocked.snapshot.hasCustomLayout, false);
    assert.deepEqual(snapUnlocked.snapshot.layout.items, ['model-name', 'cache-hit']);

    // 4. Explicit save-panel (layoutSource: 'panel-only') stays independent even when CLI settings.json is newer
    await svc.saveConfig({
      action: 'save-panel',
      layout: { lang: 'jp', items: ['model-name'], itemStyles: {}, labelStyle: 'text' }
    });
    const evenNewer = new Date(Date.now() + 5000);
    fs.utimesSync(cliSettingsPath, evenNewer, evenNewer);
    const snapPanelOnly = await svc.getDashboardSnapshot({ conversationId: 'conv-sync-1', forceRefresh: true });
    assert.equal(snapPanelOnly.snapshot.hasCustomLayout, true);
    assert.deepEqual(snapPanelOnly.snapshot.layout.items, ['model-name']);
    assert.equal(snapPanelOnly.snapshot.layout.lang, 'jp');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('collectLsTelemetryAsync queries fallback LS candidate for GetConversation after 404 and preserves CLI product hint', async () => {
  resetLsTelemetryMemoryCache();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-title-multicand-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:41001',
      csrf_token: 'app-tok'
    }), 'utf8');
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'tmp', 'antigravity_ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:41002',
      csrf_token: 'cli-tok'
    }), 'utf8');

    const titleQueriedPorts = [];
    const res = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-cli-only-title',
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity-cli',
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
      requestConversationFn: async (port) => {
        titleQueriedPorts.push(port);
        if (port === 41001) throw new Error('HTTP 404');
        return { annotations: { title: 'CLI LS Fallback Title' } };
      }
    });
    assert.deepEqual(titleQueriedPorts, [41001, 41002]);
    assert.equal(res.conversationTitle, 'CLI LS Fallback Title');

    // Empty-path session from cliHookSessionsData must be classified as antigravity-cli (not antigravity)
    const cliPluginData = path.join(tmpHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline');
    fs.mkdirSync(cliPluginData, { recursive: true });
    fs.writeFileSync(path.join(cliPluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      sessions: {
        'conv-cli-empty-paths': {
          conversationId: 'conv-cli-empty-paths',
          agentState: 'idle',
          updatedAt: Date.now()
        }
      }
    }), 'utf8');

    let observedProduct = '';
    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      collectLsTelemetryFn: async (opts) => {
        observedProduct = opts.sessionProduct;
        return {
          cache: { shortTerm: {}, weekly: {} },
          runtimeTelemetry: null,
          conversationTitle: 'From CLI Session',
          telemetryStatus: { lsConnected: true, lsEnvSource: 'cli_ls_env', source: 'live', warning: '' }
        };
      }
    });
    const snap = await svc.getDashboardSnapshot({ conversationId: 'conv-cli-empty-paths', forceRefresh: true });
    assert.equal(observedProduct, 'antigravity-cli');
    assert.equal(snap.snapshot.session.product, 'antigravity-cli');
  } finally {
    resetLsTelemetryMemoryCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('collectLsTelemetryAsync discards stale quota cache when switching accounts (Issue #49)', async () => {
  resetLsTelemetryMemoryCache();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-acct-switch-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  let activeAccount = 'A';
  const now = Date.now();
  const resetA = new Date(now + (6 * 24 + 2) * 3600 * 1000).toISOString();
  const resetB = new Date(now + (4 * 24 + 11) * 3600 * 1000).toISOString();

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
        res.end(JSON.stringify({
          userStatus: activeAccount === 'A'
            ? { email: 'accountA@example.com', userTier: { name: 'Google AI Ultra' }, planStatus: { tier: 'ultra' } }
            : { email: 'accountB@example.com', userTier: { name: 'Google AI Pro' }, planStatus: {} }
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary') {
        res.end(JSON.stringify({
          groups: activeAccount === 'A'
            ? [{
                buckets: [
                  { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.95, resetTime: resetA },
                  { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1.0, resetTime: resetA },
                  { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.2, resetTime: resetA }
                ]
              }]
            : [{
                buckets: [
                  { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.72, resetTime: resetB },
                  { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.338, resetTime: resetB }
                ]
              }]
        }));
        return;
      }
      res.end(JSON.stringify({}));
    });
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    fs.mkdirSync(pluginData, { recursive: true });
    const env = { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-acct' };

    const resA = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-acct-a',
      env,
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] })
    });
    assert.equal(resA.cache.email, 'accountA@example.com');
    assert.equal(resA.cache.weekly.gemini.remaining_percentage, 100);
    assert.equal(resA.cache.weekly['3p'].remaining_percentage, 20);

    activeAccount = 'B';
    const resB = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-acct-b',
      env,
      requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] })
    });
    assert.equal(resB.cache.email, 'accountB@example.com');
    assert.equal(resB.cache.planTier, 'Google AI Pro');
    assert.ok(Math.abs(resB.cache.weekly.gemini.remaining_percentage - 33.8) < 1e-6);
    assert.equal(resB.cache.weekly.gemini.reset_time, resetB);
    assert.equal(resB.cache.weekly['3p'], undefined, '2.0 quota_cache must discard Account A 3p bucket on account switch');

    const persisted = JSON.parse(fs.readFileSync(path.join(pluginData, 'quota_cache.json'), 'utf8'));
    assert.equal(persisted.email, 'accountB@example.com');
    assert.ok(Math.abs(persisted.weekly.gemini.remaining_percentage - 33.8) < 1e-6);
    assert.equal(persisted.weekly['3p'], undefined);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'tmp')), false, '2.0 collector must never create ~/.gemini/tmp');
  } finally {
    await new Promise(resolve => server.close(resolve));
    resetLsTelemetryMemoryCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('collectLsTelemetryAsync backfills tokenBreakdown during streaming vacuum, supports cli_plugin_data and multi-candidate titles, and never rewinds cursor', async () => {
  resetLsTelemetryMemoryCache();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-breakdown-title-fix-'));
  const pluginData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline');
  const cliPluginData = path.join(tmpHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.mkdirSync(cliPluginData, { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'tmp'), { recursive: true });

    const convId = 'conv-stream-vacuum-1';
    const sampleBreakdown = [
      { name: 'System Prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 5400 },
      { name: 'Chat Messages', type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 42000 }
    ];
    fs.writeFileSync(path.join(pluginData, 'context_cache.json'), JSON.stringify({
      version: 1,
      contexts: {
        [convId]: {
          maxContextTokens: 512000,
          estimatedTokensUsed: 47400,
          modelDisplayName: 'Gemini 4 Neon',
          usage: { inputTokens: 1200, outputTokens: 200, thinkingOutputTokens: 50, responseOutputTokens: 150, cacheReadTokens: 46200, cacheCreationTokens: 0 },
          usageUpdatedAt: 1700000001000,
          tokenBreakdown: sampleBreakdown,
          updatedAt: Date.now()
        }
      }
    }), 'utf8');

    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:42001',
      csrf_token: 'app-tok'
    }), 'utf8');
    fs.writeFileSync(path.join(cliPluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:42002',
      csrf_token: 'cli-plugin-tok'
    }), 'utf8');

    // 1. Streaming step strips tokenBreakdown -> collectLsTelemetryAsync must backfill from context_cache.json immediately
    const seenOffsets = [];
    let failRpc = false;
    const resStream = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity-cli',
      requestTrajectoryGeneratorMetadataFn: async (_p, _tok, _cid, offset) => {
        seenOffsets.push(offset);
        if (failRpc) throw new Error('timeout');
        return {
          generatorMetadata: [{
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M535',
              modelDisplayName: 'Gemini 4 Neon',
              chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000, estimatedTokensUsed: 49000 } }
            }
          }]
        };
      },
      // 2. First LS returns HTTP 200 empty title -> must continue to cli_plugin_data LS candidate
      requestConversationFn: async (port) => {
        if (port === 42001) return { annotations: { title: '' }, state: { summary: '' } };
        return { annotations: { title: 'Resolved From CLI Plugin LS' } };
      }
    });
    assert.equal(resStream.runtimeTelemetry.estimatedTokensUsed, 49000);
    assert.deepEqual(resStream.runtimeTelemetry.tokenBreakdown, sampleBreakdown, 'Live runtimeTelemetry must retain tokenBreakdown from context_cache during streaming');
    assert.equal(resStream.runtimeTelemetry.usage.cacheReadTokens, 46200);
    assert.equal(resStream.conversationTitle, 'Resolved From CLI Plugin LS');

    // 3. Subsequent failed RPC must NOT rewind nextOffset cursor to 0
    failRpc = true;
    await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      sessionProduct: 'antigravity-cli',
      requestTrajectoryGeneratorMetadataFn: async (_p, _tok, _cid, offset) => {
        seenOffsets.push(offset);
        throw new Error('transient error');
      }
    });
    assert.equal(seenOffsets[1], 0);
    failRpc = false;
    // Wait until a real cursor > 1 advances
    await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      requestTrajectoryGeneratorMetadataFn: async () => ({
        generatorMetadata: [
          { chatModel: { modelDisplayName: 'Gemini 4 Neon', chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 50000 } } } },
          { chatModel: { modelDisplayName: 'Gemini 4 Neon', chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 51000 } } } }
        ]
      })
    });
    failRpc = true;
    await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      requestTrajectoryGeneratorMetadataFn: async (_p, _tok, _cid, offset) => {
        seenOffsets.push(offset);
        throw new Error('transient error');
      }
    });
    failRpc = false;
    await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: convId,
      env: {},
      requestTrajectoryGeneratorMetadataFn: async (_p, _tok, _cid, offset) => {
        seenOffsets.push(offset);
        return { generatorMetadata: [] };
      }
    });
    assert.ok(seenOffsets[seenOffsets.length - 1] >= 1, `Cursor must not rewind to 0 after transient failure, seenOffsets=${JSON.stringify(seenOffsets)}`);

    // 4. cli_ctx fallback also merges tokenBreakdown from context_cache.json
    resetLsTelemetryMemoryCache();
    fs.rmSync(path.join(pluginData, 'ls_env.json'), { force: true });
    fs.rmSync(path.join(cliPluginData, 'ls_env.json'), { force: true });
    fs.writeFileSync(path.join(pluginData, 'context_cache.json'), JSON.stringify({
      version: 1,
      contexts: {
        'conv-cli-ctx-tb': {
          tokenBreakdown: sampleBreakdown,
          updatedAt: Date.now()
        }
      }
    }), 'utf8');
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'tmp', 'ctx_conv-cli-ctx-tb.json'), JSON.stringify({
      total_input_tokens: 18000,
      runtime_max_context_tokens: 512000
    }), 'utf8');
    const resCliCtx = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-cli-ctx-tb',
      env: {},
      sessionProduct: 'antigravity-cli'
    });
    assert.equal(resCliCtx.runtimeTelemetrySource, 'cli_ctx');
    assert.deepEqual(resCliCtx.runtimeTelemetry.tokenBreakdown, sampleBreakdown);

    // 5. Cross-product isolation & multi-candidate runtime follow-up
    resetLsTelemetryMemoryCache();
    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({ ls_address: '127.0.0.1:42101', csrf_token: 'app-tok-2' }), 'utf8');
    fs.writeFileSync(path.join(cliPluginData, 'ls_env.json'), JSON.stringify({ ls_address: '127.0.0.1:42102', csrf_token: 'cli-tok-2' }), 'utf8');
    // CLI session where app LS 42101 answers quota (simulated via notFound=404 runtime or quota) -> must follow up on 42102 for runtimeTelemetry
    const runtimeQueriedPorts = [];
    const resCliRuntimeFollowup = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-cli-follow-runtime',
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity-cli',
      requestTrajectoryGeneratorMetadataFn: async (port) => {
        runtimeQueriedPorts.push(port);
        if (port === 42101) throw new Error('HTTP 404');
        return {
          generatorMetadata: [{
            chatModel: {
              modelDisplayName: 'Gemini 4 Carbon',
              chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000, estimatedTokensUsed: 22222 } }
            }
          }]
        };
      },
      requestConversationFn: async (port) => {
        if (port === 42101) throw new Error('HTTP 404');
        return { annotations: { title: 'CLI Followup Title' } };
      }
    });
    assert.deepEqual(runtimeQueriedPorts, [42101, 42102]);
    assert.equal(resCliRuntimeFollowup.conversationNotFound, false);
    assert.equal(resCliRuntimeFollowup.runtimeTelemetry.estimatedTokensUsed, 22222);
    assert.equal(resCliRuntimeFollowup.runtimeTelemetrySource, 'live');
    assert.equal(resCliRuntimeFollowup.conversationTitle, 'CLI Followup Title');

    // App session must NEVER query cli_plugin_data LS for GetConversation OR trajectory metadata
    resetLsTelemetryMemoryCache();
    fs.rmSync(path.join(pluginData, 'ls_env.json'), { force: true });
    let appOnCliCalls = 0;
    const resAppIsolated = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-app-isolated-1',
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity',
      requestTrajectoryGeneratorMetadataFn: async () => { appOnCliCalls++; throw new Error('HTTP 404'); },
      requestConversationFn: async () => { appOnCliCalls++; return { annotations: { title: 'Leak' } }; }
    });
    assert.equal(appOnCliCalls, 0);
    assert.equal(resAppIsolated.conversationNotFound, false);
  } finally {
    resetLsTelemetryMemoryCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService ignores subagent/stale latestConversationId in autoFollow, infers CLI product fallback, merges CLI workspaces in save-both, and StatuslineMcpHandler prioritizes root_conversation_id', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-svc-subagent-ws-'));
  const pluginData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline');
  const cliPluginData = path.join(tmpHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline');
  const cliProjectDir = path.join(tmpHome, 'cli-workspace-proj');
  try {
    fs.mkdirSync(pluginData, { recursive: true });
    fs.mkdirSync(cliPluginData, { recursive: true });
    fs.mkdirSync(path.join(cliProjectDir, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'tmp'), { recursive: true });

    const rootConvId = '11111111-1111-1111-1111-111111111111';
    const subConvId = '22222222-2222-2222-2222-222222222222';
    const staleLatestId = '33333333-3333-3333-3333-333333333333';
    const rootBrain = path.join(tmpHome, '.gemini', 'antigravity', 'brain', rootConvId);
    fs.mkdirSync(path.join(rootBrain, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(rootBrain, '.system_generated', 'logs', 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'hi' }) + '\n', 'utf8');

    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: staleLatestId,
      sessions: {
        [staleLatestId]: { conversationId: staleLatestId, updatedAt: Date.now() - 600000 },
        [subConvId]: { conversationId: subConvId, isSubagent: true, rootConversationId: rootConvId, updatedAt: Date.now() + 5000 },
        [rootConvId]: { conversationId: rootConvId, transcriptPath: path.join(rootBrain, '.system_generated', 'logs', 'transcript.jsonl'), artifactDirectoryPath: rootBrain, updatedAt: Date.now() }
      }
    }), 'utf8');

    const observedConvs = [];
    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: false }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      collectLsTelemetryFn: async (opts) => {
        observedConvs.push({ id: opts.conversationId, product: opts.sessionProduct });
        return {
          cache: { shortTerm: {}, weekly: {} },
          runtimeTelemetry: { tokenBreakdown: [{ name: 'Chat', type: 'T', numTokens: 100 }] },
          conversationTitle: '',
          telemetryStatus: { lsConnected: true, lsEnvSource: 'env', source: 'live', warning: '' }
        };
      }
    });
    const autoSnap = await svc.getDashboardSnapshot({ forceRefresh: true });
    assert.equal(autoSnap.snapshot.session.conversationId, rootConvId, 'autoFollow must skip subagent & stale latestConversationId and select active root 2.0 session');

    // Explicit CLI conversation with only tmp/ctx_<id>.json infers product='antigravity-cli'
    const explicitCliId = 'cli-only-explicit-1';
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'tmp', `ctx_${explicitCliId}.json`), JSON.stringify({ total_input_tokens: 500 }), 'utf8');
    await svc.getDashboardSnapshot({ conversationId: explicitCliId, forceRefresh: true });
    assert.deepEqual(observedConvs[observedConvs.length - 1], { id: explicitCliId, product: 'antigravity-cli' });

    // save-both must allow CLI workspace from antigravity-cli/plugin_data/.../sessions.json
    fs.writeFileSync(path.join(cliPluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      sessions: {
        [explicitCliId]: { conversationId: explicitCliId, workspacePaths: [cliProjectDir], updatedAt: Date.now() }
      }
    }), 'utf8');
    fs.writeFileSync(path.join(cliProjectDir, '.gemini', 'settings.json'), JSON.stringify({
      ui: { language: 'us', footer: { items: ['model-name'] } }
    }), 'utf8');

    await svc.saveConfig({
      action: 'save-both',
      workspacePath: cliProjectDir,
      layout: { lang: 'zh-tw', items: ['model-name', 'conversation-title'], itemStyles: {}, labelStyle: 'text' }
    });
    const updatedProjSettings = JSON.parse(fs.readFileSync(path.join(cliProjectDir, '.gemini', 'settings.json'), 'utf8'));
    assert.deepEqual(updatedProjSettings.ui.footer.items, ['model-name', 'conversation-title'], 'save-both must update CLI workspace settings.json allowed by cli_plugin_data sessions.json');

    // StatuslineMcpHandler prioritizes antigravity.google/root_conversation_id over conversation_id
    let handlerMetaConv = '';
    const handler = new StatuslineMcpHandler({
      service: {
        getDashboardSnapshot: async (opts) => {
          handlerMetaConv = opts.metaConversationId;
          return { snapshot: { activeWorkspace: null, config: { language: 'us' }, session: {} }, plainText: 'ok' };
        }
      },
      uiHtml: '<html></html>'
    });
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'statusline_dashboard',
        arguments: {},
        _meta: {
          'antigravity.google/conversation_id': 'subagent-conv-id',
          'antigravity.google/root_conversation_id': 'top-root-conv-id'
        }
      }
    });
    assert.equal(handlerMetaConv, 'top-root-conv-id');

    // StatuslineService prioritizes root sessions before slice(0, 15) and hides non-active subagents in visibleSessions
    const manySessions = {
      [rootConvId]: { conversationId: rootConvId, transcriptPath: path.join(rootBrain, '.system_generated', 'logs', 'transcript.jsonl'), artifactDirectoryPath: rootBrain, updatedAt: Date.now() - 100000 }
    };
    for (let i = 0; i < 18; i++) {
      const sid = `sub-flood-${i}`;
      manySessions[sid] = { conversationId: sid, isSubagent: true, rootConversationId: rootConvId, updatedAt: Date.now() + 10000 + i };
    }
    fs.writeFileSync(path.join(pluginData, 'sessions.json'), JSON.stringify({
      version: 1,
      latestConversationId: rootConvId,
      sessions: manySessions
    }), 'utf8');
    const floodSnap = await svc.getDashboardSnapshot({ forceRefresh: true });
    assert.equal(floodSnap.snapshot.session.conversationId, rootConvId);
    assert.ok(floodSnap.snapshot.sessions.some(s => s.conversationId === rootConvId), 'Root session must not be evicted by >15 subagents');
    assert.equal(floodSnap.snapshot.sessions.some(s => s.conversationId.startsWith('sub-flood-')), false, 'Subagents must be excluded from session selector list');

    // Whitespace root_conversation_id falls back to legacy conversation_id
    await handler.handleMessage({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: {
        name: 'statusline_dashboard',
        arguments: {},
        _meta: {
          'antigravity.google/root_conversation_id': '   ',
          'antigravity.google/conversation_id': 'fallback-conv-id'
        }
      }
    });
    assert.equal(handlerMetaConv, 'fallback-conv-id');

    // Frontend source contract: per-conversation breakdown guard, positive usage check & isConnected toggle check
    const mainJsSrc = fs.readFileSync(path.join(ROOT, 'src', 'app', 'main.js'), 'utf8');
    assert.match(mainJsSrc, /lastContextByConv/);
    assert.match(mainJsSrc, /applyIncomingSnapshot/);
    assert.match(mainJsSrc, /hasPositiveUsageSnapshot/);
    assert.match(mainJsSrc, /if\s*\(\s*details\.isConnected\s*\)\s*state\.breakdownOpen\s*=\s*details\.open/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('parseAnnotationPbtxtTitle, app_daemon hub discovery, cross-product isolation, and offline pbtxt fallback work cleanly', async () => {
  assert.equal(parseAnnotationPbtxtTitle('title:"Casual Greeting"  last_user_view_time:{seconds:123}'), 'Casual Greeting');
  assert.equal(parseAnnotationPbtxtTitle('subtitle:"Ignored" title:"\\345\\260\\215\\350\\251\\261\\40A\\41"'), '對話 A!');
  assert.equal(parseAnnotationPbtxtTitle('title: "Part 1 " "Part 2\\nLine2"'), 'Part 1 Part 2');
  assert.equal(parseAnnotationPbtxtTitle('title: "Quoted \\"Title\\" \\\\ Path"'), 'Quoted "Title" \\ Path');
  assert.equal(parseAnnotationPbtxtTitle('subtitle:"Only Subtitle"  plan_execute:true'), '');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-title-test-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  const daemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
  const appAnnDir = path.join(tmpHome, '.gemini', 'antigravity', 'annotations');
  const cliPluginData = path.join(tmpHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline');
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(appAnnDir, { recursive: true });
  fs.mkdirSync(cliPluginData, { recursive: true });

  let liveDaemonPort = 0;
  let deadDaemonServer = null;
  let liveDaemonServer = null;
  const appTitleQueriedPorts = [];
  const appRuntimeQueriedPorts = [];

  try {
    deadDaemonServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.includes('GetUserStatus')) {
        res.end(JSON.stringify({ userStatus: { email: 'stale@example.com' } }));
      } else {
        res.end('{}');
      }
    });
    await new Promise(resolve => deadDaemonServer.listen(0, '127.0.0.1', resolve));
    const deadPort = deadDaemonServer.address().port;

    liveDaemonServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.includes('GetUserStatus')) {
          res.end(JSON.stringify({
            userStatus: {
              email: 'app2@example.com',
              userTier: { name: 'Google AI Pro' },
              cascadeModelConfigData: { clientModelConfigs: [] }
            }
          }));
        } else if (req.url.includes('RetrieveUserQuotaSummary')) {
          res.end(JSON.stringify({ groups: [] }));
        } else if (req.url.includes('GetAvailableModels')) {
          res.end(JSON.stringify({ models: {} }));
        } else {
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => liveDaemonServer.listen(0, '127.0.0.1', resolve));
    liveDaemonPort = liveDaemonServer.address().port;

    // Stale plugin_data/ls_env.json points to dead/unreachable port, dead PID hub has newer mtime, live PID hub must win
    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:1',
      csrf_token: 'stale-ls-env'
    }), 'utf8');
    fs.writeFileSync(path.join(cliPluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:42999',
      csrf_token: 'cli-only-tok'
    }), 'utf8');

    const deadHubPath = path.join(daemonDir, `hub_${deadPort}.json`);
    const liveHubPath = path.join(daemonDir, `hub_${liveDaemonPort}.json`);
    fs.writeFileSync(liveHubPath, JSON.stringify({
      pid: process.pid,
      httpPort: liveDaemonPort,
      httpsPort: liveDaemonPort,
      lsVersion: '2.38.0',
      csrfToken: 'live-hub-tok'
    }), 'utf8');
    fs.writeFileSync(deadHubPath, JSON.stringify({
      pid: 99999999,
      httpPort: deadPort,
      lsVersion: '2.37.0',
      csrfToken: 'dead-hub-tok'
    }), 'utf8');
    const nowSec = Date.now() / 1000;
    fs.utimesSync(liveHubPath, nowSec - 60, nowSec - 60);
    fs.utimesSync(deadHubPath, nowSec, nowSec);

    resetLsTelemetryMemoryCache();
    const resLive = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-app-20-live',
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity',
      requestTrajectoryGeneratorMetadataFn: async (port) => {
        appRuntimeQueriedPorts.push(port);
        return {
          generatorMetadata: [{
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M532',
              modelDisplayName: 'Gemini 4 Neon (High)',
              chatStartMetadata: {
                contextWindowMetadata: {
                  maxContextTokens: 512000,
                  estimatedTokensUsed: 12000,
                  tokenBreakdown: {
                    groups: [{ name: 'Chat Messages', type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 12000 }]
                  }
                }
              }
            }
          }]
        };
      },
      requestConversationFn: async (port) => {
        appTitleQueriedPorts.push(port);
        return { annotations: { title: '2.0 Live Daemon Title' } };
      }
    });

    assert.equal(resLive.telemetryStatus.lsEnvSource, 'app_daemon');
    assert.equal(resLive.cache.email, 'app2@example.com');
    assert.equal(resLive.conversationTitle, '2.0 Live Daemon Title');
    assert.equal(resLive.runtimeTelemetry.tokenBreakdown.length, 1);
    assert.deepEqual(appTitleQueriedPorts, [liveDaemonPort]);
    assert.deepEqual(appRuntimeQueriedPorts, [liveDaemonPort]);

    // Cross-product isolation: CLI session must NOT query app_daemon endpoints
    resetLsTelemetryMemoryCache();
    fs.rmSync(path.join(pluginData, 'ls_env.json'), { force: true });
    const cliTitleQueriedPorts = [];
    const cliRuntimeQueriedPorts = [];
    const resCliIsolated = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-cli-isolated-from-daemon',
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity-cli',
      requestTrajectoryGeneratorMetadataFn: async (port) => {
        cliRuntimeQueriedPorts.push(port);
        return { generatorMetadata: [] };
      },
      requestConversationFn: async (port) => {
        cliTitleQueriedPorts.push(port);
        return { annotations: { title: 'CLI Own LS Title' } };
      }
    });
    assert.equal(cliTitleQueriedPorts.includes(liveDaemonPort), false, 'CLI session must not query app_daemon for GetConversation');
    assert.equal(cliRuntimeQueriedPorts.includes(liveDaemonPort), false, 'CLI session must not query app_daemon for runtime metadata');
    assert.deepEqual(cliTitleQueriedPorts, [42999]);
    assert.equal(resCliIsolated.conversationTitle, 'CLI Own LS Title');

    // Offline pbtxt fallback when no LS answers GetConversation
    resetLsTelemetryMemoryCache();
    fs.rmSync(daemonDir, { recursive: true, force: true });
    fs.rmSync(pluginData, { recursive: true, force: true });
    fs.rmSync(cliPluginData, { recursive: true, force: true });
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(
      path.join(appAnnDir, 'conv-app-offline-pbtxt.pbtxt'),
      'title:"\\351\\233\\242\\347\\267\\232 2.0 標題"  last_user_view_time:{seconds:100}\n',
      'utf8'
    );
    const annRes = await readAnnotationTitleAsync(tmpHome, 'conv-app-offline-pbtxt', 'antigravity');
    assert.equal(annRes.title, '離線 2.0 標題');

    const resOffline = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-app-offline-pbtxt',
      env: {},
      includeConversationTitle: true,
      sessionProduct: 'antigravity',
      requestConversationFn: async () => null
    });
    assert.equal(resOffline.conversationTitle, '離線 2.0 標題');

    // Live LS HTTP 200 with empty title overrides stale pbtxt and renders zh-tw 對話標題: 無 in StatuslineService
    const cliSettingsPath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.writeFileSync(cliSettingsPath, JSON.stringify({
      ui: {
        language: 'zh-tw',
        footer: { labelStyle: 'text', items: ['model-name', 'conversation-title'], itemStyles: {} }
      }
    }), 'utf8');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(path.join(daemonDir, `hub_${liveDaemonPort}.json`), JSON.stringify({
      pid: process.pid,
      httpPort: liveDaemonPort,
      csrfToken: 'live-hub-tok'
    }), 'utf8');

    const svcAppEmpty = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.2.0', latestTag: 'v2.2.0' }),
      collectLsTelemetryFn: (opts) => collectLsTelemetryAsync({
        ...opts,
        requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] }),
        requestConversationFn: async () => ({ annotations: { title: '' }, state: { summary: '' } })
      })
    });
    const snapAppEmpty = await svcAppEmpty.getDashboardSnapshot({
      conversationId: 'conv-app-offline-pbtxt',
      hostLocale: 'zh-tw',
      forceRefresh: true
    });
    assert.equal(snapAppEmpty.snapshot.session.conversationTitle, '');
    assert.equal(snapAppEmpty.snapshot.renderedItems.text['conversation-title'].plainText, '對話標題: 無');
    assert.equal(snapAppEmpty.snapshot.renderedItems.emoji['conversation-title'].plainText, '📝 無');
  } finally {
    if (deadDaemonServer) await new Promise(r => deadDaemonServer.close(r));
    if (liveDaemonServer) await new Promise(r => liveDaemonServer.close(r));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('StatuslineService computes cacheHitTotalRate, cumulativeUsage, renamed labels, and avoids LS streaming double-count', async () => {
  resetLsTelemetryMemoryCache();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-total-svc-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const convId = '33445566-7788-99aa-bbcc-ddeeff001122';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(pluginData, { recursive: true });

    // Multi-turn transcript: Turn 1 = 900/1000 (90%), Turn 2 = 500/1000 (50%) -> Total = 1400/2000 (70%)
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M401',
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 900,
        cache_creation_tokens: 0,
        created_at: '2026-12-06T12:00:00Z'
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M401',
        input_tokens: 500,
        output_tokens: 25,
        cache_read_tokens: 500,
        cache_creation_tokens: 0,
        created_at: '2026-12-06T12:01:00Z'
      })
    ].join('\n') + '\n', 'utf8');

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ tag: '' }),
      resolveCliVersionFn: async () => ({ tag: 'v2.1.4' }),
      resolveAppVersionFn: async () => ({ tag: 'v2.34.0' }),
      execFn: async () => ({ stdout: '', ok: false, notFound: true }),
      collectLsTelemetryFn: async () => ({
        cache: { models: {}, weekly: {}, shortTerm: {}, updatedAt: Date.now() },
        telemetryStatus: { lsConnected: false, lsEnvSource: 'none', source: 'plugin_cache', warning: 'LS offline' },
        runtimeTelemetry: {
          conversationId: convId,
          modelDisplayName: 'Gemini 3.8 Flash (High)',
          estimatedTokensUsed: 30000,
          maxContextTokens: 256000,
          tokenBreakdown: []
        }
      })
    });

    const snapUs = await svc.getDashboardSnapshot({ conversationId: convId, hostLocale: 'us', forceRefresh: true });
    assert.equal(snapUs.snapshot.context.cacheHitRate, 50);
    assert.equal(snapUs.snapshot.context.cacheHitTotalRate, 70);
    assert.equal(snapUs.snapshot.context.cumulativeUsage?.turnCount, 2);
    assert.equal(snapUs.snapshot.context.cumulativeUsage?.cacheReadTokens, 1400);
    assert.equal(snapUs.snapshot.context.cumulativeUsage?.inputTokens, 600);
    assert.ok(snapUs.snapshot.renderedItems.text['cache-hit'].plainText.startsWith('Turn Cache Hit: 50.0%'));
    assert.ok(snapUs.snapshot.renderedItems.text['cache-hit-total+bar'].plainText.includes('Total Cache Hit: 70.0%'));
    assert.ok(snapUs.snapshot.renderedItems.emoji['cache-hit-total+bar'].plainText.startsWith('📊 70.0%'));
    assert.ok(snapUs.plainText.includes(' | Cache Hit: 50.0% (Total: 70.0%)'), `Expected Total in plainText, got:\n${snapUs.plainText}`);

    const snapZhTw = await svc.getDashboardSnapshot({ conversationId: convId, hostLocale: 'zh-tw', forceRefresh: true });
    assert.ok(snapZhTw.snapshot.renderedItems.text['cache-hit'].plainText.startsWith('單輪快取命中: 50.0%'));
    assert.ok(snapZhTw.snapshot.renderedItems.text['cache-hit-total'].plainText.startsWith('累計快取命中: 70.0%'));

    // collectLsTelemetryAsync streaming re-read of last generator step must NOT double-count cumulativeUsage
    resetLsTelemetryMemoryCache();
    fs.writeFileSync(path.join(pluginData, 'ls_env.json'), JSON.stringify({
      ls_address: '127.0.0.1:54399',
      csrf_token: 'tok-cum-stream'
    }), 'utf8');

    const streamSteps = [
      { chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 } } },
      { chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { inputTokens: 200, cacheReadTokens: 800, outputTokens: 5 } } }
    ];
    let stepPollPhase = 1;
    const offsetsSeen = [];
    const reqStream = async (_port, _tok, _cid, offset) => {
      offsetsSeen.push(offset);
      if (stepPollPhase === 1) {
        return { generatorMetadata: streamSteps.slice(offset) };
      }
      // Phase 2: step 1 updated in-place (outputTokens=35) + step 2 added (500 / 500)
      const expanded = [
        streamSteps[0],
        { chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { inputTokens: 200, cacheReadTokens: 800, outputTokens: 35 } } },
        { chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { inputTokens: 500, cacheReadTokens: 500, outputTokens: 20 } } }
      ];
      return { generatorMetadata: expanded.slice(offset) };
    };

    const ls1 = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-ls-cum-stream',
      env: {},
      requestTrajectoryGeneratorMetadataFn: reqStream
    });
    assert.equal(ls1.runtimeTelemetry?.cumulativeUsage?.turnCount, 2);
    assert.equal(ls1.runtimeTelemetry?.cumulativeUsage?.cacheReadTokens, 1700);
    assert.equal(ls1.runtimeTelemetry?.cumulativeUsage?.inputTokens, 300);

    stepPollPhase = 2;
    const ls2 = await collectLsTelemetryAsync({
      homeDir: tmpHome,
      pluginDataDir: pluginData,
      conversationId: 'conv-ls-cum-stream',
      env: {},
      requestTrajectoryGeneratorMetadataFn: reqStream
    });
    assert.deepEqual(offsetsSeen, [0, 1], 'Second poll must re-read index 1 (nextOffset - 1)');
    assert.equal(ls2.runtimeTelemetry?.cumulativeUsage?.turnCount, 3);
    assert.equal(ls2.runtimeTelemetry?.cumulativeUsage?.cacheReadTokens, 2200);
    assert.equal(ls2.runtimeTelemetry?.cumulativeUsage?.inputTokens, 800);
    assert.equal(ls2.runtimeTelemetry?.cumulativeUsage?.outputTokens, 65);
  } finally {
    resetLsTelemetryMemoryCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('validateCliLayoutInput, parse-order-expression, and save-both preserve rightItems with CLI R27 contract and nf/cache-hit-total', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-rightcol-'));
  const pluginData = path.join(tmpHome, 'plugin_data');
  try {
    const validated = validateCliLayoutInput({
      lang: 'zh-cn',
      items: ['model-name', 'n', 'git-branch'],
      rightItems: ['pending-input', 'background-tasks', 'git-branch', 'cache-hit-total', 'cache-hit-total-bar', 'artifacts', 'n'],
      rightAlign: 'right',
      itemStyles: {
        'model-name': 'emoji',
        'git-branch': 'emoji',
        'pending-input': 'emoji',
        'background-tasks': 'emoji',
        'cache-hit-total': 'nf',
        'cache-hit-total-bar': 'nf',
        'artifacts': 'emoji'
      },
      labelStyle: 'text'
    });
    assert.deepEqual(validated.items, ['model-name', 'n', 'git-branch']);
    assert.deepEqual(validated.rightItems, ['pending-input', 'background-tasks', 'cache-hit-total', 'cache-hit-total-bar', 'artifacts']);
    assert.equal(Object.hasOwn(validated, 'rightAlign'), false);

    const svc = new StatuslineService({
      homeDir: tmpHome,
      pluginRootDir: ROOT,
      pluginDataDir: pluginData,
      fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.3.1', latestTag: 'v2.3.1' })
    });

    const parsedRes = await svc.saveConfig({
      action: 'parse-order-expression',
      orderExpression: 'e:model-name, n, e:git-branch, r, e:pending-input, nf:cache-hit-total, nf:cache-hit-total-bar, e:artifacts'
    });
    assert.deepEqual(parsedRes.parsed.items, ['model-name', 'n', 'git-branch']);
    assert.deepEqual(parsedRes.parsed.rightItems, ['pending-input', 'cache-hit-total', 'cache-hit-total-bar', 'artifacts']);
    assert.equal(
      parsedRes.orderExpressions.idExpression,
      'e:model-name, n, e:git-branch, r, e:pending-input, nf:cache-hit-total, nf:cache-hit-total-bar, e:artifacts'
    );

    const saveRes = await svc.saveConfig({
      action: 'save-both',
      layout: validated,
      deployHooks: false
    });
    assert.equal(saveRes.ok, true);
    const cliSettings = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')
    );
    assert.deepEqual(cliSettings.ui.footer.items, ['model-name', 'n', 'git-branch']);
    assert.deepEqual(cliSettings.ui.footer.rightItems, ['pending-input', 'background-tasks', 'cache-hit-total', 'cache-hit-total-bar', 'artifacts']);
    assert.equal(cliSettings.ui.footer.itemStyles['pending-input'], 'emoji');
    assert.equal(cliSettings.ui.footer.itemStyles['cache-hit-total'], 'nf');
    assert.equal(cliSettings.ui.footer.itemStyles['cache-hit-total-bar'], 'nf');
    assert.equal(cliSettings.ui.footer.itemStyles['artifacts'], 'emoji');

    const snapRes = await svc.getDashboardSnapshot({ hostLocale: 'zh-cn', forceRefresh: true });
    assert.deepEqual(snapRes.snapshot.layout.rightItems, ['pending-input', 'background-tasks', 'cache-hit-total', 'cache-hit-total-bar', 'artifacts']);
    assert.ok(snapRes.snapshot.orderExpressions.idExpression.includes(', r, e:pending-input, e:background-tasks, nf:cache-hit-total, nf:cache-hit-total-bar, e:artifacts'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('saving panel preferences keeps filesystem metadata out of the JSON and never creates CLI settings', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prefs-only-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const pluginDataDir = path.join(homeDir, 'plugin_data');
  const svc = new StatuslineService({ homeDir, pluginRootDir: ROOT, pluginDataDir });
  await svc.saveConfig({ action: 'save-prefs', panelPrefs: { viewDensity: 'strip' } });
  const saved = JSON.parse(fs.readFileSync(path.join(pluginDataDir, 'panel-preferences.json'), 'utf8'));
  assert.equal(saved.viewDensity, 'strip');
  assert.equal(Object.hasOwn(saved, 'prefsMtimeMs'), false);
  assert.equal(fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')), false);
});

test('validateCliLayoutInput and StatuslineService normalize spacer-only left items and invalid rightItems cleanly', async t => {
  const pureRight = validateCliLayoutInput({ items: ['n', 'newline'], rightItems: ['pending-input', 'newline', 'background-tasks'] });
  assert.deepEqual(pureRight.items, []);
  assert.deepEqual(pureRight.rightItems, ['pending-input', 'n', 'background-tasks']);

  const allSpacers = validateCliLayoutInput({ items: ['n'], rightItems: ['newline'] });
  assert.deepEqual(allSpacers.items, ['model-name', 'quota', 'context-used', 'memory-usage']);
  assert.deepEqual(allSpacers.rightItems, []);

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-invalid-right-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify({
    ui: { language: 'us', footer: { items: [], rightItems: ['n', 'unknown-metric'] } }
  }), 'utf8');
  const svc = new StatuslineService({
    homeDir,
    pluginRootDir: ROOT,
    pluginDataDir: path.join(homeDir, 'plugin_data'),
    fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.3.1', latestTag: 'v2.3.1' })
  });
  const snap = await svc.getDashboardSnapshot({ hostLocale: 'us', forceRefresh: true });
  assert.equal(snap.snapshot.layout.items.length, 12, 'Invalid rightItems-only CLI settings must fall back to DEFAULT_APP_ITEMS');
  assert.deepEqual(snap.snapshot.layout.rightItems, []);
});

test('collectLsTelemetryAsync preserves plugin_data modelLimits when newer cli_cache lacks modelLimits (same account only)', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-catalog-merge-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const pluginDataDir = path.join(homeDir, 'plugin_data');
  const tmpDir = path.join(homeDir, '.gemini', 'tmp');
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
    email: 'same@example.com',
    updatedAt: now - 10000,
    modelLimitsUpdatedAt: now - 10000,
    modelLimits: {
      gemini4neonxhigh: { limit: 512000, maxTokens: 1048576, displayName: 'Gemini 4 Neon (XHigh)' }
    },
    modelPools: { gemini4neonxhigh: 'gemini' }
  }), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
    email: 'same@example.com',
    updatedAt: now,
    shortTerm: { gemini: { remaining_percentage: 85 } },
    modelLimits: {},
    modelPools: {}
  }), 'utf8');

  const resSame = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
  assert.equal(resSame.telemetryStatus.source, 'cli_cache');
  assert.equal(resSame.cache.shortTerm.gemini.remaining_percentage, 85);
  assert.equal(resSame.cache.modelLimits.gemini4neonxhigh?.limit, 512000, 'Must backfill plugin_data modelLimits into newer cli_cache');
  assert.equal(resSame.cache.modelPools.gemini4neonxhigh, 'gemini', 'Must backfill plugin_data modelPools into newer cli_cache');

  // 異帳號不可合併
  fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
    email: 'other@example.com',
    updatedAt: now + 5000,
    shortTerm: { gemini: { remaining_percentage: 99 } },
    modelLimits: {}
  }), 'utf8');
  const resOther = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
  assert.deepEqual(resOther.cache.modelLimits, {}, 'Different-account plugin_data modelLimits must not merge into cli_cache');
});

test('StatuslineService resolves agy >= 1.5.30 CLI ctx aligned used_percentage ceiling when catalog is absent', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-svc-aligned-1530-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const pluginDataDir = path.join(homeDir, 'plugin_data');
  const tmpDir = path.join(homeDir, '.gemini', 'tmp');
  const convId = 'conv-cli-aligned-1530';
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  fs.writeFileSync(path.join(pluginDataDir, 'sessions.json'), JSON.stringify({
    version: 1,
    latestConversationId: convId,
    sessions: {
      [convId]: {
        conversationId: convId,
        product: 'antigravity-cli',
        modelName: 'Gemini 4 Neon (XHigh)',
        updatedAt: Date.now()
      }
    }
  }), 'utf8');
  fs.writeFileSync(path.join(tmpDir, `ctx_${convId}.json`), JSON.stringify({
    total_input_tokens: 163565,
    total_output_tokens: 5000,
    used_percentage: 31.9462890625,
    used_percentage_version: '1.5.30',
    used_percentage_model: 'gemini4neonxhigh',
    context_window_size: 1048576
  }), 'utf8');

  const svc = new StatuslineService({
    homeDir,
    pluginRootDir: ROOT,
    pluginDataDir,
    fetchReleaseFn: async () => ({ ok: true, latestVersion: '2.3.1', latestTag: 'v2.3.1' }),
    collectLsTelemetryFn: async ({ conversationId }) => collectLsTelemetryAsync({
      homeDir,
      pluginDataDir,
      conversationId,
      sessionProduct: 'antigravity-cli',
      env: {}
    })
  });

  const res = await svc.getDashboardSnapshot({ conversationId: convId, hostLocale: 'zh-tw', forceRefresh: true });
  assert.equal(res.snapshot.context.effectiveCeiling, 512000, 'Must infer 512k ceiling from agy 1.5.30 aligned used_percentage');
  assert.equal(res.snapshot.context.usedPct, 31.9);
  assert.equal(res.snapshot.context.tokenPct, 31.9);
  assert.equal(res.snapshot.renderedItems.text['token-count'].valueText, '163.6k / 512.0k');
});

test('collectLsTelemetryAsync accepts live LS upward quota update and heals poisoned Claude modelPools (Issue #57)', async t => {
  resetLsTelemetryMemoryCache();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-issue57-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const pluginDataDir = path.join(homeDir, 'plugin_data');
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const now = Date.now();
  const same5hReset = new Date(now + 4 * 3600 * 1000).toISOString();
  const sameWeeklyReset = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

  // Pre-seed pinned + poisoned quota_cache.json from v2.4.0
  fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
    email: 'issue57@example.com',
    updatedAt: now - 30000,
    lsUpdatedAt: now - 30000,
    shortTerm: {
      gemini: { remaining_percentage: 75.17, reset_time: same5hReset },
      '3p': { remaining_percentage: 82, reset_time: same5hReset }
    },
    weekly: {
      gemini: { remaining_percentage: 75.49, reset_time: sameWeeklyReset, window: 'weekly' },
      '3p': { remaining_percentage: 70, reset_time: sameWeeklyReset, window: 'weekly' }
    },
    modelPools: {
      claudeopus55: '3p',
      claudeopus55high: 'gemini',
      claudesonnet55high: 'gemini'
    }
  }, null, 2), 'utf8');

  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
      res.end(JSON.stringify({
        userStatus: {
          email: 'issue57@example.com',
          userTier: { name: 'Google AI Ultra' },
          cascadeModelConfigData: {
            clientModelConfigs: [
              { label: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 1.0, resetTime: same5hReset } },
              { label: 'Claude Sonnet 5.5 (High)', quotaInfo: { remainingFraction: 1.0, resetTime: same5hReset } },
              { label: 'Gemini 4 Neon (High)', quotaInfo: { remainingFraction: 0.96, resetTime: same5hReset } }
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
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.96, resetTime: same5hReset },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.892, resetTime: sameWeeklyReset }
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

  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const res = await collectLsTelemetryAsync({
    homeDir,
    pluginDataDir,
    conversationId: 'conv-issue57',
    env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-issue57' },
    requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] })
  });

  assert.equal(res.telemetryStatus.source, 'live');
  assert.ok(Math.abs(res.cache.shortTerm.gemini.remaining_percentage - 96) < 1e-6, 'Live LS 5h 96% must supersede pinned 75.17%');
  assert.ok(Math.abs(res.cache.weekly.gemini.remaining_percentage - 89.2) < 1e-6, 'Live LS weekly 89.2% must supersede pinned 75.49%');
  assert.equal(res.cache.shortTerm['3p'].remaining_percentage, 100);
  assert.equal(res.cache.weekly['3p'].remaining_percentage, 100);
  assert.equal(res.cache.modelPools.claudeopus55, '3p');
  assert.equal(res.cache.modelPools.gemini4neonhigh, 'gemini', 'Same-brand Gemini variant within 5% must still infer into gemini');
  assert.equal(res.cache.modelPools.claudeopus55high, undefined, 'Claude Opus 5.5 (High) must not be poisoned into gemini even within 5% remaining');
  assert.equal(res.cache.modelPools.claudesonnet55high, undefined, 'Claude Sonnet 5.5 (High) must not be poisoned into gemini even within 5% remaining');

  const persisted = JSON.parse(fs.readFileSync(path.join(pluginDataDir, 'quota_cache.json'), 'utf8'));
  assert.ok(Math.abs(persisted.weekly.gemini.remaining_percentage - 89.2) < 1e-6);
  assert.equal(persisted.modelPools.claudeopus55high, undefined);
});

test('collectLsTelemetryAsync offline fallback replaces purely-poisoned primary modelPools with sanitized secondary modelPools', async t => {
  resetLsTelemetryMemoryCache();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-issue57-offline-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const pluginDataDir = path.join(homeDir, 'plugin_data');
  const tmpDir = path.join(homeDir, '.gemini', 'tmp');
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const now = Date.now();
  fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
    email: 'issue57@example.com',
    updatedAt: now,
    lsUpdatedAt: now,
    modelPools: {
      claudeopus55high: 'gemini',
      gemini4neonhigh: '3p'
    },
    shortTerm: { gemini: { remaining_percentage: 90 } }
  }), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
    email: 'issue57@example.com',
    updatedAt: now - 5000,
    lsUpdatedAt: now - 5000,
    modelPools: {
      claudeopus55: '3p',
      claudeopus55high: 'gemini',
      gemini4neon: 'gemini'
    },
    shortTerm: { gemini: { remaining_percentage: 75 } }
  }), 'utf8');

  const res = await collectLsTelemetryAsync({
    homeDir,
    pluginDataDir,
    conversationId: 'conv-issue57-offline',
    env: {}
  });
  assert.equal(res.telemetryStatus.source, 'plugin_cache');
  assert.equal(res.cache.shortTerm.gemini.remaining_percentage, 90);
  assert.equal(res.cache.modelPools.claudeopus55, '3p');
  assert.equal(res.cache.modelPools.gemini4neon, 'gemini');
  assert.equal(res.cache.modelPools.claudeopus55high, undefined);
});

test('collectLsTelemetryAsync offline fallback sanitizes mixed, all-poisoned, different-account, and single-cache modelPools', async t => {
  resetLsTelemetryMemoryCache();
  const now = Date.now();

  // 1. Mixed valid + poisoned primary.modelPools (with existing modelLimits -> early return branch)
  {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-offline-mix-'));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const pluginDataDir = path.join(homeDir, 'plugin_data');
    const tmpDir = path.join(homeDir, '.gemini', 'tmp');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now,
      lsUpdatedAt: now,
      modelLimits: { claudeopus55: { limit: 256000 } },
      modelPools: { claudeopus55: '3p', claudeopus55high: 'gemini' },
      shortTerm: { gemini: { remaining_percentage: 90 } }
    }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now - 5000,
      lsUpdatedAt: now - 5000,
      modelLimits: { gemini4neon: { limit: 512000 } },
      modelPools: { gemini4neon: 'gemini' }
    }), 'utf8');

    const res = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
    assert.equal(res.telemetryStatus.source, 'plugin_cache');
    assert.deepEqual(res.cache.modelPools, { claudeopus55: '3p' });
  }

  // 2. Mixed valid + poisoned primary.modelPools when backfilling modelLimits from secondary
  {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-offline-mix-limits-'));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const pluginDataDir = path.join(homeDir, 'plugin_data');
    const tmpDir = path.join(homeDir, '.gemini', 'tmp');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now,
      lsUpdatedAt: now,
      modelLimits: {},
      modelPools: { claudeopus55: '3p', claudeopus55high: 'gemini' },
      shortTerm: { gemini: { remaining_percentage: 92 } }
    }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now - 5000,
      lsUpdatedAt: now - 5000,
      modelLimits: { claudeopus55: { limit: 256000 } },
      modelLimitsUpdatedAt: now - 5000,
      modelPools: { gemini4neon: 'gemini' }
    }), 'utf8');

    const res = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
    assert.equal(res.telemetryStatus.source, 'plugin_cache');
    assert.equal(res.cache.modelLimits.claudeopus55.limit, 256000);
    assert.deepEqual(res.cache.modelPools, { claudeopus55: '3p' });
  }

  // 3. All-poisoned primary.modelPools when secondary lacks modelPools
  {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-offline-allpoison-'));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const pluginDataDir = path.join(homeDir, 'plugin_data');
    const tmpDir = path.join(homeDir, '.gemini', 'tmp');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now,
      lsUpdatedAt: now,
      modelPools: { claudeopus55high: 'gemini', gemini4neonhigh: '3p' },
      shortTerm: { gemini: { remaining_percentage: 88 } }
    }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now - 5000,
      lsUpdatedAt: now - 5000,
      modelLimits: { claudeopus55: { limit: 256000 } }
    }), 'utf8');

    const res = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
    assert.equal(res.telemetryStatus.source, 'plugin_cache');
    assert.deepEqual(res.cache.modelPools, {});
    assert.equal(res.cache.modelLimits.claudeopus55.limit, 256000);
  }

  // 4. All-poisoned primary.modelPools when secondary belongs to a different account
  {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-offline-diffacct-'));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const pluginDataDir = path.join(homeDir, 'plugin_data');
    const tmpDir = path.join(homeDir, '.gemini', 'tmp');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
      email: 'accountA@example.com',
      updatedAt: now,
      lsUpdatedAt: now,
      modelPools: { claudeopus55high: 'gemini' },
      shortTerm: { gemini: { remaining_percentage: 85 } }
    }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
      email: 'accountB@example.com',
      updatedAt: now - 5000,
      lsUpdatedAt: now - 5000,
      modelPools: { claudeopus55: '3p' },
      modelLimits: { claudeopus55: { limit: 256000 } }
    }), 'utf8');

    const res = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
    assert.equal(res.telemetryStatus.source, 'plugin_cache');
    assert.equal(res.cache.email, 'accountA@example.com');
    assert.deepEqual(res.cache.modelPools, {});
    assert.equal(res.cache.modelLimits, undefined);
  }

  // 5. Single-cache offline fallback: pluginCache only
  {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-offline-pluginonly-'));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const pluginDataDir = path.join(homeDir, 'plugin_data');
    fs.mkdirSync(pluginDataDir, { recursive: true });

    fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now,
      lsUpdatedAt: now,
      modelPools: { claudeopus55: '3p', claudeopus55high: 'gemini', gemini4neonhigh: '3p' }
    }), 'utf8');

    const res = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
    assert.equal(res.telemetryStatus.source, 'plugin_cache');
    assert.deepEqual(res.cache.modelPools, { claudeopus55: '3p' });
  }

  // 6. Single-cache offline fallback: cliCache only
  {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-offline-clionly-'));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const pluginDataDir = path.join(homeDir, 'plugin_data');
    const tmpDir = path.join(homeDir, '.gemini', 'tmp');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now,
      lsUpdatedAt: now,
      modelPools: { gemini4neon: 'gemini', claudeopus55high: 'gemini' }
    }), 'utf8');

    const res = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
    assert.equal(res.telemetryStatus.source, 'cli_cache');
    assert.deepEqual(res.cache.modelPools, { gemini4neon: 'gemini' });
  }

  // 7. Offline fallback sanitizes placeholder key cross-brand pollution via same-account secondary modelLimits & backfills clean secondary pools
  {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-offline-placeholder-'));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const pluginDataDir = path.join(homeDir, 'plugin_data');
    const tmpDir = path.join(homeDir, '.gemini', 'tmp');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    fs.writeFileSync(path.join(pluginDataDir, 'quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now,
      lsUpdatedAt: now,
      modelLimits: {},
      modelPools: { modelplaceholderm26: 'gemini' }
    }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'real_quota_cache.json'), JSON.stringify({
      email: 'user@example.com',
      updatedAt: now - 5000,
      lsUpdatedAt: now - 5000,
      modelLimits: {
        modelplaceholderm26: { displayName: 'Claude Opus 5.5 (High)', slug: 'claude-opus-5-5-high', limit: 200000 }
      },
      modelPools: { claudeopus55: '3p', modelplaceholderm26: 'gemini' }
    }), 'utf8');

    const res = await collectLsTelemetryAsync({ homeDir, pluginDataDir, env: {} });
    assert.equal(res.telemetryStatus.source, 'plugin_cache');
    assert.deepEqual(res.cache.modelPools, { claudeopus55: '3p' });
    assert.equal(res.cache.modelLimits.modelplaceholderm26.limit, 200000);
  }
});

test('collectLsTelemetryAsync sanitizes liveData modelPools on cold start when prev cache is absent', async t => {
  resetLsTelemetryMemoryCache();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-coldstart-sanitize-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const pluginDataDir = path.join(homeDir, 'plugin_data');
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const same5hReset = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  const thirdParty5hReset = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
      res.end(JSON.stringify({
        userStatus: {
          email: 'coldstart@example.com',
          userTier: { name: 'Pro' },
          cascadeModelConfigData: {
            clientModelConfigs: [
              { label: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 0.85, resetTime: thirdParty5hReset } }
            ]
          }
        }
      }));
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetAvailableModels') {
      res.end(JSON.stringify({
        response: {
          models: {
            'claude-opus-5-5-high': {
              displayName: 'Claude Opus 5.5 (High)',
              maxTokens: 200000,
              model: 'MODEL_PLACEHOLDER_M26'
            }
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
            description: 'Models within this group: Gemini 4 Neon, Claude Opus 5.5 (High)',
            models: ['MODEL_PLACEHOLDER_M26'],
            buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: same5hReset }]
          },
          {
            displayName: 'Claude Models',
            description: 'Models within this group: Claude Opus 5.5, Gemini 4 Hydrogen',
            buckets: [{ bucketId: '3p-5h', window: '5h', remainingFraction: 0.85, resetTime: thirdParty5hReset }]
          }
        ]
      }));
      return;
    }
    res.end(JSON.stringify({}));
  });

  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // Cold start with pluginDataDir (no existing quota_cache.json): strips polluted gemini entries + placeholder via modelLimits and allows valid 3p inference
  const resWithDisk = await collectLsTelemetryAsync({
    homeDir,
    pluginDataDir,
    conversationId: 'conv-coldstart-1',
    env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-cold' },
    requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] })
  });
  assert.equal(resWithDisk.telemetryStatus.source, 'live');
  assert.deepEqual(resWithDisk.cache.modelPools, { gemini4neon: 'gemini', claudeopus55: '3p', claudeopus55high: '3p' });
  const persisted = JSON.parse(fs.readFileSync(path.join(pluginDataDir, 'quota_cache.json'), 'utf8'));
  assert.deepEqual(persisted.modelPools, { gemini4neon: 'gemini', claudeopus55: '3p', claudeopus55high: '3p' });

  // Cold start without pluginDataDir (in-memory only)
  const resInMemory = await collectLsTelemetryAsync({
    homeDir,
    conversationId: 'conv-coldstart-2',
    env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-cold' },
    requestTrajectoryGeneratorMetadataFn: async () => ({ generatorMetadata: [] })
  });
  assert.equal(resInMemory.telemetryStatus.source, 'live');
  assert.deepEqual(resInMemory.cache.modelPools, { gemini4neon: 'gemini', claudeopus55: '3p', claudeopus55high: '3p' });
});
