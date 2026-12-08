import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  calculateContextUsageAsync,
  computeCacheHitRatePure,
  normalizeUsageSnapshot,
  resolveBestCumulativeUsage,
  shouldPreferTranscriptUsage
} from '../lib/collectors/context.mjs';
import {
  extractDetailedRuntimeContext,
  fetchPaginatedTrajectoryMetadataAsync,
  isSameTurnUsage,
  normalizeRawUsageFields
} from '../lib/collectors/ls-rpc.mjs';
import {
  readLatestTranscriptUsageAsync,
  readTranscriptCumulativeUsageFromFileAsync
} from '../lib/collectors/runtime-model.mjs';

test('normalizeRawUsageFields / computeCacheHitRatePure support camelCase InputTokens and write aliases', () => {
  const camelInputUsage = normalizeRawUsageFields({
    inputTokens: 100,
    outputTokens: 25,
    cacheReadInputTokens: 700,
    cacheCreationInputTokens: 200
  });
  assert.deepEqual(camelInputUsage, {
    inputTokens: 100,
    outputTokens: 25,
    thinkingOutputTokens: 0,
    responseOutputTokens: 0,
    cacheReadTokens: 700,
    cacheCreationTokens: 200
  });

  const writeCamelUsage = normalizeUsageSnapshot({
    inputTokens: 150,
    cacheReadInputTokens: 600,
    cacheWriteInputTokens: 250
  });
  assert.equal(writeCamelUsage?.cacheCreationTokens, 250);
  assert.equal(computeCacheHitRatePure(writeCamelUsage).cacheHitRatePct, 60);

  const writeSnakeInputUsage = normalizeUsageSnapshot({
    input_tokens: 200,
    cache_read_input_tokens: 500,
    cache_write_input_tokens: 300
  });
  assert.equal(writeSnakeInputUsage?.cacheCreationTokens, 300);
  assert.equal(computeCacheHitRatePure(writeSnakeInputUsage).cacheHitRatePct, 50);
});

test('isSameTurnUsage ignores thinking/response split differences while distinguishing distinct turns', () => {
  assert.equal(
    isSameTurnUsage(
      { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 50 },
      { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 50, thinkingOutputTokens: 20, responseOutputTokens: 30 }
    ),
    true
  );
  assert.equal(
    isSameTurnUsage(
      { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 0 },
      { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 42 }
    ),
    true
  );
  assert.equal(
    isSameTurnUsage(
      { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 50 },
      { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 51 }
    ),
    false
  );
  assert.equal(
    isSameTurnUsage(
      { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0 },
      { inputTokens: 400, cacheReadTokens: 600, cacheCreationTokens: 0 }
    ),
    false
  );
});

test('shouldPreferTranscriptUsage resolves causal precedence, same-second truncation, completedAtMs, and eventTs', () => {
  const olderTurn = { inputTokens: 50, cacheReadTokens: 950, cacheCreationTokens: 0, outputTokens: 40, thinkingOutputTokens: 15, responseOutputTokens: 25 };
  const newerTurn = { inputTokens: 400, cacheReadTokens: 600, cacheCreationTokens: 0, outputTokens: 20 };
  const baseSec = Date.parse('2026-12-06T12:00:00Z');

  // 1. 因果序超前：快取是逐字稿中的較早輪次，即使 cacheUpdatedAtMs 晚 30 秒且含 thinkingOutputTokens，仍必須採用逐字稿
  assert.equal(
    shouldPreferTranscriptUsage({
      transcriptUsage: newerTurn,
      transcriptEventTs: baseSec,
      transcriptEarlierUsages: [olderTurn],
      cacheUsage: olderTurn,
      cacheUpdatedAtMs: baseSec + 30_000,
      preferTranscriptOnTie: false
    }),
    true
  );

  // 2. 同輪比對：兩者屬於同一輪且 cache 有 thinkingOutputTokens 拆解，優先保留 cache
  assert.equal(
    shouldPreferTranscriptUsage({
      transcriptUsage: { inputTokens: 50, cacheReadTokens: 950, cacheCreationTokens: 0, outputTokens: 40 },
      transcriptEventTs: baseSec,
      cacheUsage: olderTurn,
      cacheUpdatedAtMs: baseSec - 10_000,
      preferTranscriptOnTie: true
    }),
    false
  );

  // 3. 同秒整秒截斷校正：created_at 為 .000，cacheUpdatedAtMs 為同秒 .450，應由 transcript 勝出
  assert.equal(
    shouldPreferTranscriptUsage({
      transcriptUsage: newerTurn,
      transcriptEventTs: baseSec,
      cacheUsage: { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 10 },
      cacheUpdatedAtMs: baseSec + 450,
      preferTranscriptOnTie: false
    }),
    true
  );

  // 4. 跨秒（+1000ms）且無因果證據時，cache 仍勝出
  assert.equal(
    shouldPreferTranscriptUsage({
      transcriptUsage: newerTurn,
      transcriptEventTs: baseSec,
      cacheUsage: { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 10 },
      cacheUpdatedAtMs: baseSec + 1000,
      preferTranscriptOnTie: false
    }),
    false
  );

  // 5. completedAtMs 補正慢思考倒掛
  assert.equal(
    shouldPreferTranscriptUsage({
      transcriptUsage: newerTurn,
      transcriptEventTs: baseSec,
      transcriptCompletedAtMs: baseSec + 8000,
      cacheUsage: { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 10 },
      cacheUpdatedAtMs: baseSec + 5000,
      preferTranscriptOnTie: false
    }),
    true
  );

  // 6. eventTs 同基準仲裁優先於輪詢 updatedAt
  assert.equal(
    shouldPreferTranscriptUsage({
      transcriptUsage: newerTurn,
      transcriptEventTs: baseSec + 5000,
      cacheUsage: { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 10 },
      cacheEventTs: baseSec + 2000,
      cacheUpdatedAtMs: baseSec + 99_000,
      preferTranscriptOnTie: false
    }),
    true
  );
  assert.equal(
    shouldPreferTranscriptUsage({
      transcriptUsage: newerTurn,
      transcriptEventTs: baseSec + 2000,
      cacheUsage: { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 10 },
      cacheEventTs: baseSec + 5000,
      cacheUpdatedAtMs: baseSec + 1000,
      preferTranscriptOnTie: true
    }),
    false
  );
});

test('calculateContextUsageAsync and readLatestTranscriptUsageAsync handle polling inversion, GENERIC completedAtMs, USER_INPUT boundary, and runtime_usage_event_at', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-hit-unit-'));
  try {
    const tmpDir = path.join(tmpHome, '.gemini', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });

    // Case A: runtime_usage 較舊但因輪詢延遲落盤導致 updated_at 晚 30 秒，因果序必須讓 transcript 勝出
    const convInversion = 'conv-inversion';
    const logsInversion = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convInversion, '.system_generated', 'logs');
    fs.mkdirSync(logsInversion, { recursive: true });
    const t0 = Date.parse('2026-12-06T12:00:00Z');
    const t1 = Date.parse('2026-12-06T12:01:00Z');
    fs.writeFileSync(path.join(logsInversion, 'transcript.jsonl'), [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        input_tokens: 50,
        cache_read_tokens: 950,
        output_tokens: 30,
        created_at: new Date(t0).toISOString()
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        input_tokens: 450,
        cache_read_tokens: 550,
        output_tokens: 20,
        created_at: new Date(t1).toISOString()
      })
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(path.join(tmpDir, `ctx_${convInversion}.json`), JSON.stringify({
      context_window_size: 256000,
      runtime_usage: {
        inputTokens: 50,
        cacheReadTokens: 950,
        cacheCreationTokens: 0,
        outputTokens: 30,
        thinkingOutputTokens: 12,
        responseOutputTokens: 18
      },
      runtime_usage_updated_at: t1 + 30_000
    }), 'utf8');

    const resInversion = await calculateContextUsageAsync({}, convInversion, {}, {}, { homeDir: tmpHome, allowTranscriptFallback: true });
    assert.equal(Number(resInversion.cacheHitRatePct?.toFixed(1)), 55);

    // Case B: GENERIC 工具步驟設定 completedAtMs；USER_INPUT 不可被當作完成時間
    const convBoundary = 'conv-boundary';
    const logsBoundary = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convBoundary, '.system_generated', 'logs');
    fs.mkdirSync(logsBoundary, { recursive: true });
    const trGenericPath = path.join(logsBoundary, 'transcript.jsonl');
    fs.writeFileSync(trGenericPath, [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        input_tokens: 100,
        cache_read_tokens: 900,
        output_tokens: 15,
        created_at: '2026-12-06T12:00:00Z'
      }),
      JSON.stringify({
        type: 'GENERIC',
        source: 'MODEL',
        created_at: '2026-12-06T12:00:12Z'
      })
    ].join('\n') + '\n', 'utf8');
    const trWithGeneric = await readLatestTranscriptUsageAsync({ conversationId: convBoundary, homeDir: tmpHome });
    assert.equal(trWithGeneric?.completedAtMs, Date.parse('2026-12-06T12:00:12Z'));

    fs.writeFileSync(trGenericPath, [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        input_tokens: 100,
        cache_read_tokens: 900,
        output_tokens: 15,
        created_at: '2026-12-06T12:00:00Z'
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-06T12:05:00Z'
      })
    ].join('\n') + '\n', 'utf8');
    const trWithUserInput = await readLatestTranscriptUsageAsync({ conversationId: convBoundary, homeDir: tmpHome });
    assert.equal(trWithUserInput?.completedAtMs, 0);

    // Case C: runtime_usage_event_at 存在且晚於 transcript.created_at 時，由 runtime_usage 勝出
    const convEvent = 'conv-event-at';
    const logsEvent = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convEvent, '.system_generated', 'logs');
    fs.mkdirSync(logsEvent, { recursive: true });
    fs.writeFileSync(path.join(logsEvent, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      input_tokens: 500,
      cache_read_tokens: 500,
      output_tokens: 10,
      created_at: '2026-12-06T12:00:00Z'
    }) + '\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, `ctx_${convEvent}.json`), JSON.stringify({
      context_window_size: 256000,
      runtime_usage: { inputTokens: 200, cacheReadTokens: 800, cacheCreationTokens: 0, outputTokens: 20 },
      runtime_usage_event_at: Date.parse('2026-12-06T12:00:05Z'),
      runtime_usage_updated_at: Date.parse('2026-12-06T12:00:06Z')
    }), 'utf8');
    const resEvent = await calculateContextUsageAsync({}, convEvent, {}, {}, { homeDir: tmpHome, allowTranscriptFallback: true });
    assert.equal(resEvent.cacheHitRatePct, 80);

    // Case D: extractDetailedRuntimeContext 支援 protobuf timestamp 與 camelCase InputTokens
    const detailed = extractDetailedRuntimeContext({
      generatorMetadata: [{
        chatModel: {
          modelDisplayName: 'Claude Opus',
          chatStartMetadata: {
            createdAt: { seconds: '1765022400', nanos: 500000000 }
          },
          usage: {
            inputTokens: 100,
            cacheReadInputTokens: 700,
            cacheCreationInputTokens: 200,
            outputTokens: 30
          }
        }
      }]
    });
    assert.equal(detailed.usageEventTimestampMs, 1765022400500);
    assert.equal(detailed.usage?.cacheReadTokens, 700);
    assert.equal(detailed.usage?.cacheCreationTokens, 200);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('fetchPaginatedTrajectoryMetadataAsync settles prefix across pages and streaming re-reads without double counting', async () => {
  const mkItem = (inputTokens, cacheReadTokens, outputTokens = 10, cacheCreationTokens = 0) => ({
    chatModel: {
      modelDisplayName: 'Gemini 3.8 Flash (High)',
      usage: { inputTokens, cacheReadTokens, cacheCreationTokens, outputTokens }
    }
  });

  // 1. Single page with 3 turns settles turns 0..1 and keeps turn 2 pending
  const page1Items = [mkItem(100, 900, 10), mkItem(200, 800, 20), mkItem(500, 500, 10)];
  const res1 = await fetchPaginatedTrajectoryMetadataAsync({
    port: 1234,
    csrfToken: 'tok',
    conversationId: 'conv-pag-cum',
    startOffset: 0,
    requestFn: async (_p, _t, _c, offset) => ({
      generatorMetadata: offset === 0 ? page1Items : []
    })
  });
  assert.equal(res1.rpcOk, true);
  assert.equal(res1.nextOffset, 3);
  assert.equal(res1.settledCount, 2);
  assert.equal(res1.settledCumulativeUsage?.turnCount, 2);
  assert.equal(res1.settledCumulativeUsage?.cacheReadTokens, 1700);
  assert.equal(res1.settledCumulativeUsage?.inputTokens, 300);
  assert.equal(res1.cumulativeUsage?.turnCount, 3);
  assert.equal(res1.cumulativeUsage?.cacheReadTokens, 2200);
  assert.equal(res1.cumulativeUsage?.inputTokens, 800);

  // 2. Resume at offset = settledCount (2): turn 2 streams updated outputTokens=35, turn 3 arrives -> zero double counting
  const offsetsResumed = [];
  const res2 = await fetchPaginatedTrajectoryMetadataAsync({
    port: 1234,
    csrfToken: 'tok',
    conversationId: 'conv-pag-cum',
    startOffset: res1.settledCount,
    initialTelemetry: res1.telemetry,
    initialSettledCount: res1.settledCount,
    initialSettledCumulative: res1.settledCumulativeUsage,
    requestFn: async (_p, _t, _c, offset) => {
      offsetsResumed.push(offset);
      if (offset === 2) {
        return { generatorMetadata: [mkItem(500, 500, 35), mkItem(200, 800, 15)] };
      }
      return { generatorMetadata: [] };
    }
  });
  assert.deepEqual(offsetsResumed, [2]);
  assert.equal(res2.nextOffset, 4);
  assert.equal(res2.settledCount, 3);
  assert.equal(res2.settledCumulativeUsage?.turnCount, 3);
  assert.equal(res2.settledCumulativeUsage?.cacheReadTokens, 2200);
  assert.equal(res2.cumulativeUsage?.turnCount, 4);
  assert.equal(res2.cumulativeUsage?.cacheReadTokens, 3000);
  assert.equal(res2.cumulativeUsage?.inputTokens, 1000);
  assert.equal(res2.cumulativeUsage?.outputTokens, 80);

  // 3. Multi-page boundary: page 0 returns 256 items, page 1 returns 1 item -> nextOffset=257, settledCount=256
  const fullPage0 = Array.from({ length: 256 }, () => mkItem(10, 90, 1));
  const fullPage1 = [mkItem(50, 50, 2)];
  const multiRes = await fetchPaginatedTrajectoryMetadataAsync({
    port: 1234,
    csrfToken: 'tok',
    conversationId: 'conv-pag-256',
    startOffset: 0,
    requestFn: async (_p, _t, _c, offset) => {
      if (offset === 0) return { generatorMetadata: fullPage0 };
      if (offset === 256) return { generatorMetadata: fullPage1 };
      return { generatorMetadata: [] };
    }
  });
  assert.equal(multiRes.nextOffset, 257);
  assert.equal(multiRes.settledCount, 256);
  assert.equal(multiRes.settledCumulativeUsage?.turnCount, 256);
  assert.equal(multiRes.settledCumulativeUsage?.cacheReadTokens, 256 * 90);
  assert.equal(multiRes.cumulativeUsage?.turnCount, 257);
  assert.equal(multiRes.cumulativeUsage?.cacheReadTokens, 256 * 90 + 50);
  assert.equal(multiRes.cumulativeUsage?.inputTokens, 256 * 10 + 50);
});

test('readTranscriptCumulativeUsageFromFileAsync tracks byteOffset incrementally, handles torn lines and truncation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-cum-offset-'));
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const line1 = JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, cache_read_tokens: 900, output_tokens: 10 }) + '\n';
    const line2 = JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 500, cache_read_tokens: 500, output_tokens: 20 }) + '\n';
    fs.writeFileSync(trPath, line1 + line2, 'utf8');

    const s1 = await readTranscriptCumulativeUsageFromFileAsync(trPath);
    assert.equal(s1?.changed, true);
    assert.equal(s1?.byteOffset, Buffer.byteLength(line1 + line2, 'utf8'));
    assert.equal(s1?.cumulativeUsage?.turnCount, 2);
    assert.equal(s1?.cumulativeUsage?.cacheReadTokens, 1400);

    // Unchanged file skips parsing
    const sUnchanged = await readTranscriptCumulativeUsageFromFileAsync(trPath, s1);
    assert.equal(sUnchanged?.changed, false);
    assert.equal(sUnchanged?.cumulativeUsage?.cacheReadTokens, 1400);

    // Unterminated trailing JSON line contributes to cumulativeUsage without advancing byteOffset or settledCumulativeUsage
    const tornLine = JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 200, cache_read_tokens: 800, output_tokens: 5 });
    fs.appendFileSync(trPath, tornLine, 'utf8');
    const sTorn = await readTranscriptCumulativeUsageFromFileAsync(trPath, sUnchanged);
    assert.equal(sTorn?.byteOffset, s1?.byteOffset);
    assert.equal(sTorn?.settledCumulativeUsage?.turnCount, 2);
    assert.equal(sTorn?.cumulativeUsage?.turnCount, 3);
    assert.equal(sTorn?.cumulativeUsage?.cacheReadTokens, 2200);

    // Completing newline settles line 3 without double counting
    fs.appendFileSync(trPath, '\n', 'utf8');
    const sCompleted = await readTranscriptCumulativeUsageFromFileAsync(trPath, sTorn);
    assert.equal(sCompleted?.byteOffset, Buffer.byteLength(line1 + line2 + tornLine + '\n', 'utf8'));
    assert.equal(sCompleted?.settledCumulativeUsage?.turnCount, 3);
    assert.equal(sCompleted?.cumulativeUsage?.turnCount, 3);
    assert.equal(sCompleted?.cumulativeUsage?.cacheReadTokens, 2200);

    // Truncation/rewrite resets byteOffset and recomputes from byte 0
    const shortRewrite = JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 50, cache_read_tokens: 150, output_tokens: 3 }) + '\n';
    fs.writeFileSync(trPath, shortRewrite, 'utf8');
    const sTrunc = await readTranscriptCumulativeUsageFromFileAsync(trPath, sCompleted);
    assert.equal(sTrunc?.byteOffset, Buffer.byteLength(shortRewrite, 'utf8'));
    assert.equal(sTrunc?.cumulativeUsage?.turnCount, 1);
    assert.equal(sTrunc?.cumulativeUsage?.cacheReadTokens, 150);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveBestCumulativeUsage and calculateContextUsageAsync compute cumulative cache hit rate, respect gating, and accumulate meta.current_usage', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cum-ctx-'));
  try {
    // 1. resolveBestCumulativeUsage precedence & monotonic behavior
    const lsCum = { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, turnCount: 2 };
    const trCum = { inputTokens: 200, cacheReadTokens: 800, cacheCreationTokens: 0, turnCount: 2 };
    const metaCum = { inputTokens: 300, cacheReadTokens: 700, cacheCreationTokens: 0, turnCount: 2 };
    const higherMetaCum = { inputTokens: 300, cacheReadTokens: 700, cacheCreationTokens: 0, turnCount: 3 };
    assert.equal(resolveBestCumulativeUsage({ lsCumulative: lsCum, transcriptCumulative: trCum, metaCumulative: metaCum, isLiveLs: true })?.cacheReadTokens, 900);
    assert.equal(resolveBestCumulativeUsage({ lsCumulative: null, transcriptCumulative: trCum, metaCumulative: metaCum, isLiveLs: true })?.cacheReadTokens, 800);
    assert.equal(resolveBestCumulativeUsage({ lsCumulative: null, transcriptCumulative: trCum, metaCumulative: higherMetaCum, isLiveLs: true })?.turnCount, 3);
    assert.equal(resolveBestCumulativeUsage({ lsCumulative: null, transcriptCumulative: null, metaCumulative: higherMetaCum, isLiveLs: false })?.turnCount, 3);

    // 2. Transcript multi-turn with includeCumulativeCacheHit gating
    const convTr = 'conv-cum-gating';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convTr, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', input_tokens: 100, cache_read_tokens: 900, created_at: '2026-12-06T12:00:00Z' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', input_tokens: 500, cache_read_tokens: 500, created_at: '2026-12-06T12:01:00Z' })
    ].join('\n') + '\n', 'utf8');

    const resGatedOff = await calculateContextUsageAsync({}, convTr, {}, {}, {
      homeDir: tmpHome,
      allowTranscriptFallback: true,
      includeCumulativeCacheHit: false
    });
    assert.equal(resGatedOff.cacheHitRatePct, 50);
    assert.equal(resGatedOff.cacheHitTotalRatePct, null);

    const resGatedOn = await calculateContextUsageAsync({}, convTr, {}, {}, {
      homeDir: tmpHome,
      allowTranscriptFallback: true,
      includeCumulativeCacheHit: true
    });
    assert.equal(resGatedOn.cacheHitRatePct, 50);
    assert.equal(resGatedOn.cacheHitTotalRatePct, 70);
    assert.equal(resGatedOn.cumulativeUsage?.turnCount, 2);

    // 3. meta.current_usage accumulation across distinct turns & idempotency on repeat
    const convMeta = 'conv-cum-meta';
    const rMeta1 = await calculateContextUsageAsync({
      context_window: { context_window_size: 256000, current_usage: { input_tokens: 100, cache_read_input_tokens: 900 } }
    }, convMeta, {}, {}, { homeDir: tmpHome, allowTranscriptFallback: false, includeCumulativeCacheHit: true });
    assert.equal(rMeta1.cacheHitRatePct, 90);
    assert.equal(rMeta1.cacheHitTotalRatePct, 90);

    // Repeat identical turn must NOT double-count
    const rMetaRepeat = await calculateContextUsageAsync({
      context_window: { context_window_size: 256000, current_usage: { input_tokens: 100, cache_read_input_tokens: 900 } }
    }, convMeta, {}, {}, { homeDir: tmpHome, allowTranscriptFallback: false, includeCumulativeCacheHit: true });
    assert.equal(rMetaRepeat.cumulativeUsage?.turnCount, 1);
    assert.equal(rMetaRepeat.cacheHitTotalRatePct, 90);

    // New turn accumulates cleanly (900+500)/(1000+1000) = 70%
    const rMeta2 = await calculateContextUsageAsync({
      context_window: { context_window_size: 256000, current_usage: { input_tokens: 500, cache_read_input_tokens: 500 } }
    }, convMeta, {}, {}, { homeDir: tmpHome, allowTranscriptFallback: false, includeCumulativeCacheHit: true });
    assert.equal(rMeta2.cacheHitRatePct, 50);
    assert.equal(rMeta2.cacheHitTotalRatePct, 70);
    assert.equal(rMeta2.cumulativeUsage?.turnCount, 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
