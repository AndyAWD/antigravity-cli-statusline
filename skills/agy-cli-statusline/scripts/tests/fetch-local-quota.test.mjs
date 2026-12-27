import { parseWeeklyBuckets, parseShortTermBuckets, mergeQuotaBuckets, formatResetTime } from '../fetch-local-quota.mjs';
import { hasQuotaWindowBackwardJump, inferModelPoolsFromModels, parseMetaQuota, parseModelPools, sanitizeModelPools } from '../lib/collectors/quota.mjs';
import { extractDetailedRuntimeContext, mergeQuotaCacheSnapshots, mergeRuntimeTelemetry, parseUserStatusModels, requestConversation } from '../lib/collectors/ls-rpc.mjs';
import { isDifferentAccount, normalizeAccountEmail } from '../lib/core/normalize.mjs';
import assert from 'assert';

console.log("=== Running tests/fetch-local-quota.test.mjs (R0) ===");

// R0: endpoint shape -> cache shape (data-layer, pure)
// Test justification: This test verifies that parseWeeklyBuckets and parseShortTermBuckets properly filter RetrieveUserQuotaSummary response to select 'weekly' and '5h' short-term buckets.
function testParseWeeklyBucketsUnwrapped() {
  console.log("Testing unwrapped mock response format...");
  const mockResponse = {
    groups: [
      {
        buckets: [
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            remaining: 0.9007,
            reset: '2026-07-05T03:22:46Z'
          }
        ]
      }
    ]
  };

  const parsed = parseWeeklyBuckets(mockResponse);
  assert.ok(parsed.gemini, "gemini pool should exist");
  assert.strictEqual(parsed.gemini.remaining_percentage, 90.07);
  assert.strictEqual(parsed.gemini.reset_time, '2026-07-05T03:22:46Z');

  const durationRegex = /^(now|\d+m|\d+h( \d+m)?|\d+d( \d+h)?)$/;
  assert.ok(durationRegex.test(parsed.gemini.refreshes_in), `gemini refreshes_in format invalid: ${parsed.gemini.refreshes_in}`);
  console.log("✅ Unwrapped format verification passed.");
}

function testParseWeeklyBucketsWrappedAndCamelCase() {
  console.log("Testing wrapped and camelCase mock response format...");
  const mockResponse = {
    response: {
      groups: [
        {
          buckets: [
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: 0.8790675,
              resetTime: '2026-07-05T03:22:46Z'
            },
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: 0.318,
              resetTime: '2026-07-05T05:00:00Z'
            },
            {
              bucketId: '3p-weekly',
              window: 'weekly',
              remainingFraction: 1.0,
              resetTime: '2026-07-07T08:18:13Z'
            }
          ]
        }
      ]
    }
  };

  const parsedWeekly = parseWeeklyBuckets(mockResponse);
  assert.ok(parsedWeekly.gemini, "gemini pool should exist");
  assert.ok(parsedWeekly['3p'], "3p pool should exist");
  assert.strictEqual(parsedWeekly.gemini.remaining_percentage, 87.90675);
  assert.strictEqual(parsedWeekly.gemini.reset_time, '2026-07-05T03:22:46Z');

  const parsedShortTerm = parseShortTermBuckets(mockResponse);
  assert.ok(parsedShortTerm.gemini, "gemini shortTerm pool should exist");
  assert.strictEqual(parsedShortTerm.gemini.remaining_percentage, 31.8);
  assert.strictEqual(parsedShortTerm.gemini.reset_time, '2026-07-05T05:00:00Z');

  const durationRegex = /^(now|\d+m|\d+h( \d+m)?|\d+d( \d+h)?)$/;
  assert.ok(durationRegex.test(parsedWeekly.gemini.refreshes_in), `gemini refreshes_in format invalid: ${parsedWeekly.gemini.refreshes_in}`);
  assert.ok(durationRegex.test(parsedWeekly['3p'].refreshes_in), `3p refreshes_in format invalid: ${parsedWeekly['3p'].refreshes_in}`);
  console.log("✅ Wrapped + CamelCase format verification passed.");
}

import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path, { join } from 'path';
import {
  requestUserStatus,
  requestQuotaSummary,
  requestAvailableModels,
  requestTrajectoryGeneratorMetadata,
  parseModelLimits,
  extractRuntimeGeneratorContext,
  persistRuntimeContextToCtxFile,
  fetchLiveQuotaCache
} from '../fetch-local-quota.mjs';

async function testHttpEndpointAndEnvDiscovery() {
  console.log("Testing HTTP endpoint and ANTIGRAVITY_LS_ADDRESS discovery...");
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      const csrf = req.headers['x-codeium-csrf-token'];
      if (csrf !== 'test-token-123') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          userStatus: {
            email: 'test@example.com',
            userTier: { name: 'Pro' },
            cascadeModelConfigData: {
              clientModelConfigs: [
                {
                  label: 'Gemini 3.5 Flash',
                  quotaInfo: { remainingFraction: 0.85, resetTime: '2026-07-05T03:22:46Z' }
                }
              ]
            }
          }
        }));
      } else if (req.url === '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          groups: [
            {
              buckets: [
                { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: '2026-07-05T03:22:46Z' }
              ]
            }
          ]
        }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const tempHome = fs.mkdtempSync(join(os.tmpdir(), 'fetch-quota-env-'));

  try {
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;

    // 1. Direct requestUserStatus test over HTTP (with preferHttps=false fast path)
    const statusFast = await requestUserStatus(port, 'test-token-123', '127.0.0.1', false);
    assert.strictEqual(statusFast.userStatus.email, 'test@example.com');

    // 2. Direct requestUserStatus test with preferHttps=true (fallback from HTTPS to HTTP)
    const statusFallback = await requestUserStatus(port, 'test-token-123', '127.0.0.1', true);
    assert.strictEqual(statusFallback.userStatus.email, 'test@example.com');

    // 3. Direct requestQuotaSummary test over HTTP
    const summary = await requestQuotaSummary(port, 'test-token-123', '127.0.0.1', false);
    assert.ok(summary.groups.length > 0);

    // 4. fetchLiveQuotaCache via ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-token-123';

    const cache = await fetchLiveQuotaCache();
    assert.ok(cache, "Cache should be generated from env LS address");
    assert.strictEqual(cache.email, 'test@example.com');
    assert.strictEqual(cache.planTier, 'Pro');
    assert.ok(cache.weekly.gemini);
    assert.strictEqual(cache.weekly.gemini.remaining_percentage, 90);

    // 5. fetchLiveQuotaCache recovery when env vars are absent (via ENV_CACHE_FILE)
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    const cacheRecovered = await fetchLiveQuotaCache();
    assert.ok(cacheRecovered, "Cache should be generated from persisted env file");
    assert.strictEqual(cacheRecovered.email, 'test@example.com');

    // 6. Invalidation of dead session ENV_CACHE_FILE
    const envCachePath = join(os.homedir(), '.gemini', 'tmp', 'antigravity_ls_env.json');
    fs.writeFileSync(envCachePath, JSON.stringify({
      ls_address: '127.0.0.1:1', // deliberately dead port
      csrf_token: 'dead-token-123'
    }), 'utf8');

    await fetchLiveQuotaCache();
    assert.strictEqual(fs.existsSync(envCachePath), false, "Dead ENV_CACHE_FILE should be unlinked on connection failure");
  } catch (err) {
    if (err.code === 'EPERM' || err.message?.includes('EPERM')) {
      console.log("⚠️ Sandbox network restriction detected (EPERM). Local loopback test skipped in sandbox.");
      return;
    }
    throw err;
  } finally {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;

    if (origLs !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = origLs;
    else delete process.env.ANTIGRAVITY_LS_ADDRESS;

    if (origToken !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = origToken;
    else delete process.env.ANTIGRAVITY_CSRF_TOKEN;

    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch (_) {}
    await new Promise(resolve => server.close(resolve));
  }
}

function testMergeQuotaBuckets() {
  console.log("Testing mergeQuotaBuckets preservation and anti-jitter...");
  const now = Date.now();

  // 1. Missing incoming pools (e.g. summaryResponse failed or omitted Argon) must keep base pools
  const prevWeekly = {
    gemini: { remaining_percentage: 92, reset_time: new Date(now + 400000000).toISOString() },
    'gemini-argon-wtu': { remaining_percentage: 8.9, reset_time: new Date(now + 400000000).toISOString() }
  };
  const emptyIncoming = {};
  const preserved = mergeQuotaBuckets(prevWeekly, emptyIncoming);
  assert.strictEqual(preserved.gemini.remaining_percentage, 92);
  assert.strictEqual(preserved['gemini-argon-wtu'].remaining_percentage, 8.9, "gemini-argon-wtu must be preserved when incoming is empty");

  // 2. Same window with 6-minute dialogue drift: lower percentage must win (NOT jump to 100%)
  const baseShort = {
    gemini: { remaining_percentage: 99, reset_time: new Date(now + 17100 * 1000).toISOString() }
  };
  const staleIncoming6MinDrift = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + (17100 + 360) * 1000).toISOString() }
  };
  const lowerWon = mergeQuotaBuckets(baseShort, staleIncoming6MinDrift);
  assert.strictEqual(lowerWon.gemini.remaining_percentage, 99, "Lower percentage must win across 6-min dialogue drift in 5h window");

  // 3. Weekly quota with 10-minute drift: must stay at 93%, NOT jump to 100%
  const baseWeekly = {
    gemini: { remaining_percentage: 93, reset_time: new Date(now + 500000 * 1000).toISOString() },
    'gemini-argon-wtu': { remaining_percentage: 8.9, reset_time: new Date(now + 400000 * 1000).toISOString() }
  };
  const staleIncomingWeeklyDrift = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + (500000 + 600) * 1000).toISOString() },
    'gemini-argon-wtu': { remaining_percentage: 100, reset_time: new Date(now + (400000 + 600) * 1000).toISOString() }
  };
  const weeklyWon = mergeQuotaBuckets(baseWeekly, staleIncomingWeeklyDrift);
  assert.strictEqual(weeklyWon.gemini.remaining_percentage, 93, "Weekly quota must remain 93% despite 10m drift");
  assert.strictEqual(weeklyWon['gemini-argon-wtu'].remaining_percentage, 8.9, "Argon quota must remain 8.9% despite 10m drift");

  // 4. Expired existing window: incoming 100% must win immediately (NOT stuck at lower percentage)
  const expiredShort = {
    gemini: { remaining_percentage: 12, reset_time: new Date(now - 60000).toISOString() }
  };
  const freshResetIncoming = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + 18000 * 1000).toISOString() }
  };
  const resetWon = mergeQuotaBuckets(expiredShort, freshResetIncoming);
  assert.strictEqual(resetWon.gemini.remaining_percentage, 100, "Fresh quota must supersede expired existing quota window");

  // 5. Expired existing window with missing reset_time on incoming: 100% must still win
  const freshResetNoTimestamp = {
    gemini: { remaining_percentage: 100 }
  };
  const resetNoTsWon = mergeQuotaBuckets(expiredShort, freshResetNoTimestamp);
  assert.strictEqual(resetNoTsWon.gemini.remaining_percentage, 100, "Fresh quota without timestamp must supersede expired existing quota");

  // 6. Genuinely new reset window in the future (>30m advance): incoming 100% wins
  const previousWindow = {
    gemini: { remaining_percentage: 45, reset_time: new Date(now + 3600 * 1000).toISOString() }
  };
  const newFutureWindow = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + (3600 + 18000) * 1000).toISOString() }
  };
  const newWindowWon = mergeQuotaBuckets(previousWindow, newFutureWindow);
  assert.strictEqual(newWindowWon.gemini.remaining_percentage, 100, "New future window must supersede previous window");

  // 7. 40-minute ultra-long dialogue drift (2400 seconds) in 5h quota: must stay at 99%, NOT jump back to 100%
  const baseShort40Min = {
    gemini: { remaining_percentage: 99, reset_time: new Date(now + 17100 * 1000).toISOString(), refreshes_in: "4h 45m" }
  };
  const incomingDrifted40Min = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + (17100 + 2400) * 1000).toISOString(), refreshes_in: "5h 25m" }
  };
  const drift40MinWon = mergeQuotaBuckets(baseShort40Min, incomingDrifted40Min, true);
  assert.strictEqual(drift40MinWon.gemini.remaining_percentage, 99, "Lower percentage must win across 40-minute dialogue drift in 5h window (threshold=2h)");

  // 8. Genuinely new window (>2 hours advance, e.g. 2.5 hours): incoming 100% wins
  const incomingNewWindow2h5 = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + (17100 + 9000) * 1000).toISOString() }
  };
  const newWindow2h5Won = mergeQuotaBuckets(baseShort40Min, incomingNewWindow2h5, true);
  assert.strictEqual(newWindow2h5Won.gemini.remaining_percentage, 100, "Genuine new cycle (>2h advance) must supersede previous window");

  // 9. Dynamic countdown recalculation: refreshes_in dynamically recalculated from reset_time
  const targetResetTime1h = new Date(now + 3600 * 1000).toISOString();
  const staleCountdownEntry = {
    gemini: { remaining_percentage: 97, reset_time: targetResetTime1h, refreshes_in: "4h 59m" }
  };
  const dynamicCountdownMerged = mergeQuotaBuckets(staleCountdownEntry, { gemini: { remaining_percentage: 100, reset_time: targetResetTime1h } }, true);
  assert.strictEqual(dynamicCountdownMerged.gemini.remaining_percentage, 97);
  assert.strictEqual(dynamicCountdownMerged.gemini.refreshes_in, "1h", "refreshes_in must be dynamically recalculated to '1h'");

  // 10. formatResetTime defensive checks for empty / null / boolean / array / invalid strings
  assert.strictEqual(formatResetTime(''), '');
  assert.strictEqual(formatResetTime(null), '');
  assert.strictEqual(formatResetTime(undefined), '');
  assert.strictEqual(formatResetTime(true), '');
  assert.strictEqual(formatResetTime(false), '');
  assert.strictEqual(formatResetTime([]), '');
  assert.strictEqual(formatResetTime('invalid-date-string'), '');

  // 11. Gemini weekly quota with pool name 'gemini' (suffix -weekly stripped): 3-hour drift must NOT jump to 100%
  const baseGeminiWeekly = {
    gemini: { remaining_percentage: 93, reset_time: new Date(now + 500000 * 1000).toISOString(), window: 'weekly' }
  };
  const driftedGeminiWeekly3h = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + (500000 + 10800) * 1000).toISOString(), window: 'weekly' }
  };
  const geminiWeeklyDriftRes = mergeQuotaBuckets(baseGeminiWeekly, driftedGeminiWeekly3h, true);
  assert.strictEqual(geminiWeeklyDriftRes.gemini.remaining_percentage, 93, "Gemini weekly quota must use 24h threshold and stay at 93% after 3h drift");

  // 12. Genuinely new weekly window (>24h advance) supersedes old window with 100%
  const newWeeklyWindow26h = {
    gemini: { remaining_percentage: 100, reset_time: new Date(now + (500000 + 26 * 3600) * 1000).toISOString(), window: 'weekly' }
  };
  const newWeeklyWon = mergeQuotaBuckets(baseGeminiWeekly, newWeeklyWindow26h, true);
  assert.strictEqual(newWeeklyWon.gemini.remaining_percentage, 100, "Genuine new weekly cycle (>24h advance) must supersede previous window");

  console.log("✅ mergeQuotaBuckets preservation and anti-jitter tests passed.");
}

function testParseModelLimitsAndGeneratorContext() {
  console.log("Testing parseModelLimits and extractRuntimeGeneratorContext...");
  const mockGam = {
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
        'gemini-4-carbon-disabled': {
          displayName: 'Gemini 4 Carbon',
          maxTokens: 1048576,
          model: 'MODEL_PLACEHOLDER_M670',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
              }
            }
          }
        },
        'gemini-4-hydrogen-high': {
          displayName: 'Gemini 4 Hydrogen (High)',
          maxTokens: 1048576,
          model: 'MODEL_PLACEHOLDER_M525',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
              }
            }
          }
        },
        'gemini-4-hydrogen-tiered-high': {
          displayName: 'Gemini 4 Hydrogen (High)',
          maxTokens: 1048576,
          model: 'MODEL_PLACEHOLDER_M530',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
              }
            }
          }
        },
        'gemini-3.8-flash-high': {
          displayName: 'Gemini 3.8 Flash (High)',
          maxTokens: 1048576,
          model: 'MODEL_PLACEHOLDER_M318',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '256000', enabled: true })
              }
            }
          }
        },
        'gemini-3.8-flash-tiered': {
          maxTokens: 1048576,
          model: 'MODEL_PLACEHOLDER_M322',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '256000', enabled: true })
              }
            }
          }
        },
        'gemini-2.5-flash': {
          displayName: 'Gemini 3.5 Flash Lite',
          maxTokens: 1048576,
          model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '128000', enabled: true })
              }
            }
          }
        },
        'gemini-3.5-flash-lite': {
          displayName: 'Gemini 3.5 Flash Lite',
          maxTokens: 1048576,
          model: 'MODEL_PLACEHOLDER_M198',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '128000', enabled: true })
              }
            }
          }
        },
        'gemini-pro-orchestrator-g1-pro': {
          displayName: 'Orchestrator (Argon)',
          maxTokens: 1048576,
          model: 'MODEL_PLACEHOLDER_M668',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
              }
            }
          }
        },
        'gpt-oss-120b-medium': {
          displayName: 'GPT-OSS 120B (Medium)',
          maxTokens: 131072,
          model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '80000', enabled: true })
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
              },
              'CASCADE_USE_EXPERIMENT_CHECKPOINTER/claude-1m_840k': {
                stringValue: JSON.stringify({ max_token_limit: '840000', enabled: true })
              }
            }
          }
        },
        'collision-a': {
          displayName: 'Shared Label',
          maxTokens: 1048576,
          model: 'MODEL_COLLISION_A',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '128000', enabled: true })
              }
            }
          }
        },
        'collision-b': {
          displayName: 'Shared Label',
          maxTokens: 1048576,
          model: 'MODEL_COLLISION_B',
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
              }
            }
          }
        }
      }
    }
  };

  const limits = parseModelLimits(mockGam);
  assert.strictEqual(limits['gemini4argonmedium']?.limit, 512000);
  assert.strictEqual(limits['gemini4carbon']?.limit, 512000);
  assert.strictEqual(limits['gemini4hydrogenhigh']?.limit, 512000);
  assert.strictEqual(limits['gemini4hydrogentieredhigh']?.limit, 512000);
  assert.strictEqual(limits['gemini38flashhigh']?.limit, 256000);
  assert.strictEqual(limits['gemini38flashtiered']?.limit, 256000);
  assert.strictEqual(limits['modelplaceholderm322']?.limit, 256000);
  assert.strictEqual(limits['gemini35flashlite']?.limit, 128000);
  assert.strictEqual(limits['orchestratorargon']?.limit, 512000);
  assert.strictEqual(limits['geminiproorchestratorg1pro']?.limit, 512000);
  assert.strictEqual(limits['gptoss120bmedium']?.limit, 80000);
  assert.strictEqual(limits['gptoss120bmedium']?.maxTokens, 131072);
  assert.strictEqual(limits['claudeopus55medium']?.limit, 256000);
  assert.strictEqual(limits['sharedlabel']?.ambiguous, true, "Conflicting displayName limits must be marked ambiguous");
  assert.strictEqual(limits['collisiona']?.limit, 128000, "Primary slug key must remain unambiguous");
  assert.strictEqual(limits['collisionb']?.limit, 512000, "Primary slug key must remain unambiguous");

  const emptyCtx = extractRuntimeGeneratorContext({});
  assert.strictEqual(emptyCtx.maxContextTokens, 0);
  assert.strictEqual(emptyCtx.count, 0);

  const populatedCtx = extractRuntimeGeneratorContext({
    generatorMetadata: [
      { chatModel: { model: 'MODEL_A', modelDisplayName: 'Old Model', chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 256000 } } } },
      { chatModel: { model: 'MODEL_PLACEHOLDER_M401', modelDisplayName: 'Claude Opus 5.5 (Medium)', chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 840000 } } } }
    ]
  });
  assert.strictEqual(populatedCtx.maxContextTokens, 840000);
  assert.strictEqual(populatedCtx.modelDisplayName, 'Claude Opus 5.5 (Medium)');
  assert.strictEqual(populatedCtx.model, 'MODEL_PLACEHOLDER_M401');
  assert.strictEqual(populatedCtx.count, 2);

  // Verify extractDetailedRuntimeContext cacheCreationTokens / cacheWriteTokens & persistRuntimeContextToCtxFile runtime_usage
  const detailedCreation = extractDetailedRuntimeContext({
    generatorMetadata: [
      {
        chatModel: {
          model: 'MODEL_PLACEHOLDER_M401',
          modelDisplayName: 'Claude Opus 5.5 (Medium)',
          usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 800, cacheCreationTokens: 100 }
        }
      }
    ]
  });
  assert.deepStrictEqual(detailedCreation.usage, {
    inputTokens: 100,
    outputTokens: 25,
    thinkingOutputTokens: 0,
    responseOutputTokens: 0,
    cacheReadTokens: 800,
    cacheCreationTokens: 100
  });

  const detailedWriteAlias = extractDetailedRuntimeContext({
    generatorMetadata: [
      {
        chatModel: {
          model: 'MODEL_PLACEHOLDER_M401',
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 250 }
        }
      }
    ]
  });
  assert.strictEqual(detailedWriteAlias.usage.cacheCreationTokens, 250, 'hasPositiveUsage must treat cacheWriteTokens > 0 as valid positive usage');

  // Regression: output-only trailing chatModel step must NOT override earlier prompt/cache usage in extractDetailedRuntimeContext or mergeRuntimeTelemetry
  const detailedMixed = extractDetailedRuntimeContext({
    generatorMetadata: [
      {
        chatModel: {
          model: 'MODEL_PLACEHOLDER_M401',
          modelDisplayName: 'Claude Opus 5.5 (Medium)',
          usage: { inputTokens: 120, outputTokens: 10, cacheReadTokens: 880, cacheCreationTokens: 0 }
        }
      },
      {
        chatModel: {
          usage: { inputTokens: 0, outputTokens: 45, cacheReadTokens: 0, cacheCreationTokens: 0 }
        }
      }
    ]
  });
  assert.strictEqual(detailedMixed.usage.cacheReadTokens, 880, 'extractDetailedRuntimeContext must prefer earlier prompt/cache usage over output-only trailing step');
  assert.strictEqual(detailedMixed.usage.inputTokens, 120);

  const mergedOutOnly = mergeRuntimeTelemetry(
    { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheCreationTokens: 0 } },
    { usage: { inputTokens: 0, outputTokens: 55, cacheReadTokens: 0, cacheCreationTokens: 0 } }
  );
  assert.strictEqual(mergedOutOnly.usage.cacheReadTokens, 900, 'mergeRuntimeTelemetry must not overwrite prompt/cache usage with output-only usage');

  const tmpCtxDir = fs.mkdtempSync(join(os.tmpdir(), 'fetch-quota-ctx-'));
  try {
    const tmpCtxPath = join(tmpCtxDir, 'ctx_unit.json');
    fs.writeFileSync(tmpCtxPath, JSON.stringify({ total_input_tokens: 9999 }), 'utf8');
    persistRuntimeContextToCtxFile(tmpCtxPath, {
      maxContextTokens: 840000,
      model: 'MODEL_PLACEHOLDER_M401',
      modelDisplayName: 'Claude Opus 5.5 (Medium)',
      nextOffset: 12,
      usage: detailedCreation.usage
    });
    const persisted = JSON.parse(fs.readFileSync(tmpCtxPath, 'utf8'));
    assert.strictEqual(persisted.total_input_tokens, 9999);
    assert.deepStrictEqual(persisted.runtime_usage, detailedCreation.usage);
    assert.ok(typeof persisted.runtime_usage_updated_at === 'number' && persisted.runtime_usage_updated_at > 0);

    // Regression: identical runtime_usage must NOT bump runtime_usage_updated_at or rewrite file
    const firstTs = persisted.runtime_usage_updated_at;
    fs.writeFileSync(tmpCtxPath, JSON.stringify({ ...persisted, runtime_usage_updated_at: firstTs - 60000 }), 'utf8');
    persistRuntimeContextToCtxFile(tmpCtxPath, {
      maxContextTokens: 840000,
      model: 'MODEL_PLACEHOLDER_M401',
      modelDisplayName: 'Claude Opus 5.5 (Medium)',
      nextOffset: 12,
      usage: detailedCreation.usage
    });
    const afterIdentical = JSON.parse(fs.readFileSync(tmpCtxPath, 'utf8'));
    assert.strictEqual(afterIdentical.runtime_usage_updated_at, firstTs - 60000, 'Identical runtime_usage must not bump runtime_usage_updated_at');

    // Output-only usage alone must NOT overwrite existing runtime_usage
    persistRuntimeContextToCtxFile(tmpCtxPath, {
      usage: { inputTokens: 0, outputTokens: 80, cacheReadTokens: 0, cacheCreationTokens: 0 }
    });
    const afterOutOnly = JSON.parse(fs.readFileSync(tmpCtxPath, 'utf8'));
    assert.deepStrictEqual(afterOutOnly.runtime_usage, detailedCreation.usage);

    // Snake_case usage (including cache_write_tokens) must be normalized via normalizeRawUsageFields
    const tmpSnakePath = join(tmpCtxDir, 'ctx_snake.json');
    persistRuntimeContextToCtxFile(tmpSnakePath, {
      usage: {
        input_tokens: 150,
        output_tokens: 30,
        thinking_output_tokens: 10,
        response_output_tokens: 20,
        cache_read_tokens: 750,
        cache_write_tokens: 100
      }
    });
    const persistedSnake = JSON.parse(fs.readFileSync(tmpSnakePath, 'utf8'));
    assert.deepStrictEqual(persistedSnake.runtime_usage, {
      inputTokens: 150,
      outputTokens: 30,
      thinkingOutputTokens: 10,
      responseOutputTokens: 20,
      cacheReadTokens: 750,
      cacheCreationTokens: 100
    });

    // Cumulative usage fields persistence & monotonic preservation
    const cumCtxPath = join(tmpCtxDir, 'ctx_cumulative.json');
    persistRuntimeContextToCtxFile(cumCtxPath, {
      nextOffset: 4,
      settledCount: 3,
      settledCumulativeUsage: {
        inputTokens: 300,
        outputTokens: 45,
        thinkingOutputTokens: 15,
        responseOutputTokens: 30,
        cacheReadTokens: 2700,
        cacheCreationTokens: 0,
        turnCount: 3
      },
      cumulativeUsage: {
        inputTokens: 400,
        outputTokens: 60,
        thinkingOutputTokens: 20,
        responseOutputTokens: 40,
        cacheReadTokens: 3600,
        cacheCreationTokens: 0,
        turnCount: 4
      }
    });
    const persistedCum = JSON.parse(fs.readFileSync(cumCtxPath, 'utf8'));
    assert.strictEqual(persistedCum.runtime_cumulative_settled_count, 3);
    assert.strictEqual(persistedCum.runtime_cumulative_settled_usage?.turnCount, 3);
    assert.strictEqual(persistedCum.runtime_cumulative_usage?.cacheReadTokens, 3600);
    assert.strictEqual(persistedCum.runtime_cumulative_usage?.turnCount, 4);

    // Smaller cumulativeUsage must NOT overwrite larger persisted cumulativeUsage
    persistRuntimeContextToCtxFile(cumCtxPath, {
      nextOffset: 2,
      settledCount: 1,
      settledCumulativeUsage: { inputTokens: 100, cacheReadTokens: 100, cacheCreationTokens: 0, turnCount: 1 },
      cumulativeUsage: { inputTokens: 200, cacheReadTokens: 200, cacheCreationTokens: 0, turnCount: 2 }
    });
    const preservedCum = JSON.parse(fs.readFileSync(cumCtxPath, 'utf8'));
    assert.strictEqual(preservedCum.runtime_cumulative_settled_count, 3);
    assert.strictEqual(preservedCum.runtime_cumulative_usage?.cacheReadTokens, 3600);
    assert.strictEqual(preservedCum.runtime_cumulative_usage?.turnCount, 4);

    // CamelCase cacheReadInputTokens / cacheCreationInputTokens + usageEventTimestampMs (ISO & protobuf) + stale event_at cleanup
    const detailedCamelAndTs = extractDetailedRuntimeContext({
      generatorMetadata: [
        {
          chatModel: {
            model: 'MODEL_PLACEHOLDER_M401',
            chatStartMetadata: { createdAt: { seconds: 1765000000, nanos: 250000000 } },
            usage: { inputTokens: 80, cacheReadInputTokens: 720, cacheCreationInputTokens: 200, outputTokens: 15 }
          }
        }
      ]
    });
    assert.strictEqual(detailedCamelAndTs.usage.cacheReadTokens, 720);
    assert.strictEqual(detailedCamelAndTs.usage.cacheCreationTokens, 200);
    assert.strictEqual(detailedCamelAndTs.usageEventTimestampMs, 1765000000250);

    const detailedIsoTs = extractDetailedRuntimeContext({
      generatorMetadata: [
        {
          createdAt: '2026-12-06T10:00:00.500Z',
          chatModel: {
            usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 }
          }
        }
      ]
    });
    assert.strictEqual(detailedIsoTs.usageEventTimestampMs, Date.parse('2026-12-06T10:00:00.500Z'));

    const tmpEventPath = join(tmpCtxDir, 'ctx_event.json');
    persistRuntimeContextToCtxFile(tmpEventPath, {
      usage: detailedCamelAndTs.usage,
      usageEventTimestampMs: detailedCamelAndTs.usageEventTimestampMs
    });
    const persistedEvt1 = JSON.parse(fs.readFileSync(tmpEventPath, 'utf8'));
    assert.strictEqual(persistedEvt1.runtime_usage_event_at, 1765000000250);

    // New usage without usageEventTimestampMs must delete stale runtime_usage_event_at
    persistRuntimeContextToCtxFile(tmpEventPath, {
      usage: { inputTokens: 300, cacheReadTokens: 700, cacheCreationTokens: 0, outputTokens: 10 },
      usageEventTimestampMs: 0
    });
    const persistedEvt2 = JSON.parse(fs.readFileSync(tmpEventPath, 'utf8'));
    assert.strictEqual(persistedEvt2.runtime_usage_event_at, undefined, 'Stale runtime_usage_event_at must be removed when usage changes without event timestamp');
  } finally {
    try { fs.rmSync(tmpCtxDir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log("✅ parseModelLimits and extractRuntimeGeneratorContext tests passed.");
}

async function testAvailableModelsAndTrajectoryPagination() {
  console.log("Testing GetAvailableModels & paginated GetCascadeTrajectoryGeneratorMetadata...");
  const offsetsSeen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          userStatus: {
            email: 'dynamic@example.com',
            userTier: { name: 'Pro' },
            cascadeModelConfigData: { clientModelConfigs: [] }
          }
        }));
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
              }
            }
          }
        }));
      } else if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        const parsedReq = JSON.parse(body || '{}');
        offsetsSeen.push(parsedReq.generatorMetadataOffset);
        if (parsedReq.cascadeId === 'conv-missing-404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (parsedReq.generatorMetadataOffset === 0) {
          const page1 = Array.from({ length: 256 }, () => ({
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M418',
              modelDisplayName: 'Gemini 4 Argon (Medium)',
              chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000 } }
            }
          }));
          res.end(JSON.stringify({ generatorMetadata: page1 }));
        } else {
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
        }
      } else if (req.url === '/product.v1.ConversationService/GetConversation') {
        const parsedReq = JSON.parse(body || '{}');
        if (parsedReq.conversationId === 'conv-missing-404') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (parsedReq.conversationId === 'conv-empty-title') {
          res.end(JSON.stringify({ annotations: { title: '' }, state: { summary: '' } }));
        } else {
          res.end(JSON.stringify({ annotations: { title: 'LS Live Conversation Title' } }));
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const tempHome = fs.mkdtempSync(join(os.tmpdir(), 'fetch-quota-pag-'));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origTok = process.env.ANTIGRAVITY_CSRF_TOKEN;

  try {
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'tok-pag';

    const gamRes = await requestAvailableModels(port, 'tok-pag', '127.0.0.1', false);
    assert.ok(gamRes.response.models['gemini-4-argon-medium']);
    const genRes = await requestTrajectoryGeneratorMetadata(port, 'tok-pag', 'conv-pag-1', 256, '127.0.0.1', false);
    assert.strictEqual(genRes.generatorMetadata.length, 1);

    offsetsSeen.length = 0;
    const ctxPath = join(tempHome, '.gemini', 'tmp', 'ctx_conv-pag-1.json');
    fs.mkdirSync(path.dirname(ctxPath), { recursive: true });
    fs.writeFileSync(ctxPath, JSON.stringify({ total_input_tokens: 12000, context_window_size: 1000000 }), 'utf8');

    const cache = await fetchLiveQuotaCache({ conversationId: 'conv-pag-1', includeConversationTitle: true });
    assert.ok(cache, "Cache must be returned from GetAvailableModels even when quota buckets are empty");
    assert.strictEqual(cache.modelLimits['gemini4argonmedium']?.limit, 512000);
    assert.ok(cache.modelLimitsUpdatedAt > 0);
    assert.deepStrictEqual(offsetsSeen, [0, 256], "Must paginate past 256-entry cap");
    assert.strictEqual(cache._runtimeContext?.maxContextTokens, 840000);
    assert.strictEqual(cache._runtimeContext?.nextOffset, 257);
    assert.strictEqual(cache._runtimeContext?.conversationTitleFetched, true);
    assert.strictEqual(cache._runtimeContext?.conversationTitle, 'LS Live Conversation Title');

    persistRuntimeContextToCtxFile(ctxPath, cache._runtimeContext);
    const savedCtx = JSON.parse(fs.readFileSync(ctxPath, 'utf8'));
    assert.strictEqual(savedCtx.total_input_tokens, 12000, "Existing token stats must be preserved");
    assert.strictEqual(savedCtx.runtime_max_context_tokens, 840000);
    assert.strictEqual(savedCtx.runtime_model_key, 'claudeopus55medium');
    assert.strictEqual(savedCtx.generator_metadata_offset, 257);
    assert.strictEqual(savedCtx.conversation_title, 'LS Live Conversation Title');
    assert.ok(savedCtx.conversation_title_updated_at > 0);

    // HTTP 200 with empty title clears stale conversation_title in ctx file
    const clearCtxPath = join(tempHome, '.gemini', 'tmp', 'ctx_conv-empty-title.json');
    fs.writeFileSync(clearCtxPath, JSON.stringify({ conversation_title: 'Stale Title' }), 'utf8');
    const clearCache = await fetchLiveQuotaCache({ conversationId: 'conv-empty-title', includeConversationTitle: true });
    persistRuntimeContextToCtxFile(clearCtxPath, clearCache._runtimeContext);
    const clearedCtx = JSON.parse(fs.readFileSync(clearCtxPath, 'utf8'));
    assert.strictEqual(clearedCtx.conversation_title, undefined);
    assert.ok(clearedCtx.conversation_title_updated_at > 0);

    // 404 from trajectory metadata must not break GetAvailableModels
    const cache404 = await fetchLiveQuotaCache({ conversationId: 'conv-missing-404', includeConversationTitle: true });
    assert.strictEqual(cache404.modelLimits['gemini4argonmedium']?.limit, 512000);
    console.log("✅ GetAvailableModels & paginated GetCascadeTrajectoryGeneratorMetadata tests passed.");
  } catch (err) {
    if (err.code === 'EPERM' || err.message?.includes('EPERM')) {
      console.log("⚠️ Sandbox network restriction detected (EPERM). Loopback pagination test skipped.");
      return;
    }
    throw err;
  } finally {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;
    if (origLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = origLs;
    if (origTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = origTok;
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch (_) {}
    await new Promise(resolve => server.close(resolve));
  }
}

function testParseModelPoolsAndInference() {
  console.log("Testing parseModelPools and inferModelPoolsFromModels...");

  const mockSummary = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon), Gemini 3.8 Flash. Shared pool.',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.25, resetTime: '2026-11-25T00:56:39Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.78, resetTime: '2026-11-19T10:59:30Z' }
          ]
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.49, resetTime: '2026-11-26T04:46:41Z' },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0.18, resetTime: '2026-11-19T09:46:41Z' }
          ]
        },
        {
          displayName: 'Gemini 4 Argon',
          description: 'Models within this group: Gemini 4 Argon, Orchestrator (Argon)',
          buckets: [
            { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.48, resetTime: '2026-11-25T01:31:39Z' }
          ]
        },
        {
          displayName: 'Future Nova Models',
          description: 'Models within this group: Nova Pro 1.5, Project Nova',
          buckets: [
            { bucketId: 'nova-5h', window: '5h', remainingFraction: 0.9, resetTime: '2026-11-19T12:00:00Z' },
            { bucketId: 'nova-weekly', window: 'weekly', remainingFraction: 0.95, resetTime: '2026-11-25T12:00:00Z' }
          ]
        }
      ]
    }
  };

  const pools = parseModelPools(mockSummary);
  assert.strictEqual(pools['orchestratorneon'], 'gemini', 'Orchestrator (Neon) must map to gemini pool');
  assert.strictEqual(pools['gemini38flash'], 'gemini', 'Decimal version Gemini 3.8 Flash must not be truncated by period');
  assert.strictEqual(pools['claudeopus55'], '3p', 'Decimal version Claude Opus 5.5 must map to 3p pool');
  assert.strictEqual(pools['gptoss120b'], '3p');
  assert.strictEqual(pools['novapro15'], 'nova');
  assert.strictEqual(pools['projectnova'], 'nova');
  assert.strictEqual(pools['gemini4argon'], undefined, 'Argon group must not pollute non-Argon modelPools');
  assert.strictEqual(pools['orchestratorargon'], undefined, 'Orchestrator (Argon) must not map to argon-wtu in modelPools');

  const futureT1 = new Date(Date.now() + 3600 * 1000).toISOString();
  const futureT2 = new Date(Date.now() + 7200 * 1000).toISOString();
  const futureT3 = new Date(Date.now() + 400000 * 1000).toISOString();

  // Unique reset_time + matching % infers pool; ambiguous shared reset_time across 2 pools must NOT infer
  const inferred = inferModelPoolsFromModels(
    {
      unlistedgemini: { remaining_percentage: 78.1, reset_time: futureT1 },
      unlisted3p: { remaining_percentage: 17.8, reset_time: futureT2 },
      argonweekly: { remaining_percentage: 48.0, reset_time: futureT3 },
      pctmismatch: { remaining_percentage: 10.0, reset_time: futureT1 }
    },
    {
      gemini: { remaining_percentage: 78.7, reset_time: futureT1 },
      '3p': { remaining_percentage: 17.8, reset_time: futureT2 }
    }
  );
  assert.strictEqual(inferred['unlistedgemini'], 'gemini');
  assert.strictEqual(inferred['unlisted3p'], '3p');
  assert.strictEqual(inferred['argonweekly'], undefined);
  assert.strictEqual(inferred['pctmismatch'], undefined);

  const ambiguousInferred = inferModelPoolsFromModels(
    { sharedtsmodel: { remaining_percentage: 80, reset_time: futureT1 } },
    {
      poola: { remaining_percentage: 80, reset_time: futureT1 },
      poolb: { remaining_percentage: 80, reset_time: futureT1 }
    }
  );
  assert.strictEqual(ambiguousInferred['sharedtsmodel'], undefined, 'Ambiguous reset_time shared across multiple pools must not infer');
  console.log("✅ parseModelPools and inferModelPoolsFromModels tests passed.");
}

async function testConversationTitleResilienceAndPluginLsEnvFallback() {
  console.log("Testing GetConversation resilience when GetUserStatus fails and readonly plugin_data ls_env fallback...");
  let forceAllRpcFail = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      if (forceAllRpcFail) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated outage' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const parsedReq = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          annotations: { title: `Resilient Title (${parsedReq.conversationId || 'none'})` }
        }));
        return;
      }
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'GetUserStatus unavailable' }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const tempHome = fs.mkdtempSync(join(os.tmpdir(), 'fetch-quota-title-resilience-'));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origTok = process.env.ANTIGRAVITY_CSRF_TOKEN;

  try {
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;

    // Trigger EPERM in sandbox early so sandboxed runs skip gracefully like the sibling loopback tests
    await requestConversation(port, 'tok-probe', 'conv-probe', '127.0.0.1', false);

    const tmpEnvPath = join(tempHome, '.gemini', 'tmp', 'antigravity_ls_env.json');
    fs.mkdirSync(path.dirname(tmpEnvPath), { recursive: true });
    fs.writeFileSync(tmpEnvPath, JSON.stringify({
      ls_address: `127.0.0.1:${port}`,
      csrf_token: 'tok-tmp',
      prefer_https: false
    }), 'utf8');

    const resWithTmp = await fetchLiveQuotaCache({
      conversationId: 'conv-userstatus-500',
      includeConversationTitle: true
    });
    assert.ok(resWithTmp, 'fetchLiveQuotaCache must succeed when GetConversation succeeds even if GetUserStatus returns HTTP 500');
    assert.strictEqual(resWithTmp._runtimeContext?.conversationTitleFetched, true);
    assert.strictEqual(resWithTmp._runtimeContext?.conversationTitle, 'Resilient Title (conv-userstatus-500)');
    assert.strictEqual(fs.existsSync(tmpEnvPath), true, 'antigravity_ls_env.json must NOT be deleted when GetConversation succeeded');

    // Remove tmp env and fall back to readonly plugin_data/antigravity-cli-statusline/ls_env.json
    fs.unlinkSync(tmpEnvPath);
    const cliPluginLsEnv = join(tempHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline', 'ls_env.json');
    fs.mkdirSync(path.dirname(cliPluginLsEnv), { recursive: true });
    fs.writeFileSync(cliPluginLsEnv, JSON.stringify({
      ls_address: `127.0.0.1:${port}`,
      csrf_token: 'tok-cli-plugin',
      prefer_https: false
    }), 'utf8');

    const resWithPluginEnv = await fetchLiveQuotaCache({
      conversationId: 'conv-plugin-ls-env',
      includeConversationTitle: true
    });
    assert.ok(resWithPluginEnv, 'fetchLiveQuotaCache must fall back to readonly plugin_data ls_env.json');
    assert.strictEqual(resWithPluginEnv._runtimeContext?.conversationTitleFetched, true);
    assert.strictEqual(resWithPluginEnv._runtimeContext?.conversationTitle, 'Resilient Title (conv-plugin-ls-env)');

    // Even when all RPCs fail, plugin_data ls_env.json must remain untouched
    forceAllRpcFail = true;
    const resFailed = await fetchLiveQuotaCache({
      conversationId: 'conv-plugin-ls-env',
      includeConversationTitle: true
    });
    assert.strictEqual(resFailed, null);
    assert.strictEqual(fs.existsSync(cliPluginLsEnv), true, 'Readonly plugin_data ls_env.json must never be deleted on RPC failure');
    console.log("✅ GetConversation resilience & readonly plugin_data ls_env fallback tests passed.");
  } catch (err) {
    if (err.code === 'EPERM' || err.message?.includes('EPERM')) {
      console.log("⚠️ Sandbox network restriction detected (EPERM). Title resilience test skipped.");
      return;
    }
    throw err;
  } finally {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;
    if (origLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = origLs;
    if (origTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = origTok;
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch (_) {}
    await new Promise(resolve => server.close(resolve));
  }
}

function testAccountSwitchingCacheIsolation() {
  console.log("Testing normalizeAccountEmail, isDifferentAccount, and mergeQuotaCacheSnapshots account isolation (Issue #49)...");
  assert.strictEqual(normalizeAccountEmail('  AccountA@Example.com '), 'accounta@example.com');
  assert.strictEqual(normalizeAccountEmail(null), '');
  assert.strictEqual(normalizeAccountEmail(undefined), '');
  assert.strictEqual(isDifferentAccount('AccountA@Example.com', 'accounta@example.com'), false, 'Case/whitespace differences must be treated as same account');
  assert.strictEqual(isDifferentAccount('accountA@example.com', 'accountB@example.com'), true, 'Different non-empty emails must return true');
  assert.strictEqual(isDifferentAccount('accountA@example.com', ''), false, 'Empty next email must not trigger account switch');
  assert.strictEqual(isDifferentAccount('', 'accountB@example.com'), false, 'Empty prev email must not trigger account switch');

  const now = Date.now();
  const accountAResetWeekly = new Date(now + (6 * 24 + 2) * 3600 * 1000).toISOString();
  const accountBResetWeekly = new Date(now + (4 * 24 + 11) * 3600 * 1000).toISOString();
  const accountAResetShort = new Date(now + 4 * 3600 * 1000).toISOString();
  const accountBResetShort = new Date(now + 2 * 3600 * 1000).toISOString();

  const prevAccountA = {
    email: 'accountA@example.com',
    planTier: 'Google AI Ultra',
    planStatus: { tier: 'ultra' },
    shortTerm: {
      gemini: { remaining_percentage: 95, reset_time: accountAResetShort, refreshes_in: '4h' }
    },
    weekly: {
      gemini: { remaining_percentage: 100, reset_time: accountAResetWeekly, refreshes_in: '6d 2h', window: 'weekly' },
      '3p': { remaining_percentage: 40, reset_time: accountAResetWeekly, refreshes_in: '6d 2h', window: 'weekly' }
    },
    models: {
      gemini38flashhigh: { name: 'Gemini 3.8 Flash (High)', remaining_percentage: 95, reset_time: accountAResetShort }
    },
    modelPools: { gemini38flashhigh: 'gemini', oldonlymodel: '3p' },
    modelLimits: { oldonlymodel: { limit: 512000, maxTokens: 1048576 } },
    modelLimitsUpdatedAt: now - 5000,
    lastAgentState: 'working',
    lastOutputTokens: 250,
    lastTotalTokens: 4200,
    lastModelKey: 'gemini38flashhigh',
    lastModelLimitAttemptAt: now - 3000,
    lastPollAttemptAt: 12345
  };

  const nextAccountB = {
    email: 'accountB@example.com',
    planTier: 'Google AI Pro',
    planStatus: {},
    shortTerm: {
      gemini: { remaining_percentage: 80, reset_time: accountBResetShort }
    },
    weekly: {
      gemini: { remaining_percentage: 33.8, reset_time: accountBResetWeekly, window: 'weekly' }
    },
    models: {
      gemini4argonmedium: { name: 'Gemini 4 Argon (Medium)', remaining_percentage: 80, reset_time: accountBResetShort }
    },
    modelPools: { gemini4argonmedium: 'gemini' },
    modelLimits: {}
  };

  const switchedMerged = mergeQuotaCacheSnapshots(prevAccountA, nextAccountB, now);
  assert.strictEqual(switchedMerged.email, 'accountB@example.com');
  assert.strictEqual(switchedMerged.weekly.gemini.remaining_percentage, 33.8, 'Account B earlier-reset 33.8% must replace Account A 100%');
  assert.strictEqual(switchedMerged.weekly.gemini.reset_time, accountBResetWeekly);
  assert.strictEqual(switchedMerged.weekly['3p'], undefined, 'Account A 3p weekly bucket must be discarded');
  assert.strictEqual(switchedMerged.shortTerm.gemini.remaining_percentage, 80);
  assert.strictEqual(switchedMerged.models.gemini38flashhigh, undefined, 'Account A models must be discarded');
  assert.ok(switchedMerged.models.gemini4argonmedium, 'Account B models must be kept');
  assert.strictEqual(switchedMerged.modelPools.oldonlymodel, undefined, 'Account A modelPools must be discarded');
  assert.strictEqual(switchedMerged.suppressedMetaQuota, undefined, 'Account A suppressedMetaQuota must not leak to Account B');
  assert.strictEqual(switchedMerged.modelLimits.oldonlymodel, undefined, 'Account A modelLimits must be discarded');
  assert.strictEqual(switchedMerged.modelLimitsUpdatedAt, undefined, 'Account A modelLimitsUpdatedAt must not leak');
  assert.strictEqual(switchedMerged.planTier, 'Google AI Pro');
  assert.deepStrictEqual(switchedMerged.planStatus, {}, 'Account A planStatus must not leak');
  assert.strictEqual(switchedMerged.lastAgentState, undefined, 'Account A lastAgentState must not leak');
  assert.strictEqual(switchedMerged.lastPollAttemptAt, 12345, 'Local lastPollAttemptAt throttling timestamp must be preserved');

  // Same account (case-insensitive) still preserves anti-jitter merge
  const sameAccountCaseDiff = mergeQuotaCacheSnapshots(
    prevAccountA,
    {
      email: 'AccountA@Example.COM',
      shortTerm: { gemini: { remaining_percentage: 100, reset_time: accountAResetShort } },
      weekly: { gemini: { remaining_percentage: 100, reset_time: accountAResetWeekly, window: 'weekly' } }
    },
    now
  );
  assert.strictEqual(sameAccountCaseDiff.shortTerm.gemini.remaining_percentage, 95, 'Same account (case-insensitive) must preserve lower 95%');
  assert.strictEqual(sameAccountCaseDiff.weekly['3p'].remaining_percentage, 40, 'Same account must preserve missing 3p bucket');

  // Empty next email must preserve prev cache (defensive against transient GetUserStatus omission)
  const emptyNextEmailMerged = mergeQuotaCacheSnapshots(
    prevAccountA,
    {
      email: '',
      shortTerm: { gemini: { remaining_percentage: 100, reset_time: accountAResetShort } },
      weekly: {}
    },
    now
  );
  assert.strictEqual(emptyNextEmailMerged.email, 'accountA@example.com');
  assert.strictEqual(emptyNextEmailMerged.weekly.gemini.remaining_percentage, 100);
  assert.strictEqual(emptyNextEmailMerged.shortTerm.gemini.remaining_percentage, 95);

  // Earlier-reset incoming window (>24h earlier, e.g. 5d 10h 34.86% -> 4d 4h 21.94%) must win instead of sticking at 35%
  const earlierResetNewAccount = new Date(now + (4 * 24 + 4) * 3600 * 1000).toISOString();
  const laterResetOldAccount = new Date(now + (5 * 24 + 10) * 3600 * 1000).toISOString();
  const expiredArgonReset = new Date(now - 3 * 24 * 3600 * 1000).toISOString();
  const mergedEarlierWindow = mergeQuotaBuckets(
    { gemini: { remaining_percentage: 34.85624, reset_time: laterResetOldAccount, refreshes_in: '5d 10h', window: 'weekly' } },
    { gemini: { remaining_percentage: 21.93538, reset_time: earlierResetNewAccount, refreshes_in: '4d 4h', window: 'weekly' } },
    true
  );
  assert.strictEqual(mergedEarlierWindow.gemini.remaining_percentage, 21.93538, 'Earlier-reset new account 21.94% must replace 34.86% even across >24h earlier reset jump');
  assert.strictEqual(mergedEarlierWindow.gemini.reset_time, earlierResetNewAccount);
  assert.strictEqual(
    hasQuotaWindowBackwardJump(
      { gemini: { remaining_percentage: 34.85624, reset_time: laterResetOldAccount, window: 'weekly' } },
      { gemini: { remaining_percentage: 21.93538, reset_time: earlierResetNewAccount, window: 'weekly' } },
      now
    ),
    true
  );

  // Same-account polluted snapshot self-heals AND prunes expired missing ghost pools (e.g. expired gemini-argon-wtu)
  const pollutedDiskSnapshot = {
    email: 'user@example.com',
    weekly: {
      gemini: { remaining_percentage: 34.85624, reset_time: laterResetOldAccount, refreshes_in: '5d 10h', window: 'weekly' },
      '3p': { remaining_percentage: 100, reset_time: '1970-01-01T00:00:00Z', refreshes_in: 'now', window: 'weekly' },
      'gemini-argon-wtu': { remaining_percentage: 94.3, reset_time: expiredArgonReset, refreshes_in: 'now', window: 'weekly' }
    },
    shortTerm: {
      gemini: { remaining_percentage: 97.8, reset_time: new Date(now + 4 * 3600 * 1000).toISOString() },
      '3p': { remaining_percentage: 100, reset_time: '1970-01-01T00:00:00Z', refreshes_in: 'now' }
    }
  };
  const freshSameEmailQuota = {
    email: 'user@example.com',
    weekly: {
      gemini: { remaining_percentage: 21.93538, reset_time: earlierResetNewAccount, window: 'weekly' },
      '3p': { remaining_percentage: 100, window: 'weekly' }
    },
    shortTerm: {
      gemini: { remaining_percentage: 97.8, reset_time: new Date(now + 4 * 3600 * 1000).toISOString() },
      '3p': { remaining_percentage: 100 }
    }
  };
  const healedSameEmail = mergeQuotaCacheSnapshots(pollutedDiskSnapshot, freshSameEmailQuota, now);
  assert.strictEqual(healedSameEmail.weekly.gemini.remaining_percentage, 21.93538, 'Self-heal must drop 34.86% in favor of 21.94%');
  assert.strictEqual(healedSameEmail.weekly['3p'].reset_time, undefined, 'Zero epoch 1970 reset_time must be replaced when expired');
  assert.strictEqual(healedSameEmail.weekly['gemini-argon-wtu'], undefined, 'Expired missing ghost pool must be pruned when incoming weekly is non-empty');

  // Epoch zero resetTime ("1970-01-01T00:00:00Z") must be ignored by all parsers
  const epochSummary = {
    groups: [{
      buckets: [
        { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1.0, resetTime: '1970-01-01T00:00:00Z' },
        { bucketId: '3p-5h', window: '5h', remainingFraction: 1.0, resetTime: '1970-01-01T00:00:00Z' }
      ]
    }]
  };
  assert.strictEqual(parseWeeklyBuckets(epochSummary)['3p'].reset_time, undefined);
  assert.strictEqual(parseShortTermBuckets(epochSummary)['3p'].reset_time, undefined);
  const parsedModelsEpoch = parseUserStatusModels({
    cascadeModelConfigData: {
      clientModelConfigs: [{ label: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 1.0, resetTime: '1970-01-01T00:00:00Z' } }]
    }
  }, now);
  assert.strictEqual(parsedModelsEpoch.claudeopus55high.reset_time, undefined);
  const parsedMetaEpoch = parseMetaQuota({ quota: { '3p-weekly': { remaining_fraction: 1.0, reset_time: '1970-01-01T00:00:00Z' } } });
  assert.strictEqual(parsedMetaEpoch.weekly['3p'].reset_time, undefined);

  console.log("✅ Account switching isolation unit tests passed.");
}

async function testMultiCandidateLsEnvFallbackAndTitleLookup() {
  console.log("Testing multi-candidate LS fallback after dead tmp cache and empty-title follow-up GetConversation...");
  const serverEmpty = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
      res.end(JSON.stringify({ userStatus: { email: 'multi@example.com', userTier: { name: 'Pro' }, cascadeModelConfigData: { clientModelConfigs: [] } } }));
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary') {
      res.end(JSON.stringify({ groups: [{ buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9 }] }] }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.end(JSON.stringify({ annotations: { title: '' }, state: { summary: '' } }));
      return;
    }
    res.end(JSON.stringify({}));
  });

  const serverTitle = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
      res.end(JSON.stringify({ userStatus: { email: 'multi@example.com', userTier: { name: 'Pro' }, cascadeModelConfigData: { clientModelConfigs: [] } } }));
      return;
    }
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.end(JSON.stringify({ annotations: { title: 'Multi Candidate Title' } }));
      return;
    }
    res.end(JSON.stringify({}));
  });

  const deadServer = http.createServer((_req, res) => res.end('{}'));
  await new Promise(resolve => serverEmpty.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => serverTitle.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => deadServer.listen(0, '127.0.0.1', resolve));
  const emptyPort = serverEmpty.address().port;
  const titlePort = serverTitle.address().port;
  const deadPort = deadServer.address().port;
  await new Promise(resolve => deadServer.close(resolve));

  const tempHome = fs.mkdtempSync(join(os.tmpdir(), 'fetch-quota-multicand-'));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origTok = process.env.ANTIGRAVITY_CSRF_TOKEN;

  try {
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;

    await requestConversation(titlePort, 'probe', 'probe-id', '127.0.0.1', false);

    const tmpEnvPath = join(tempHome, '.gemini', 'tmp', 'antigravity_ls_env.json');
    const cliPluginEnvPath = join(tempHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-cli-statusline', 'ls_env.json');
    fs.mkdirSync(path.dirname(tmpEnvPath), { recursive: true });
    fs.mkdirSync(path.dirname(cliPluginEnvPath), { recursive: true });

    // A: Dead tmp cache is unlinked and collector continues to cli plugin_data ls_env.json
    fs.writeFileSync(tmpEnvPath, JSON.stringify({ ls_address: `127.0.0.1:${deadPort}`, csrf_token: 'dead', prefer_https: false }), 'utf8');
    fs.writeFileSync(cliPluginEnvPath, JSON.stringify({ ls_address: `127.0.0.1:${titlePort}`, csrf_token: 'tok-title', prefer_https: false }), 'utf8');

    const resA = await fetchLiveQuotaCache({ conversationId: 'conv-multi-a', includeConversationTitle: true });
    assert.ok(resA);
    assert.strictEqual(fs.existsSync(tmpEnvPath), false, 'Dead tmp antigravity_ls_env.json must be removed after continuing to next candidate');
    assert.strictEqual(resA.email, 'multi@example.com');
    assert.strictEqual(resA._runtimeContext?.conversationTitle, 'Multi Candidate Title');

    // B: Live primary candidate returns HTTP 200 empty title -> still checks remaining candidates for non-empty title
    fs.writeFileSync(tmpEnvPath, JSON.stringify({ ls_address: `127.0.0.1:${emptyPort}`, csrf_token: 'tok-empty', prefer_https: false }), 'utf8');
    const resB = await fetchLiveQuotaCache({ conversationId: 'conv-multi-b', includeConversationTitle: true });
    assert.ok(resB);
    assert.strictEqual(resB.shortTerm?.gemini?.remaining_percentage, 90);
    assert.strictEqual(resB._runtimeContext?.conversationTitle, 'Multi Candidate Title');

    // C: Fallback to Antigravity 2.0 plugin_data/ls_env.json (isAppOnly) gets quota WITHOUT querying GetConversation on 2.0 LS
    fs.rmSync(tmpEnvPath, { force: true });
    fs.rmSync(cliPluginEnvPath, { force: true });
    const appPluginEnvPath = join(tempHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline', 'ls_env.json');
    fs.mkdirSync(path.dirname(appPluginEnvPath), { recursive: true });
    fs.writeFileSync(appPluginEnvPath, JSON.stringify({ ls_address: `127.0.0.1:${emptyPort}`, csrf_token: 'tok-app-only', prefer_https: false }), 'utf8');

    const resC = await fetchLiveQuotaCache({ conversationId: 'conv-app-only-c', includeConversationTitle: true });
    assert.ok(resC);
    assert.strictEqual(resC.shortTerm?.gemini?.remaining_percentage, 90);
    assert.strictEqual(resC._runtimeContext?.conversationTitleFetched, undefined, 'isAppOnly LS must NOT run GetConversation with CLI convId');

    // D: Unchanged conversationTitle past 15s refreshes conversation_title_updated_at
    const staleCtxPath = join(tempHome, '.gemini', 'tmp', 'ctx_conv-stale-ts.json');
    const oldTs = Date.now() - 20000;
    fs.writeFileSync(staleCtxPath, JSON.stringify({ conversation_title: 'Same Title', conversation_title_updated_at: oldTs }), 'utf8');
    persistRuntimeContextToCtxFile(staleCtxPath, { conversationTitleFetched: true, conversationTitle: 'Same Title' });
    const refreshedCtx = JSON.parse(fs.readFileSync(staleCtxPath, 'utf8'));
    assert.ok(refreshedCtx.conversation_title_updated_at > oldTs, 'Unchanged title older than 15s must refresh conversation_title_updated_at');
    console.log("✅ Multi-candidate LS fallback & empty-title follow-up tests passed.");
  } catch (err) {
    if (err.code === 'EPERM' || err.message?.includes('EPERM')) {
      console.log("⚠️ Sandbox network restriction detected (EPERM). Multi-candidate test skipped.");
      return;
    }
    throw err;
  } finally {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;
    if (origLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = origLs;
    if (origTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = origTok;
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch (_) {}
    await new Promise(resolve => serverEmpty.close(resolve));
    await new Promise(resolve => serverTitle.close(resolve));
  }
}

async function testDaemonDiscoveryAndProductIsolation() {
  console.log("Testing ~/.gemini/antigravity/daemon & antigravity-cli/daemon discovery and product isolation...");
  const tempHome = fs.mkdtempSync(join(os.tmpdir(), 'flq-daemon-disc-'));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origTok = process.env.ANTIGRAVITY_CSRF_TOKEN;

  const appRequestedPaths = [];
  const cliRequestedPaths = [];

  const serverApp = http.createServer((req, res) => {
    appRequestedPaths.push(req.url);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetAvailableModels') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          response: {
            models: {
              'gemini-4-neon-xhigh': {
                displayName: 'Gemini 4 Neon (XHigh)',
                maxTokens: 1048576,
                model: 'MODEL_PLACEHOLDER_M535',
                modelExperiments: {
                  experiments: {
                    CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                      stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
                    }
                  }
                }
              }
            }
          }
        }));
      } else if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ userStatus: { email: 'daemon@example.com', cascadeModelConfigData: { clientModelConfigs: [] } } }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
      }
    });
  });

  const serverCli = http.createServer((req, res) => {
    cliRequestedPaths.push(req.url);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetAvailableModels') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          response: {
            models: {
              'gemini-4-neon-xhigh': {
                displayName: 'Gemini 4 Neon (XHigh)',
                maxTokens: 1048576,
                model: 'MODEL_PLACEHOLDER_M535',
                modelExperiments: {
                  experiments: {
                    CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                      stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true })
                    }
                  }
                }
              }
            }
          }
        }));
      } else if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          generatorMetadata: [{
            chatModel: {
              modelDisplayName: 'Gemini 4 Neon (XHigh)',
              model: 'MODEL_PLACEHOLDER_M535',
              chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 512000, estimatedTokensUsed: 12000 } }
            }
          }]
        }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
      }
    });
  });

  try {
    await new Promise((resolve, reject) => {
      serverApp.once('error', reject);
      serverApp.listen(0, '127.0.0.1', resolve);
    });
    await new Promise((resolve, reject) => {
      serverCli.once('error', reject);
      serverCli.listen(0, '127.0.0.1', resolve);
    });

    const appPort = serverApp.address().port;
    const cliPort = serverCli.address().port;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;

    // A: App daemon discovery only queries quota/models, never CLI conversation trajectory/title
    const appDaemonDir = join(tempHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(appDaemonDir, { recursive: true });
    fs.writeFileSync(join(appDaemonDir, 'hub_1.json'), JSON.stringify({
      pid: process.pid,
      httpPort: appPort,
      csrfToken: 'tok-app-daemon'
    }), 'utf8');

    const resApp = await fetchLiveQuotaCache({ conversationId: 'conv-daemon-app', includeConversationTitle: true });
    assert.ok(resApp, 'fetchLiveQuotaCache must discover ~/.gemini/antigravity/daemon/*.json');
    assert.strictEqual(resApp.modelLimits?.gemini4neonxhigh?.limit, 512000);
    assert.strictEqual(
      appRequestedPaths.some(p => p.includes('GetCascadeTrajectoryGeneratorMetadata') || p.includes('GetConversation')),
      false,
      'App daemon candidate (isAppOnly) must NOT query CLI trajectory or GetConversation'
    );

    // B: CLI daemon discovery takes precedence over App daemon and fetches both modelLimits and runtime context
    const cliDaemonDir = join(tempHome, '.gemini', 'antigravity-cli', 'daemon');
    fs.mkdirSync(cliDaemonDir, { recursive: true });
    fs.writeFileSync(join(cliDaemonDir, 'cli_1.json'), JSON.stringify({
      pid: process.pid,
      httpPort: cliPort,
      csrfToken: 'tok-cli-daemon'
    }), 'utf8');

    const resCli = await fetchLiveQuotaCache({ conversationId: 'conv-daemon-cli' });
    assert.ok(resCli);
    assert.strictEqual(resCli.modelLimits?.gemini4neonxhigh?.limit, 512000);
    assert.strictEqual(resCli._runtimeContext?.maxContextTokens, 512000);
    assert.ok(
      cliRequestedPaths.some(p => p.includes('GetCascadeTrajectoryGeneratorMetadata')),
      'CLI daemon candidate must query GetCascadeTrajectoryGeneratorMetadata'
    );
    console.log("✅ Daemon discovery & product isolation tests passed.");
  } catch (err) {
    if (err.code === 'EPERM' || err.message?.includes('EPERM')) {
      console.log("⚠️ Sandbox network restriction detected (EPERM). Daemon discovery test skipped.");
      return;
    }
    throw err;
  } finally {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;
    if (origLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = origLs;
    if (origTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = origTok;
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch (_) {}
    await new Promise(resolve => serverApp.close(resolve));
    await new Promise(resolve => serverCli.close(resolve));
  }
}

function testIssue57LiveLsUpwardUpdateAndPoolPoisoning() {
  console.log("Testing Issue #57: live LS upward quota updates and Claude 3p pool poisoning prevention...");
  const now = Date.now();
  const same5hReset = new Date(now + 4 * 3600 * 1000).toISOString();
  const sameWeeklyReset = new Date(now + 5 * 24 * 3600 * 1000).toISOString();

  // Bug 1A: Newer live LS snapshot (next.lsUpdatedAt > prev.lsUpdatedAt) must accept upward 7-day & 5-hour updates in same reset window
  const pinnedPrev = {
    email: 'user@example.com',
    updatedAt: now - 20000,
    lsUpdatedAt: now - 20000,
    shortTerm: {
      gemini: { remaining_percentage: 75.17, reset_time: same5hReset, refreshes_in: '4h' },
      '3p': { remaining_percentage: 82, reset_time: same5hReset, refreshes_in: '4h' }
    },
    weekly: {
      gemini: { remaining_percentage: 75.49, reset_time: sameWeeklyReset, refreshes_in: '5d', window: 'weekly' },
      '3p': { remaining_percentage: 70, reset_time: sameWeeklyReset, refreshes_in: '5d', window: 'weekly' }
    },
    modelPools: {
      claudeopus55: '3p',
      claudesonnet55: '3p',
      claudeopus55low: 'gemini',
      claudeopus55medium: 'gemini',
      claudeopus55high: 'gemini',
      claudesonnet55low: 'gemini',
      claudesonnet55medium: 'gemini',
      claudesonnet55high: 'gemini'
    }
  };
  const freshLiveNext = {
    email: 'user@example.com',
    updatedAt: now,
    lsUpdatedAt: now,
    shortTerm: {
      gemini: { remaining_percentage: 90.7, reset_time: same5hReset },
      '3p': { remaining_percentage: 100 }
    },
    weekly: {
      gemini: { remaining_percentage: 89.2, reset_time: sameWeeklyReset, window: 'weekly' },
      '3p': { remaining_percentage: 100, window: 'weekly' }
    },
    modelPools: {
      gemini4neon: 'gemini',
      claudeopus55: '3p',
      claudesonnet55: '3p'
    }
  };
  const mergedLive = mergeQuotaCacheSnapshots(pinnedPrev, freshLiveNext, now);
  assert.strictEqual(mergedLive.shortTerm.gemini.remaining_percentage, 90.7, 'Fresh LS 5h 90.7% must supersede pinned 75.17% within same reset window');
  assert.strictEqual(mergedLive.weekly.gemini.remaining_percentage, 89.2, 'Fresh LS weekly 89.2% must supersede pinned 75.49% within same reset window');
  assert.strictEqual(mergedLive.shortTerm['3p'].remaining_percentage, 100, 'Fresh LS 3p 5h 100% without reset_time must supersede 82%');
  assert.strictEqual(mergedLive.shortTerm['3p'].reset_time, undefined, 'Fresh unused 3p 5h must clear stale reset_time');
  assert.strictEqual(mergedLive.weekly['3p'].remaining_percentage, 100, 'Fresh LS 3p weekly 100% must supersede 70%');
  assert.strictEqual(mergedLive.modelPools.claudeopus55high, undefined, 'Fresh modelPools must replace stale poisoned claudeopus55high entry');
  assert.strictEqual(mergedLive.modelPools.claudesonnet55high, undefined, 'Fresh modelPools must replace stale poisoned claudesonnet55high entry');
  assert.strictEqual(mergedLive.modelPools.claudeopus55, '3p');
  assert.strictEqual(mergedLive.modelPools.gemini4neon, 'gemini');
  assert.strictEqual(mergedLive.suppressedMetaQuota?.shortTerm?.gemini?.remaining_percentage, 75.17, 'Upward live LS 5h update must record displaced lower value for cooldown suppression');
  assert.strictEqual(mergedLive.suppressedMetaQuota?.weekly?.gemini?.remaining_percentage, 75.49, 'Upward live LS weekly update must record displaced lower value for cooldown suppression');

  const switchedUpwardCleared = mergeQuotaCacheSnapshots(
    mergedLive,
    { ...freshLiveNext, email: 'other-account@example.com', lsUpdatedAt: now + 1000, updatedAt: now + 1000 },
    now + 1000
  );
  assert.strictEqual(switchedUpwardCleared.suppressedMetaQuota, undefined, 'Cross-account merge must clear previous account suppressedMetaQuota');

  // Bug 1B: Newer live LS snapshot when prev had NO lsUpdatedAt (e.g. written from CLI meta.quota) must also accept upward update
  const metaOnlyPrev = {
    email: 'user@example.com',
    updatedAt: now - 5000,
    shortTerm: { gemini: { remaining_percentage: 75, reset_time: same5hReset } },
    weekly: { gemini: { remaining_percentage: 75, reset_time: sameWeeklyReset, window: 'weekly' } }
  };
  const mergedFromMetaPrev = mergeQuotaCacheSnapshots(metaOnlyPrev, freshLiveNext, now);
  assert.strictEqual(mergedFromMetaPrev.weekly.gemini.remaining_percentage, 89.2, 'Fresh LS snapshot must supersede meta-only prev cache');
  assert.strictEqual(mergedFromMetaPrev.shortTerm.gemini.remaining_percentage, 90.7);

  // Bug 1C: Out-of-order older LS snapshot (next.lsUpdatedAt < prev.lsUpdatedAt) must NOT overwrite newer quota (whether higher OR lower), models, planTier, timestamps, or modelPools
  const newerPrev = {
    email: 'user@example.com',
    planTier: 'Google AI Ultra',
    updatedAt: now,
    lsUpdatedAt: now,
    shortTerm: { gemini: { remaining_percentage: 80, reset_time: same5hReset } },
    weekly: { gemini: { remaining_percentage: 85, reset_time: sameWeeklyReset, window: 'weekly' } },
    models: { gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 80, reset_time: same5hReset } },
    modelPools: { gemini4neon: 'gemini', claudeopus55: '3p' }
  };
  const olderHigherNext = {
    email: 'user@example.com',
    planTier: 'Google AI Pro',
    updatedAt: now - 10000,
    lsUpdatedAt: now - 10000,
    shortTerm: { gemini: { remaining_percentage: 95, reset_time: same5hReset } },
    weekly: { gemini: { remaining_percentage: 98, reset_time: sameWeeklyReset, window: 'weekly' } },
    models: { gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 95, reset_time: same5hReset } },
    modelPools: { oldmodel: 'gemini' }
  };
  const mergedOutOfOrder = mergeQuotaCacheSnapshots(newerPrev, olderHigherNext, now);
  assert.strictEqual(mergedOutOfOrder.shortTerm.gemini.remaining_percentage, 80, 'Older LS snapshot must not clobber newer lower 5h quota');
  assert.strictEqual(mergedOutOfOrder.weekly.gemini.remaining_percentage, 85, 'Older LS snapshot must not clobber newer lower weekly quota');
  assert.strictEqual(mergedOutOfOrder.models.gemini4neonhigh.remaining_percentage, 80, 'Older LS snapshot must not overwrite newer models entry');
  assert.strictEqual(mergedOutOfOrder.lsUpdatedAt, now, 'Older LS snapshot must not rewind lsUpdatedAt');
  assert.strictEqual(mergedOutOfOrder.updatedAt, now, 'Older LS snapshot must not rewind updatedAt');
  assert.strictEqual(mergedOutOfOrder.planTier, 'Google AI Ultra', 'Older LS snapshot must not revert newer planTier');
  assert.strictEqual(mergedOutOfOrder.modelPools.claudeopus55, '3p', 'Older LS snapshot must not replace newer modelPools');
  assert.strictEqual(mergedOutOfOrder.modelPools.oldmodel, undefined);

  // Bug 1C-lower: Out-of-order older LS snapshot with LOWER pre-upgrade quota (75%) must NOT re-pin newer upgraded LS snapshot (90.7% / 89.2%), while still backfilling missing pools
  const newerUpgradedPrev = {
    email: 'user@example.com',
    planTier: 'Google AI Ultra',
    updatedAt: now,
    lsUpdatedAt: now,
    shortTerm: { gemini: { remaining_percentage: 90.7, reset_time: same5hReset } },
    weekly: { gemini: { remaining_percentage: 89.2, reset_time: sameWeeklyReset, window: 'weekly' } },
    models: { gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 90.7, reset_time: same5hReset } },
    modelPools: { gemini4neon: 'gemini', claudeopus55: '3p' }
  };
  const olderLowerNext = {
    email: 'user@example.com',
    planTier: 'Google AI Pro',
    updatedAt: now - 10000,
    lsUpdatedAt: now - 10000,
    shortTerm: {
      gemini: { remaining_percentage: 75.17, reset_time: same5hReset },
      '3p': { remaining_percentage: 66, reset_time: same5hReset }
    },
    weekly: { gemini: { remaining_percentage: 75.49, reset_time: sameWeeklyReset, window: 'weekly' } },
    models: {
      gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 75.17, reset_time: same5hReset },
      extramodel: { name: 'Extra', remaining_percentage: 50, reset_time: same5hReset }
    },
    modelPools: { oldmodel: 'gemini' }
  };
  const mergedOlderLower = mergeQuotaCacheSnapshots(newerUpgradedPrev, olderLowerNext, now);
  assert.strictEqual(mergedOlderLower.shortTerm.gemini.remaining_percentage, 90.7, 'Older lower LS snapshot must NOT re-pin newer upgraded 5h quota back to 75.17%');
  assert.strictEqual(mergedOlderLower.weekly.gemini.remaining_percentage, 89.2, 'Older lower LS snapshot must NOT re-pin newer upgraded weekly quota back to 75.49%');
  assert.strictEqual(mergedOlderLower.shortTerm['3p'].remaining_percentage, 66, 'Older snapshot may still backfill missing non-expired pools');
  assert.strictEqual(mergedOlderLower.models.gemini4neonhigh.remaining_percentage, 90.7, 'Newer models entry must win over older lower models entry');
  assert.strictEqual(mergedOlderLower.models.extramodel.remaining_percentage, 50, 'Missing non-expired model entry may still backfill');
  assert.strictEqual(mergedOlderLower.lsUpdatedAt, now, 'lsUpdatedAt must stay at newer timestamp');
  assert.strictEqual(mergedOlderLower.planTier, 'Google AI Ultra');

  // Bug 1C-no-lsTs: Non-LS snapshot without lsUpdatedAt must preserve prev.lsUpdatedAt
  const noLsTsNext = {
    email: 'user@example.com',
    updatedAt: now + 1000,
    shortTerm: { gemini: { remaining_percentage: 99, reset_time: same5hReset } }
  };
  const mergedPreserveLsTs = mergeQuotaCacheSnapshots(newerUpgradedPrev, noLsTsNext, now);
  assert.strictEqual(mergedPreserveLsTs.lsUpdatedAt, now, 'Incoming snapshot without lsUpdatedAt must preserve prev.lsUpdatedAt');

  // Bug 1D: Newer live LS snapshot with empty shortTerm/weekly (transient RetrieveUserQuotaSummary failure) must still preserve non-expired prev buckets and sanitize fallback modelPools
  const partialNext = {
    email: 'user@example.com',
    updatedAt: now,
    lsUpdatedAt: now,
    shortTerm: {},
    weekly: {},
    modelPools: {}
  };
  const mergedPartial = mergeQuotaCacheSnapshots(pinnedPrev, partialNext, now);
  assert.strictEqual(mergedPartial.weekly.gemini.remaining_percentage, 75.49, 'Non-expired prev weekly must be preserved when incoming weekly is empty');
  assert.strictEqual(mergedPartial.shortTerm.gemini.remaining_percentage, 75.17, 'Non-expired prev shortTerm must be preserved when incoming shortTerm is empty');
  assert.strictEqual(mergedPartial.modelPools.claudeopus55, '3p', 'Valid prev modelPools entry must survive transient empty next.modelPools');
  assert.strictEqual(mergedPartial.modelPools.claudeopus55high, undefined, 'Cross-brand poisoned prev modelPools entry must be stripped even on fallback');

  // Bug 2A: inferModelPoolsFromModels must reject brand-contradicting inferences (Issue #57 exact repro)
  const inferredIssue57 = inferModelPoolsFromModels(
    {
      claudeopus55low: { name: 'Claude Opus 5.5 (Low)', remaining_percentage: 100, reset_time: same5hReset },
      claudeopus55medium: { name: 'Claude Opus 5.5 (Medium)', remaining_percentage: 100, reset_time: same5hReset },
      claudeopus55high: { name: 'Claude Opus 5.5 (High)', remaining_percentage: 100, reset_time: same5hReset },
      claudesonnet55low: { name: 'Claude Sonnet 5.5 (Low)', remaining_percentage: 100, reset_time: same5hReset },
      claudesonnet55medium: { name: 'Claude Sonnet 5.5 (Medium)', remaining_percentage: 100, reset_time: same5hReset },
      claudesonnet55high: { name: 'Claude Sonnet 5.5 (High)', remaining_percentage: 100, reset_time: same5hReset },
      gptoss120b: { name: 'GPT-OSS 120B', remaining_percentage: 100, reset_time: same5hReset },
      openaio3: { name: 'OpenAI o3', remaining_percentage: 100, reset_time: same5hReset },
      anthropicclaude: { name: 'Anthropic Claude', remaining_percentage: 100, reset_time: same5hReset },
      gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 98, reset_time: same5hReset },
      modelplaceholderm601: { name: 'Claude Opus 5.5 (High)', remaining_percentage: 100, reset_time: same5hReset }
    },
    {
      gemini: { remaining_percentage: 98, reset_time: same5hReset },
      '3p': { remaining_percentage: 100 }
    }
  );
  assert.strictEqual(inferredIssue57.claudeopus55low, undefined, 'claudeopus55low must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.claudeopus55medium, undefined, 'claudeopus55medium must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.claudeopus55high, undefined, 'claudeopus55high must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.claudesonnet55low, undefined, 'claudesonnet55low must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.claudesonnet55medium, undefined, 'claudesonnet55medium must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.claudesonnet55high, undefined, 'claudesonnet55high must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.gptoss120b, undefined, 'gptoss120b must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.openaio3, undefined, 'openaio3 must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.anthropicclaude, undefined, 'anthropicclaude must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.modelplaceholderm601, undefined, 'Placeholder key whose entry.name is Claude must never be inferred into gemini');
  assert.strictEqual(inferredIssue57.gemini4neonhigh, 'gemini', 'Same-brand Gemini model must still infer into gemini');

  // Bug 2B: Reverse direction (Gemini/Google model must never be inferred into 3p)
  const inferredReverse = inferModelPoolsFromModels(
    {
      gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 100, reset_time: same5hReset },
      googleflash: { name: 'Google Flash', remaining_percentage: 100, reset_time: same5hReset },
      claudeopus55high: { name: 'Claude Opus 5.5 (High)', remaining_percentage: 97, reset_time: same5hReset }
    },
    {
      gemini: { remaining_percentage: 100 },
      '3p': { remaining_percentage: 98, reset_time: same5hReset }
    }
  );
  assert.strictEqual(inferredReverse.gemini4neonhigh, undefined, 'gemini4neonhigh must never be inferred into 3p');
  assert.strictEqual(inferredReverse.googleflash, undefined, 'googleflash must never be inferred into 3p');
  assert.strictEqual(inferredReverse.claudeopus55high, '3p', 'Same-brand Claude model may infer into 3p');

  // Bug 2C: Unbranded model variant (including placeholder key via entry.name) whose base model is already authoritatively mapped in knownPools must not be inferred into a conflicting pool
  const inferredWithKnownPools = inferModelPoolsFromModels(
    {
      novaprohigh: { name: 'Nova Pro (High)', remaining_percentage: 100, reset_time: same5hReset },
      modelplaceholderm999: { name: 'Nova Pro (High)', remaining_percentage: 100, reset_time: same5hReset },
      brandnewcodename: { name: 'Brand New Codename', remaining_percentage: 98, reset_time: same5hReset }
    },
    {
      gemini: { remaining_percentage: 98, reset_time: same5hReset },
      nova: { remaining_percentage: 100 }
    },
    { novapro: 'nova' }
  );
  assert.strictEqual(inferredWithKnownPools.novaprohigh, undefined, 'Variant of authoritative knownPools entry novapro -> nova must not be inferred into gemini');
  assert.strictEqual(inferredWithKnownPools.modelplaceholderm999, undefined, 'Placeholder key whose entry.name matches knownPools novapro -> nova must not be inferred into gemini');
  assert.strictEqual(inferredWithKnownPools.brandnewcodename, 'gemini', 'Consumed (<100%) unmapped unbranded model may still infer into gemini');

  // Bug 2D: Symmetric sub-pool inference (Gemini 5 Ultra -> ultra, placeholder Claude -> claude) and sub-brand guard (GPT -> claude rejected)
  const inferredDedicatedSubPools = inferModelPoolsFromModels(
    {
      gemini5ultra: { name: 'Gemini 5 Ultra', remaining_percentage: 80, reset_time: same5hReset }
    },
    {
      ultra: { remaining_percentage: 80, reset_time: same5hReset }
    }
  );
  assert.strictEqual(inferredDedicatedSubPools.gemini5ultra, 'ultra', 'Dedicated Gemini sub-pool matching model name must infer cleanly');

  const inferredClaudeSubPool = inferModelPoolsFromModels(
    {
      modelplaceholderm26: { name: 'Claude Opus 5.5 (High)', remaining_percentage: 80, reset_time: same5hReset },
      gptoss120b: { name: 'GPT-OSS 120B', remaining_percentage: 80, reset_time: same5hReset }
    },
    {
      claude: { remaining_percentage: 80, reset_time: same5hReset }
    }
  );
  assert.strictEqual(inferredClaudeSubPool.modelplaceholderm26, 'claude', 'Placeholder key whose entry.name matches claude sub-pool must infer cleanly');
  assert.strictEqual(inferredClaudeSubPool.gptoss120b, undefined, 'GPT model must not infer into a claude-only pool');

  // Bug 2E: Unbranded 100% model must NOT be poisoned into gemini when another non-Argon pool (e.g. 3p) is unused at 100% and omitted reset_time
  const inferredUnusedPoolAmbiguity = inferModelPoolsFromModels(
    {
      deepseekr2high: { name: 'DeepSeek R2 (High)', remaining_percentage: 100, reset_time: same5hReset },
      gemini4neonhigh: { name: 'Gemini 4 Neon (High)', remaining_percentage: 100, reset_time: same5hReset },
      consumedcodename: { name: 'Consumed Codename', remaining_percentage: 98, reset_time: same5hReset }
    },
    {
      gemini: { remaining_percentage: 98, reset_time: same5hReset },
      '3p': { remaining_percentage: 100 }
    }
  );
  assert.strictEqual(inferredUnusedPoolAmbiguity.deepseekr2high, undefined, 'Unbranded 100% model must not be poisoned into gemini when 3p is unused without reset_time');
  assert.strictEqual(inferredUnusedPoolAmbiguity.gemini4neonhigh, 'gemini', 'Same-brand 100% Gemini model still unambiguously infers into gemini (3p is brand-conflicting)');
  assert.strictEqual(inferredUnusedPoolAmbiguity.consumedcodename, 'gemini', 'Consumed (<100%) unbranded model cannot belong to unused 100% 3p pool and infers into gemini');

  // Bug 1E: Cold-start mergeQuotaCacheSnapshots(null, next) must sanitize cross-brand and malformed modelPools (including placeholder keys via models/modelLimits)
  const mergedNoPrev = mergeQuotaCacheSnapshots(null, {
    email: 'cold@example.com',
    updatedAt: now,
    lsUpdatedAt: now,
    models: {
      modelplaceholderm26: { name: 'Claude Opus 5.5 (High)', remaining_percentage: 100 }
    },
    modelLimits: {
      modelplaceholderm418: { displayName: 'Gemini 4 Argon (Medium)', slug: 'gemini-4-argon-medium', limit: 512000 }
    },
    modelPools: {
      gemini4neon: 'gemini',
      claudeopus55: '3p',
      claudeopus55high: 'gemini',
      gemini4hydrogen: '3p',
      modelplaceholderm26: 'gemini',
      modelplaceholderm418: '3p'
    }
  }, now);
  assert.deepStrictEqual(mergedNoPrev.modelPools, { gemini4neon: 'gemini', claudeopus55: '3p' });
  const mergedNoPrevArrayPools = mergeQuotaCacheSnapshots(null, {
    email: 'cold@example.com',
    modelPools: ['invalid']
  }, now);
  assert.deepStrictEqual(mergedNoPrevArrayPools.modelPools, {});

  // Bug 2F: parseModelPools itself must reject cross-brand group descriptions & structured items (including placeholder paired with conflicting displayName)
  const parsedClean = parseModelPools({
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Claude Opus 5.5 (High)',
        models: [
          { displayName: 'Claude Opus 5.5 (High)', model: 'MODEL_PLACEHOLDER_M26' },
          { displayName: 'Gemini 4 Hydrogen', model: 'MODEL_PLACEHOLDER_M525' }
        ],
        buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: same5hReset }]
      },
      {
        displayName: 'Claude Models',
        description: 'Models within this group: Claude Opus 5.5, Gemini 4 Neon',
        models: [
          { displayName: 'Gemini 4 Argon', model: 'MODEL_PLACEHOLDER_M418' },
          { displayName: 'Claude Sonnet 5.5', model: 'MODEL_PLACEHOLDER_M27' }
        ],
        buckets: [{ bucketId: '3p-5h', window: '5h', remainingFraction: 1.0 }]
      }
    ]
  });
  assert.strictEqual(parsedClean.gemini4neon, 'gemini');
  assert.strictEqual(parsedClean.gemini4hydrogen, 'gemini');
  assert.strictEqual(parsedClean.modelplaceholderm525, 'gemini');
  assert.strictEqual(parsedClean.claudeopus55, '3p');
  assert.strictEqual(parsedClean.claudesonnet55, '3p');
  assert.strictEqual(parsedClean.modelplaceholderm27, '3p');
  assert.strictEqual(parsedClean.claudeopus55high, undefined, 'parseModelPools must reject Claude in gemini description');
  assert.strictEqual(parsedClean.modelplaceholderm26, undefined, 'parseModelPools must reject placeholder paired with Claude displayName in gemini group');
  assert.strictEqual(parsedClean.modelplaceholderm418, undefined, 'parseModelPools must reject placeholder paired with Gemini displayName in 3p group');

  // sanitizeModelPools with catalog context strips placeholder cross-brand entries while preserving non-conflicting dedicated sub-pools
  assert.deepStrictEqual(
    sanitizeModelPools(
      { modelplaceholderm26: 'gemini', modelplaceholderm27: 'claude', claudeopus55: '3p' },
      {
        models: {
          modelplaceholderm26: { name: 'Claude Opus 5.5 (High)' },
          modelplaceholderm27: { name: 'Claude Sonnet 5.5 (High)' }
        }
      }
    ),
    { modelplaceholderm27: 'claude', claudeopus55: '3p' }
  );

  console.log("✅ Issue #57 live LS upward update and pool poisoning tests passed.");
}

async function testColdStartCliScriptSanitizesModelPools() {
  console.log("Testing fetch-local-quota.mjs CLI cold start (prev=null) & direct fetchLiveQuotaCache() sanitize modelPools...");
  const same5hReset = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  const thirdParty5hReset = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
      res.end(JSON.stringify({
        userStatus: {
          email: 'coldcli@example.com',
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
            buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.88, resetTime: same5hReset }]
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

  const tempHome = fs.mkdtempSync(join(os.tmpdir(), 'fetch-quota-coldstart-'));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const origTok = process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    // Probe loopback connectivity first so sandbox EPERM is detected cleanly instead of silent child exit
    await requestUserStatus(port, 'tok-cold-cli', '127.0.0.1', false);

    // 1. Direct caller of fetchLiveQuotaCache() must receive clean modelPools (strips polluted description + placeholder via modelLimits, and allows valid 3p inference!)
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'tok-cold-cli';
    const directCache = await fetchLiveQuotaCache();
    assert.ok(directCache, 'Direct fetchLiveQuotaCache() must return live cache');
    assert.deepStrictEqual(
      directCache.modelPools,
      { gemini4neon: 'gemini', claudeopus55: '3p', claudeopus55high: '3p' },
      'Direct fetchLiveQuotaCache() must strip cross-brand pollution (including placeholder via modelLimits) and let valid 3p inference succeed'
    );

    // 2. Cold-start CLI child process (prev=null) writes sanitized modelPools to real_quota_cache.json
    const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fetch-local-quota.mjs');
    const childResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath], {
        env: {
          ...process.env,
          HOME: tempHome,
          USERPROFILE: tempHome,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'tok-cold-cli',
          DISABLE_QUOTA_HOOK: '1'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('fetch-local-quota.mjs timed out'));
      }, 5000);
      child.on('error', err => { clearTimeout(timer); reject(err); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stderr }); });
    });
    assert.strictEqual(childResult.code, 0, `fetch-local-quota.mjs must exit 0, stderr: ${childResult.stderr}`);
    const cacheFile = join(tempHome, '.gemini', 'tmp', 'real_quota_cache.json');
    assert.strictEqual(fs.existsSync(cacheFile), true, 'Cold-start CLI run must write real_quota_cache.json');
    const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.strictEqual(saved.email, 'coldcli@example.com');
    assert.deepStrictEqual(
      saved.modelPools,
      { gemini4neon: 'gemini', claudeopus55: '3p', claudeopus55high: '3p' },
      'Cold-start CLI run (prev=null) must persist sanitized modelPools'
    );
    console.log("✅ fetch-local-quota.mjs CLI cold start & direct fetchLiveQuotaCache() modelPools sanitization passed.");
  } catch (err) {
    if (err?.code === 'EPERM' || err?.message?.includes('EPERM')) {
      console.log("⚠️ Sandbox network restriction detected (EPERM). Cold start CLI test skipped.");
      return;
    }
    throw err;
  } finally {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;
    if (origLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = origLs;
    if (origTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = origTok;
    try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch (_) {}
    try { await new Promise(resolve => server.close(resolve)); } catch (_) {}
  }
}

async function runAll() {
  try {
    testParseWeeklyBucketsUnwrapped();
    testParseWeeklyBucketsWrappedAndCamelCase();
    testMergeQuotaBuckets();
    testAccountSwitchingCacheIsolation();
    testIssue57LiveLsUpwardUpdateAndPoolPoisoning();
    await testColdStartCliScriptSanitizesModelPools();
    testParseModelLimitsAndGeneratorContext();
    testParseModelPoolsAndInference();
    await testHttpEndpointAndEnvDiscovery();
    await testAvailableModelsAndTrajectoryPagination();
    await testConversationTitleResilienceAndPluginLsEnvFallback();
    await testMultiCandidateLsEnvFallbackAndTitleLookup();
    await testDaemonDiscoveryAndProductIsolation();
    console.log("✅ All R0 tests passed successfully!");
  } catch (err) {
    console.error("❌ R0 test failed:", err);
    process.exit(1);
  }
}

runAll();
