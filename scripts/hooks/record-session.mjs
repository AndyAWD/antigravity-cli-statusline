import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyOrchestratorModelRole,
  isOrchestratorModelName,
  isOrchestratorWorkerModel
} from '../../skills/agy-cli-statusline/scripts/lib/collectors/runtime-model.mjs';
import { maybeAutoSyncCliHooksSync } from '../../skills/agy-cli-statusline/scripts/lib/core/cli-deploy.mjs';
import {
  readJsonSafeSync,
  writeFileSyncAndVerifyNoBOM
} from '../../skills/agy-cli-statusline/scripts/lib/core/fs-utils.mjs';
import { sanitizeConversationId } from '../../skills/agy-cli-statusline/scripts/lib/core/normalize.mjs';
import { sanitizeConversationTitle } from '../../skills/agy-cli-statusline/scripts/lib/renderers/ansi.mjs';

const PLUGIN_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const MAX_SESSIONS = 20;

function readStdinAsyncWithLimit(timeoutMs = 200) {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolve) => {
    let settled = false;
    let data = '';
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      try { process.stdin.pause(); } catch (_) {}
      resolve(data.replace(/^\uFEFF/, ''));
    };
    const onData = (chunk) => {
      data += chunk;
    };
    const onEnd = () => finish();
    const onError = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', onData);
      process.stdin.on('end', onEnd);
      process.stdin.on('error', onError);
    } catch (_) {
      finish();
    }
  });
}

function writeAtomicWithRetry(filePath, content, mode) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSyncAndVerifyNoBOM(filePath, content);
      if (mode !== undefined && process.platform !== 'win32') {
        try { fs.chmodSync(filePath, mode); } catch (_) {}
      }
      return true;
    } catch (err) {
      if (attempt < 2 && err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
        const until = Date.now() + 15 * (attempt + 1);
        while (Date.now() < until) { /* short spin for Windows file lock */ }
        continue;
      }
      return false;
    }
  }
  return false;
}

function deriveAgentState(eventName, payload) {
  if (eventName === 'SessionStart') return 'initializing';
  if (eventName === 'PreInvocation' || eventName === 'PostInvocation') return 'working';
  if (eventName === 'Stop') {
    if (payload && typeof payload.error === 'string' && payload.error.trim()) {
      return 'error';
    }
    return payload?.fullyIdle === false ? 'working' : 'idle';
  }
  return 'idle';
}

async function main() {
  let eventName = String(process.argv[2] || '').trim() || 'Unknown';
  try {
    const rawStdin = await readStdinAsyncWithLimit(200);
    let payload = {};
    if (rawStdin.trim()) {
      try {
        const parsed = JSON.parse(rawStdin);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed;
        }
      } catch (_) {}
    }
    if (eventName === 'Unknown' && typeof payload.hookEventName === 'string' && payload.hookEventName.trim()) {
      eventName = payload.hookEventName.trim();
    }

    const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
    const dataDir =
      (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim())
        ? process.env.PLUGIN_DATA.trim()
        : path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'antigravity-cli-statusline');

    fs.mkdirSync(dataDir, { recursive: true });

    const convId = sanitizeConversationId(payload.conversationId || payload.conversation_id || payload.sessionId || payload.session_id || '');
    const rootConvId = sanitizeConversationId(payload.rootConversationId || payload.root_conversation_id || '');
    const isSubagent = Boolean(rootConvId && convId && rootConvId !== convId);
    if (convId) {
      const sessionsPath = path.join(dataDir, 'sessions.json');
      const existing = readJsonSafeSync(sessionsPath) || {};
      const prevMap = (existing.sessions && typeof existing.sessions === 'object' && !Array.isArray(existing.sessions))
        ? existing.sessions
        : {};
      const prevEntry = (prevMap[convId] && typeof prevMap[convId] === 'object') ? prevMap[convId] : {};

      const workspacePaths = Array.isArray(payload.workspacePaths)
        ? payload.workspacePaths.filter(p => typeof p === 'string' && p.trim())
        : (Array.isArray(prevEntry.workspacePaths) ? prevEntry.workspacePaths : []);

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const incomingModel = (typeof payload.modelName === 'string' && payload.modelName.trim())
        ? payload.modelName.trim()
        : '';
      let nextPlannerModel = typeof prevEntry.lastPlannerModel === 'string' ? prevEntry.lastPlannerModel : '';
      let nextPlannerUpdatedAt = Number(prevEntry.lastPlannerUpdatedAt || 0) || 0;
      if (incomingModel) {
        const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
        const isPlaceholder = /^MODEL_/i.test(incomingModel);
        const quotaCache = isPlaceholder
          ? (
              readJsonSafeSync(path.join(dataDir, 'quota_cache.json')) ||
              readJsonSafeSync(path.join(homeDir, '.gemini', 'tmp', 'real_quota_cache.json'))
            )
          : null;
        const hasCatalogMatch = !isPlaceholder || Boolean(
          quotaCache?.modelLimits &&
          typeof quotaCache.modelLimits === 'object' &&
          (
            quotaCache.modelLimits[incomingModel.replace(/[^a-z0-9]/gi, '').toLowerCase()] ||
            Object.values(quotaCache.modelLimits).some(
              e => e && typeof e === 'object' && (e.model === incomingModel || e.id === incomingModel)
            )
          )
        );
        if (!isOrchestratorModelName(incomingModel, quotaCache) && !isOrchestratorWorkerModel(incomingModel, quotaCache)) {
          const cliSettings = readJsonSafeSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')) ||
            readJsonSafeSync(path.join(homeDir, '.gemini', 'settings.json'));
          const role = cliSettings ? classifyOrchestratorModelRole(incomingModel, cliSettings, quotaCache) : 'planner';
          if (role !== 'executor' && (!isPlaceholder || hasCatalogMatch || !nextPlannerModel)) {
            nextPlannerModel = incomingModel;
            nextPlannerUpdatedAt = nowMs;
          }
        }
      }

      const incomingTitle = sanitizeConversationTitle(payload.conversationTitle) ||
        sanitizeConversationTitle(payload.conversation_title);
      const nextConversationTitle = incomingTitle || sanitizeConversationTitle(prevEntry.conversationTitle);

      const updatedEntry = {
        ...prevEntry,
        conversationId: convId,
        ...(nextConversationTitle ? { conversationTitle: nextConversationTitle } : {}),
        workspacePaths,
        cwd: (typeof payload.cwd === 'string' && payload.cwd.trim()) ? payload.cwd.trim() : (prevEntry.cwd || ''),
        transcriptPath: (typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim())
          ? payload.transcriptPath.trim()
          : (prevEntry.transcriptPath || ''),
        artifactDirectoryPath: (typeof payload.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim())
          ? payload.artifactDirectoryPath.trim()
          : (prevEntry.artifactDirectoryPath || ''),
        modelName: incomingModel || (prevEntry.modelName || ''),
        lastPlannerModel: nextPlannerModel,
        lastPlannerUpdatedAt: nextPlannerUpdatedAt,
        agentState: deriveAgentState(eventName, payload),
        lastHookEvent: eventName,
        lastHookAt: nowIso,
        updatedAt: nowMs
      };

      if (typeof payload.invocationNum === 'number') updatedEntry.invocationNum = payload.invocationNum;
      if (typeof payload.initialNumSteps === 'number') updatedEntry.initialNumSteps = payload.initialNumSteps;
      if (typeof payload.executionNum === 'number') updatedEntry.executionNum = payload.executionNum;
      if (typeof payload.terminationReason === 'string') updatedEntry.terminationReason = payload.terminationReason;
      if (typeof payload.fullyIdle === 'boolean') updatedEntry.fullyIdle = payload.fullyIdle;
      if (typeof payload.error === 'string' && payload.error) {
        updatedEntry.error = payload.error;
      } else {
        delete updatedEntry.error;
      }
      if (isSubagent) {
        updatedEntry.isSubagent = true;
        updatedEntry.rootConversationId = rootConvId;
      } else {
        delete updatedEntry.isSubagent;
        delete updatedEntry.rootConversationId;
      }

      prevMap[convId] = updatedEntry;
      const prevLatestId = sanitizeConversationId(existing.latestConversationId || '');
      const prevLatestEntry = prevLatestId ? prevMap[prevLatestId] : null;
      const hasOtherActiveRoot = Boolean(
        isSubagent &&
        prevLatestId &&
        prevLatestId !== rootConvId &&
        prevLatestEntry &&
        !prevLatestEntry.isSubagent
      );
      if (isSubagent && !hasOtherActiveRoot && prevMap[rootConvId] && typeof prevMap[rootConvId] === 'object') {
        prevMap[rootConvId] = {
          ...prevMap[rootConvId],
          updatedAt: Math.max(Number(prevMap[rootConvId].updatedAt || 0), nowMs)
        };
      }

      // 依主對話優先 + updatedAt 裁剪至最近 20 筆對話，防止多子代理擠掉主對話
      const sortedEntries = Object.entries(prevMap)
        .filter(([, v]) => v && typeof v === 'object')
        .sort((a, b) => {
          const subDiff = (a[1].isSubagent ? 1 : 0) - (b[1].isSubagent ? 1 : 0);
          if (subDiff !== 0) return subDiff;
          return Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0);
        })
        .slice(0, MAX_SESSIONS);

      const prunedSessions = {};
      for (const [k, v] of sortedEntries) {
        prunedSessions[k] = v;
      }

      const nextLatestConversationId = isSubagent
        ? (hasOtherActiveRoot ? prevLatestId : rootConvId)
        : convId;
      writeAtomicWithRetry(sessionsPath, JSON.stringify({
        version: 1,
        latestConversationId: nextLatestConversationId,
        lastHookEvent: eventName,
        lastHookAt: nowIso,
        sessions: prunedSessions
      }, null, 2));
    }

    const lsAddr = typeof process.env.ANTIGRAVITY_LS_ADDRESS === 'string' ? process.env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
    const csrfToken = typeof process.env.ANTIGRAVITY_CSRF_TOKEN === 'string' ? process.env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
    if (lsAddr && csrfToken) {
      writeAtomicWithRetry(
        path.join(dataDir, 'ls_env.json'),
        JSON.stringify({
          ls_address: lsAddr,
          csrf_token: csrfToken,
          updatedAt: Date.now()
        }, null, 2),
        0o600
      );
    }

    const hookHomeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
    maybeAutoSyncCliHooksSync({
      homeDir: hookHomeDir,
      pluginRootDir: PLUGIN_ROOT_DIR,
      verifyContentHashes: false
    });
  } catch (_) {
    // fail-open: 絕對不阻塞代理迴圈
  }

  if (eventName === 'Stop') {
    process.stdout.write('{"decision":"allow"}\n');
  } else {
    process.stdout.write('{}\n');
  }
  process.exit(0);
}

main();
