import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  countArtifactsInDirAsync,
  discoverRecentBrainSessionsAsync,
  readTranscriptSummaryAsync
} from '../mcp/transcript-reader.mjs';

test('readTranscriptSummaryAsync parses tail, ignores torn final line, and infers tool_use/idle', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-test-'));
  try {
    const trPath = path.join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-hydrogen-high',
        created_at: '2026-11-23T13:12:00Z',
        tool_calls: [{ name: 'run_command', args: { toolSummary: '"Run tests"' } }]
      }),
      '{"broken_torn_line": '
    ];
    fs.writeFileSync(trPath, lines.join('\n'), 'utf8');

    const summary = await readTranscriptSummaryAsync(trPath);
    assert.equal(summary.exists, true);
    assert.equal(summary.stepCount >= 2, true);
    assert.equal(summary.derivedAgentState, 'tool_use');
    assert.equal(summary.lastToolName, 'run_command');
    assert.equal(summary.lastToolSummary, 'Run tests');
    assert.equal(summary.lastModel, 'gemini-4-hydrogen-high');
    assert.equal(summary.lastModelHasThinking, false);

    fs.appendFileSync(trPath, '\n' + JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }) + '\n', 'utf8');
    const idleSummary = await readTranscriptSummaryAsync(trPath);
    assert.equal(idleSummary.derivedAgentState, 'idle');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readTranscriptSummaryAsync falls back from oversized transcript_full.jsonl to compact transcript.jsonl and detects Orchestrator signal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-full-'));
  try {
    const fullPath = path.join(dir, 'transcript_full.jsonl');
    const compactPath = path.join(dir, 'transcript.jsonl');
    const hugePadding = 'y'.repeat(80 * 1024);

    fs.writeFileSync(fullPath, [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        created_at: '2026-11-23T14:00:00Z',
        tool_calls: [{ name: 'exit_plan_mode', args: {} }]
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        content: hugePadding
      })
    ].join('\n'), 'utf8');

    fs.writeFileSync(compactPath, [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        created_at: '2026-11-23T14:00:00Z',
        tool_calls: [{ name: 'exit_plan_mode', args: {} }]
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        content: 'truncated'
      })
    ].join('\n'), 'utf8');

    const summary = await readTranscriptSummaryAsync(fullPath);
    assert.equal(summary.exists, true);
    assert.equal(summary.lastModel, 'gemini-4-neon-high');
    assert.equal(summary.hasOrchestratorSignal, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('countArtifactsInDirAsync and discoverRecentBrainSessionsAsync work across products', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-test-'));
  try {
    const convId = '12345678-abcd-ef01-2345-6789abcdef01';
    const convDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', convId);
    fs.mkdirSync(path.join(convDir, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(convDir, 'plan.md.metadata.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(convDir, 'walkthrough.md.metadata.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl'), '{"type":"USER_INPUT"}\n', 'utf8');

    assert.equal(await countArtifactsInDirAsync(convDir), 2);
    const sessions = await discoverRecentBrainSessionsAsync(tmpHome, 5);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].conversationId, convId);
    assert.equal(sessions[0].product, 'antigravity');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('readTranscriptSummaryAsync extracts lastUsage, timestamp, cache_write_tokens and merges expanded fallback cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tr-usage-'));
  try {
    const trPath = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(trPath, [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M1',
        input_tokens: 400,
        output_tokens: 30,
        cache_read_tokens: 600,
        cache_creation_tokens: 0,
        created_at: '2026-12-01T10:00:00Z'
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M1',
        input_tokens: 40,
        output_tokens: 25,
        thinking_output_tokens: 10,
        response_output_tokens: 15,
        cache_read_tokens: 910,
        cache_write_tokens: 50,
        created_at: '2026-12-01T10:05:00Z'
      })
    ].join('\n') + '\n', 'utf8');

    const summary = await readTranscriptSummaryAsync(trPath);
    assert.deepEqual(summary.lastUsage, {
      inputTokens: 40,
      outputTokens: 25,
      thinkingOutputTokens: 10,
      responseOutputTokens: 15,
      cacheReadTokens: 910,
      cacheCreationTokens: 50
    });
    assert.equal(summary.lastUsageTimestampMs, Date.parse('2026-12-01T10:05:00Z'));

    // When transcript_full.jsonl > 64 KB has earlier planner/orchestrator signals and compact transcript.jsonl has only usage (no lastPlannerModel),
    // merging must NOT clobber expanded.lastPlannerModel or hasOrchestratorSignal
    const mergeDir = path.join(dir, 'merge-expanded');
    fs.mkdirSync(mergeDir, { recursive: true });
    fs.writeFileSync(path.join(mergeDir, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE',
      input_tokens: 40,
      output_tokens: 25,
      thinking_output_tokens: 10,
      response_output_tokens: 15,
      cache_read_tokens: 910,
      cache_write_tokens: 50,
      created_at: '2026-12-01T10:05:00Z'
    }) + '\n', 'utf8');
    const fullPath = path.join(mergeDir, 'transcript_full.jsonl');
    const padText = 'x'.repeat(512);
    const earlyLines = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-3.5-pro',
        tool_calls: [{ name: 'exit_plan_mode' }],
        created_at: '2026-12-01T10:00:00Z'
      }),
      ...Array.from({ length: 160 }, (_, idx) => JSON.stringify({
        type: 'GENERIC',
        note: `${idx}-${padText}`
      }))
    ];
    fs.writeFileSync(fullPath, earlyLines.join('\n') + '\n', 'utf8');
    const fullSummary = await readTranscriptSummaryAsync(fullPath);
    assert.deepEqual(fullSummary.lastUsage, summary.lastUsage);
    assert.equal(fullSummary.lastUsageTimestampMs, Date.parse('2026-12-01T10:05:00Z'));
    assert.equal(fullSummary.lastPlannerModel, 'gemini-3.5-pro', 'Compact fallback must not clobber expanded lastPlannerModel');
    assert.equal(fullSummary.hasOrchestratorSignal, true, 'Compact fallback must not clobber expanded hasOrchestratorSignal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
