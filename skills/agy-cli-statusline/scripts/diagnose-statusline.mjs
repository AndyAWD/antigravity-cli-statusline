#!/usr/bin/env node
import { readFileSync, existsSync, statSync, realpathSync } from 'fs';
import { join, dirname, resolve, isAbsolute } from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import {
  hasBOM,
  sha256FileSync,
  sha256String,
  readJsonSafeSync,
  listMjsFilesRecursiveSync,
  isDirectExecution as coreIsDirectExecution
} from './lib/core/fs-utils.mjs';
import {
  LAUNCHER_FILES,
  extractExecutableFromCommand,
  normalizeLauncherContent
} from './lib/core/cli-deploy.mjs';
import {
  getLegacyCliUpdateCachePath,
  getSharedUpdateCachePath
} from './lib/collectors/plugin-update.mjs';
import { compareSemver } from './lib/core/semver.mjs';
import { getSettingsAsync } from './lib/core/settings.mjs';
import { normalizeRightItems } from './lib/metrics/layout-utils.mjs';
import {
  discoverInstalledPluginSync,
  readPluginManifestFromDirSync
} from './lib/core/plugin-manifest.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const CYAN = '\x1b[36m';

function ok(msg) { return `${GREEN}✅ ${msg}${RESET}`; }
function warn(msg) { return `${YELLOW}⚠️  ${msg}${RESET}`; }
function bad(msg) { return `${RED}❌ ${msg}${RESET}`; }
function alert(msg) { return `${RED}${BOLD}🚨 ${msg}${RESET}`; }
function head(msg) { return `${BOLD}${CYAN}${msg}${RESET}`; }
function dim(msg) { return `${DIM}${msg}${RESET}`; }

function safeRead(filePath) {
  try { return { ok: true, raw: readFileSync(filePath, 'utf8'), bytes: readFileSync(filePath) }; }
  catch (e) { return { ok: false, error: e.message }; }
}

function parseJSON(raw) {
  try { return { ok: true, value: JSON.parse(raw.replace(/^\uFEFF/, '')) }; }
  catch (e) { return { ok: false, error: e.message }; }
}

function describeStatusLine(sl) {
  if (sl === undefined) return dim('  （此層無 statusLine 欄位）');
  if (sl === null) return alert('  statusLine 為 null（異常）');
  const lines = [];
  lines.push(`  enabled: ${JSON.stringify(sl.enabled)}`);
  lines.push(`  type:    ${JSON.stringify(sl.type)}`);
  const cmd = sl.command;
  if (cmd === undefined) lines.push(alert('  command: 不存在 ← 致命'));
  else if (cmd === '') lines.push(alert('  command: "" 空字串 ← 致命，CLI 會停止呼叫 hook'));
  else if (typeof cmd !== 'string') lines.push(alert(`  command: ${JSON.stringify(cmd)} ← 型別異常`));
  else lines.push(`  command: ${JSON.stringify(cmd)}`);
  return lines.join('\n');
}

function describeFooterItems(ui) {
  const { items, rightItems } = ui?.footer ?? {};
  const describe = (field, value) => {
    const name = `ui.footer.${field}`;
    if (value === undefined) return dim(`  （此層無 ${name}）`);
    if (!Array.isArray(value)) return alert(`  ${name} 非陣列：${JSON.stringify(value)}`);
    return `  ${name} (${value.length} 項): ${value.join(', ')}`;
  };
  const lines = [describe('items', items)];
  if (rightItems !== undefined) lines.push(describe('rightItems', rightItems));
  if (Array.isArray(items) && items.length === 0 && normalizeRightItems(rightItems).length === 0) {
    lines.push(dim('  （此層未配置指標；有效排版見下方診斷結論）'));
  }
  return lines.join('\n');
}

function inspectSettings(label, filePath) {
  console.log(`\n${head(label)}`);
  console.log(`路徑: ${filePath}`);
  if (!existsSync(filePath)) {
    console.log(bad('狀態: 不存在'));
    return { exists: false };
  }
  const r = safeRead(filePath);
  if (!r.ok) {
    console.log(bad(`狀態: 讀取失敗 — ${r.error}`));
    return { exists: true, readable: false };
  }
  console.log(ok(`狀態: 存在（${r.bytes.length} bytes）`));
  if (process.platform === 'win32') {
    console.log(hasBOM(r.bytes) ? alert('BOM:  含 UTF-8 BOM ← agy CLI 會崩潰') : ok('BOM:  無 BOM'));
  }
  const p = parseJSON(r.raw);
  if (!p.ok) {
    console.log(alert(`JSON: 解析失敗 — ${p.error}`));
    return { exists: true, readable: true, parsed: false };
  }
  console.log(ok('JSON: 解析成功'));
  console.log('statusLine:');
  console.log(describeStatusLine(p.value.statusLine));
  console.log('ui.language: ' + JSON.stringify(p.value?.ui?.language));
  console.log('ui.footer.labelStyle: ' + JSON.stringify(p.value?.ui?.footer?.labelStyle));
  console.log('ui.footer.itemStyles: ' + JSON.stringify(p.value?.ui?.footer?.itemStyles));
  console.log(describeFooterItems(p.value?.ui));
  return { exists: true, readable: true, parsed: true, data: p.value };
}

function inspectHookFiles(hooksDir) {
  console.log(`\n${head('--- 狀態列腳本檔案 ---')}`);
  ['statusline-quota.mjs', 'fetch-local-quota.mjs'].forEach(f => {
    const p = join(hooksDir, f);
    if (existsSync(p)) {
      try {
        const sz = statSync(p).size;
        console.log(ok(`${f}（${sz} bytes）— ${p}`));
      } catch (e) { console.log(warn(`${f}: ${e.message}`)); }
    } else {
      console.log(bad(`${f} 不存在 — ${p}`));
    }
  });

  LAUNCHER_FILES.forEach(f => {
    const p = join(hooksDir, f);
    if (existsSync(p)) {
      try {
        const sz = statSync(p).size;
        console.log(ok(`${f}（${sz} bytes）— ${p}`));
        if (f.endsWith('.sh')) {
          const rawSh = readFileSync(p, 'utf8');
          if (rawSh.includes('\r')) {
            console.log(warn(`${f} 含有 CR (\\r) 字元，POSIX /bin/sh 可能執行失敗；請重新配置以正規化為純 LF`));
          }
        }
      } catch (e) { console.log(warn(`${f}: ${e.message}`)); }
    } else {
      console.log(warn(`${f} 尚未部署（動態 Node.js 啟動器）— ${p}`));
    }
  });

  const hooksLibDir = join(hooksDir, 'lib');
  const libFiles = listMjsFilesRecursiveSync(hooksLibDir);
  if (libFiles.length > 0) {
    console.log(ok(`lib/ 共 ${libFiles.length} 個 .mjs 模組檔案 — ${hooksLibDir}`));
  } else if (existsSync(hooksLibDir)) {
    console.log(warn(`lib/ 目錄存在但無 .mjs 模組檔案 — ${hooksLibDir}`));
  }
}

/**
 * 從已部署的 statusline-quota.mjs（或模組化 hooks/lib/core/constants.mjs）擷取內嵌 HOOK_VERSION。
 * @param {string} hookMainPath
 * @param {string} hooksDir
 * @returns {string}
 */
function extractEmbeddedHookVersion(hookMainPath, hooksDir) {
  if (!existsSync(hookMainPath)) return '';
  const hr = safeRead(hookMainPath);
  if (!hr.ok) return '';
  const directMatch = hr.raw.match(/export\s+const\s+HOOK_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (directMatch) {
    return directMatch[1].trim().replace(/^v/i, '');
  }
  // 模組化薄入口會自 ./lib/core/constants.mjs 重新匯出 HOOK_VERSION
  if (/\bHOOK_VERSION\b/.test(hr.raw) && /['"]\.\/lib\/core\/constants\.mjs['"]/.test(hr.raw)) {
    const constantsRes = safeRead(join(hooksDir, 'lib', 'core', 'constants.mjs'));
    if (constantsRes.ok) {
      const libMatch = constantsRes.raw.match(/export\s+const\s+HOOK_VERSION\s*=\s*['"]([^'"]+)['"]/);
      if (libMatch) {
        return libMatch[1].trim().replace(/^v/i, '');
      }
    }
  }
  return '';
}

/**
 * 比對外掛來源腳本（含 scripts/lib/ 遞迴模組）與已部署掛鉤目錄之間的檔案與雜湊差異。
 * @param {string} refPluginDir
 * @param {string} hooksDir
 * @param {object|null} hookMeta
 * @returns {Array<{ file: string, reason: 'missing_in_hooks'|'content_differs' }>}
 */
function collectHookFileDiffs(refPluginDir, hooksDir, hookMeta) {
  const fileDiffs = [];
  const seenFiles = new Set();
  const pushDiff = (file, reason) => {
    if (seenFiles.has(file)) return;
    seenFiles.add(file);
    fileDiffs.push({ file, reason });
  };

  if (refPluginDir) {
    const pluginScriptsDir = join(refPluginDir, 'skills', 'agy-cli-statusline', 'scripts');
    for (const fileName of ['statusline-quota.mjs', 'fetch-local-quota.mjs']) {
      const srcHash = sha256FileSync(join(pluginScriptsDir, fileName));
      const dstHash = sha256FileSync(join(hooksDir, fileName));
      if (!dstHash) {
        pushDiff(fileName, 'missing_in_hooks');
      } else if (srcHash && srcHash !== dstHash) {
        pushDiff(fileName, 'content_differs');
      }
    }

    for (const launcherName of LAUNCHER_FILES) {
      const srcLauncherPath = join(pluginScriptsDir, launcherName);
      if (!existsSync(srcLauncherPath)) continue;
      let expectedHash = '';
      try {
        expectedHash = sha256String(normalizeLauncherContent(launcherName, readFileSync(srcLauncherPath, 'utf8')));
      } catch (_) {}
      const dstHash = sha256FileSync(join(hooksDir, launcherName));
      if (!dstHash) {
        pushDiff(launcherName, 'missing_in_hooks');
      } else if (expectedHash && expectedHash !== dstHash) {
        pushDiff(launcherName, 'content_differs');
      }
    }

    // 僅當參考外掛來源具有 scripts/lib/*.mjs 檔案時才檢查 lib/，避免精簡測試夾具產生誤報
    const pluginLibFiles = listMjsFilesRecursiveSync(join(pluginScriptsDir, 'lib'));
    if (pluginLibFiles.length > 0) {
      for (const rel of pluginLibFiles) {
        const relParts = rel.split('/');
        const srcHash = sha256FileSync(join(pluginScriptsDir, 'lib', ...relParts));
        const dstHash = sha256FileSync(join(hooksDir, 'lib', ...relParts));
        const fileKey = `lib/${rel}`;
        if (!dstHash) {
          pushDiff(fileKey, 'missing_in_hooks');
        } else if (srcHash && srcHash !== dstHash) {
          pushDiff(fileKey, 'content_differs');
        }
      }
    }
  }

  // 若 .hook-version.json 已記錄 lib/... 或啟動器檔案但實際上已從 hooksDir 被刪除，亦納入差異清單
  if (hookMeta?.files && typeof hookMeta.files === 'object' && !Array.isArray(hookMeta.files)) {
    for (const recordedFile of Object.keys(hookMeta.files)) {
      if (seenFiles.has(recordedFile)) continue;
      if (LAUNCHER_FILES.includes(recordedFile)) {
        if (!sha256FileSync(join(hooksDir, recordedFile))) {
          pushDiff(recordedFile, 'missing_in_hooks');
        }
        continue;
      }
      if (!recordedFile.startsWith('lib/')) continue;
      const rel = recordedFile.slice('lib/'.length);
      if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) continue;
      const dstPath = join(hooksDir, 'lib', ...rel.split('/'));
      if (!sha256FileSync(dstPath)) {
        pushDiff(recordedFile, 'missing_in_hooks');
      }
    }
  }

  return fileDiffs;
}

/**
 * 檢查已安裝外掛與 ~/.gemini/antigravity-cli/hooks/ 掛鉤腳本之版本與內容同步狀態。
 * @param {object} [options={}]
 */
export function checkPluginHookSync(options = {}) {
  const home = options.home || os.homedir();
  const hooksDir = options.hooksDir || join(home, '.gemini', 'antigravity-cli', 'hooks');
  const currentPluginDir = options.currentPluginDir || resolve(__dirname, '..', '..', '..');
  const workspacePath = options.workspacePath || process.cwd();

  const installedManifest = options.installedPluginDir
    ? readPluginManifestFromDirSync(options.installedPluginDir, false)
    : null;
  const installedInfo = options.installedPluginDir
    ? {
        dir: options.installedPluginDir,
        version: installedManifest?.version || '',
        source: installedManifest?.source || ''
      }
    : discoverInstalledPluginSync(home, workspacePath);
  const installedPluginDir = installedInfo.dir;
  const currentInfo = readPluginManifestFromDirSync(currentPluginDir, false) || { version: '', source: '' };

  let refPluginDir = '';
  let pluginVersion = '';
  let pluginSource = '';
  if (installedInfo.version) {
    refPluginDir = installedPluginDir;
    pluginVersion = installedInfo.version;
    pluginSource = installedInfo.source;
  } else if (currentInfo.version) {
    refPluginDir = currentPluginDir;
    pluginVersion = currentInfo.version;
    pluginSource = currentInfo.source;
  }

  let localRepoVersion = '';
  try {
    if (installedInfo.version && currentInfo.version) {
      const samePath = existsSync(installedPluginDir) && existsSync(currentPluginDir) &&
        realpathSync(installedPluginDir) === realpathSync(currentPluginDir);
      if (!samePath) {
        localRepoVersion = currentInfo.version;
      }
    }
  } catch (_) {}

  const hookMetaPath = join(hooksDir, '.hook-version.json');
  const hookMeta = readJsonSafeSync(hookMetaPath);

  const hookMainPath = join(hooksDir, 'statusline-quota.mjs');
  const hookFetchPath = join(hooksDir, 'fetch-local-quota.mjs');
  const hookExists = existsSync(hookMainPath) && existsSync(hookFetchPath);

  const embeddedHookVersion = extractEmbeddedHookVersion(hookMainPath, hooksDir);
  const recordedHookVersion = (typeof hookMeta?.pluginVersion === 'string' && hookMeta.pluginVersion.trim() && hookMeta.pluginVersion !== 'unknown')
    ? hookMeta.pluginVersion.trim().replace(/^v/i, '')
    : '';
  const hookVersion = recordedHookVersion || embeddedHookVersion || '';

  const fileDiffs = collectHookFileDiffs(refPluginDir, hooksDir, hookMeta);

  const updateCachePath = options.updateCachePath || getSharedUpdateCachePath(home);
  let updateCache = readJsonSafeSync(updateCachePath);
  if (!updateCache && !options.updateCachePath) {
    updateCache = readJsonSafeSync(getLegacyCliUpdateCachePath(home));
  }

  const versionCmp = (hookVersion && pluginVersion) ? compareSemver(hookVersion, pluginVersion) : null;
  const isVersionMismatch = versionCmp !== null
    ? versionCmp !== 0
    : Boolean(hookVersion && pluginVersion && hookVersion !== pluginVersion);

  let status = 'in_sync';
  if (!hookExists) {
    status = 'hook_missing';
  } else if (!pluginVersion) {
    status = 'plugin_not_found';
  } else if (hookVersion && isVersionMismatch) {
    status = 'version_mismatch';
  } else if (!hookVersion && fileDiffs.length > 0) {
    status = 'legacy_mismatch';
  } else if (!hookVersion) {
    status = 'legacy_no_meta';
  } else if (fileDiffs.length > 0) {
    status = 'content_mismatch';
  }

  return {
    status,
    pluginVersion,
    pluginSource,
    localRepoVersion,
    hookVersion,
    hookSyncedAt: hookMeta?.syncedAt || '',
    hookExists,
    fileDiffs,
    updateCache
  };
}

function inspectPluginHookSync(syncResult) {
  console.log(`\n${head('--- 外掛與掛鉤版本同步檢查 ---')}`);
  const pluginLabel = syncResult.pluginVersion ? `v${syncResult.pluginVersion}` : '未偵測到（未安裝於外掛目錄）';
  const hookLabel = syncResult.hookVersion ? `v${syncResult.hookVersion}` : (syncResult.hookExists ? '未知（舊版掛鉤，無版本紀錄）' : '掛鉤尚未部署');

  console.log(`已安裝外掛版本: ${pluginLabel}${syncResult.pluginSource ? ` — ${syncResult.pluginSource}` : ''}`);
  if (syncResult.localRepoVersion) {
    console.log(dim(`目前執行診斷的工作區版本: v${syncResult.localRepoVersion}`));
  }
  console.log(`已部署掛鉤版本: ${hookLabel}${syncResult.hookSyncedAt ? `（同步於 ${syncResult.hookSyncedAt}）` : ''}`);

  if (syncResult.status === 'in_sync') {
    console.log(ok(`外掛與掛鉤版本及腳本內容一致（v${syncResult.pluginVersion}）`));
  } else if (syncResult.status === 'version_mismatch') {
    console.log(warn(`版本不一致：外掛為 v${syncResult.pluginVersion}，但已部署掛鉤為 v${syncResult.hookVersion}`));
  } else if (syncResult.status === 'legacy_mismatch') {
    console.log(warn(`掛鉤為舊版且與外掛 v${syncResult.pluginVersion} 腳本內容不一致（差異檔案：${syncResult.fileDiffs.map(d => d.file).join(', ')}）`));
  } else if (syncResult.status === 'legacy_no_meta') {
    console.log(warn('已部署掛鉤缺少 .hook-version.json 版本紀錄（可能為早期版本部署）'));
  } else if (syncResult.status === 'content_mismatch') {
    console.log(warn(`版本號相同（v${syncResult.pluginVersion}），但掛鉤腳本內容與外掛來源不一致（差異檔案：${syncResult.fileDiffs.map(d => d.file).join(', ')}）`));
  } else if (syncResult.status === 'hook_missing') {
    console.log(bad('~/.gemini/antigravity-cli/hooks/ 缺少必要掛鉤腳本'));
  } else {
    console.log(warn('無法取得外掛清單版本（plugin.json / package.json 不存在）'));
  }

  if (syncResult.updateCache) {
    const latestTag = syncResult.updateCache.latestTag || (syncResult.updateCache.latestVersion ? `v${syncResult.updateCache.latestVersion}` : '無');
    const lastSessionStatus = syncResult.updateCache.lastSessionStatus || 'unknown';
    const lastKey = syncResult.updateCache.lastSessionKey || '';
    const lastError = (lastSessionStatus === 'failed' && lastKey)
      ? (syncResult.updateCache.checkedSessions?.[lastKey]?.lastError || '')
      : '';
    const errSuffix = lastError ? `（原因=${lastError}）` : '';
    console.log(dim(`GitHub 更新快取: 最新已知 ${latestTag} · 最近查詢狀態=${lastSessionStatus}${errSuffix}`));
  }
}

function diagnose(layers, syncResult, hooksDir, footer) {
  console.log(`\n${head('--- 診斷結論 ---')}`);
  const findings = [];

  const cli = layers.cli?.data;
  const global = layers.global?.data;
  const project = layers.project?.data;

  const effectiveCmd = cli?.statusLine?.command ?? project?.statusLine?.command ?? global?.statusLine?.command;
  const effectiveEnabled = cli?.statusLine?.enabled ?? project?.statusLine?.enabled ?? global?.statusLine?.enabled;
  const effectiveItems = Array.isArray(footer.items) ? footer.items : [];
  const effectiveRightItems = normalizeRightItems(footer.rightItems, effectiveItems);
  const hasLayout = effectiveItems.length > 0 || effectiveRightItems.length > 0;
  const effectiveLabelStyle = footer.labelStyle || 'text';
  const effectiveItemStyles = footer.itemStyles;

  if (cli && 'statusLine' in cli && (cli.statusLine?.command === '' || cli.statusLine?.command === undefined)) {
    findings.push(alert('CLI 專屬層的 statusLine.command 為空或缺失 → agy CLI 不會呼叫 hook → 狀態列空白'));
    findings.push('   → 高度符合 skills/agy-cli-statusline/references/pitfalls.md 陷阱 #2 / #9 的徵兆（可能是 /model 指令覆寫所致）');
    findings.push('   → 建議：重新執行本技能以同步覆寫三層 statusLine');
  } else if (!effectiveCmd) {
    findings.push(alert('三層合併後 statusLine.command 仍為空 → CLI 不會呼叫 hook'));
  } else if (effectiveCmd && !effectiveCmd.includes('run-statusline.sh') && !effectiveCmd.includes('run-statusline.cmd')) {
    const firstToken = extractExecutableFromCommand(effectiveCmd);
    const looksAbsolute = Boolean(firstToken && (isAbsolute(firstToken) || /^[A-Za-z]:[\\/]/.test(firstToken)));
    if (looksAbsolute && !existsSync(firstToken)) {
      findings.push(alert(`偵測到 statusLine.command 指向已不存在的執行檔（常見於升級 Node.js 版本後）：${firstToken}`));
      findings.push('   → 建議：執行 /antigravity-cli-statusline:agy-cli-statusline 重新設定，改為無版號動態啟動器（run-statusline.sh / run-statusline.cmd）以自動適應 Node.js 升級');
    } else if (effectiveEnabled === false) {
      findings.push(warn('statusLine.enabled 為 false → 可用 /statusline 重新啟用'));
    } else if (!hasLayout) {
      findings.push(warn('ui.footer.items 與 ui.footer.rightItems 皆為空 → 腳本會走退讓模式，只顯示 "? for shortcuts | 模型名"'));
    } else {
      findings.push(ok('三層合併後狀態列設定看似完整。'));
      findings.push(`   有效 command: ${effectiveCmd}`);
      findings.push(`   有效 labelStyle: ${effectiveLabelStyle}`);
      findings.push(`   有效 itemStyles: ${JSON.stringify(effectiveItemStyles)}`);
      findings.push(`   有效 items（${effectiveItems.length}）: ${effectiveItems.join(', ')}`);
      findings.push(`   有效 rightItems（${effectiveRightItems.length}）: ${effectiveRightItems.join(', ')}`);
      findings.push(dim('   建議升級為無版號動態啟動器（run-statusline.sh / run-statusline.cmd），以免未來升級 Node.js 時路徑失效'));
    }
  } else if (effectiveCmd && ((effectiveCmd.includes('run-statusline.sh') && !existsSync(join(hooksDir, 'run-statusline.sh'))) || (effectiveCmd.includes('run-statusline.cmd') && !existsSync(join(hooksDir, 'run-statusline.cmd'))))) {
    findings.push(alert('statusLine.command 指向動態啟動器，但 hooks 目錄下缺少對應的 run-statusline 啟動腳本'));
    findings.push('   → 建議：執行 /antigravity-cli-statusline:agy-cli-statusline 重新部署動態啟動器');
  } else if (effectiveEnabled === false) {
    findings.push(warn('statusLine.enabled 為 false → 可用 /statusline 重新啟用'));
  } else if (!hasLayout) {
    findings.push(warn('ui.footer.items 與 ui.footer.rightItems 皆為空 → 腳本會走退讓模式，只顯示 "? for shortcuts | 模型名"'));
  } else {
    findings.push(ok('三層合併後狀態列設定看似完整。'));
    findings.push(`   有效 command: ${effectiveCmd}`);
    findings.push(`   有效 labelStyle: ${effectiveLabelStyle}`);
    findings.push(`   有效 itemStyles: ${JSON.stringify(effectiveItemStyles)}`);
    findings.push(`   有效 items（${effectiveItems.length}）: ${effectiveItems.join(', ')}`);
    findings.push(`   有效 rightItems（${effectiveRightItems.length}）: ${effectiveRightItems.join(', ')}`);
    findings.push(dim('   若仍看不到狀態列，請確認：(a) Node.js 是否可在 agy 環境中執行 (b) hook 檔案是否存在'));
  }

  if (syncResult && syncResult.status === 'hook_missing') {
    findings.push(bad('~/.gemini/antigravity-cli/hooks/ 缺少必要掛鉤腳本（statusline-quota.mjs / fetch-local-quota.mjs）。'));
    findings.push('   → 建議：在 Agy CLI 執行 /antigravity-cli-statusline:agy-cli-statusline 重新部署掛鉤腳本');
  } else if (syncResult && (syncResult.status === 'version_mismatch' || syncResult.status === 'legacy_mismatch' || syncResult.status === 'content_mismatch' || syncResult.status === 'legacy_no_meta')) {
    findings.push(warn(`外掛與掛鉤版本／內容尚未同步（外掛 v${syncResult.pluginVersion || '?'} vs 掛鉤 ${syncResult.hookVersion ? 'v' + syncResult.hookVersion : '舊版/未紀錄'}）。`));
    findings.push('   → agy plugin install 僅更新外掛目錄，不會自動覆寫 ~/.gemini/antigravity-cli/hooks/');
    findings.push('   → 建議：在 Agy CLI 執行 /antigravity-cli-statusline:agy-cli-statusline 重新配置以更新掛鉤腳本');
  } else if (syncResult && syncResult.status === 'in_sync') {
    findings.push(ok(`外掛與掛鉤版本同步正常（v${syncResult.pluginVersion}）。`));
  }

  findings.forEach(f => console.log(f));
}

export async function main() {
  const home = os.homedir();
  const cwd = process.cwd();

  console.log(head('=== Antigravity CLI Statusline 診斷報告 ==='));
  console.log(`產生時間: ${new Date().toISOString()}`);
  console.log(`平台:     ${process.platform} (${os.release()})`);
  console.log(`Node.js:  ${process.version}`);
  console.log(`家目錄:   ${home}`);
  console.log(`工作區:   ${cwd}`);

  const cliPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const globalPath = join(home, '.gemini', 'settings.json');
  const projectPath = join(cwd, '.gemini', 'settings.json');

  const layers = {
    cli: inspectSettings('--- 第 1/3 層：CLI 專屬 ---', cliPath),
    global: inspectSettings('--- 第 2/3 層：全域 ---', globalPath),
    project: inspectSettings('--- 第 3/3 層：專案（條件性）---', projectPath),
  };

  const hooksDir = join(home, '.gemini', 'antigravity-cli', 'hooks');
  inspectHookFiles(hooksDir);
  const syncResult = checkPluginHookSync({ home, hooksDir, workspacePath: cwd });
  inspectPluginHookSync(syncResult);
  // 排版由 hook 讀取：使用同一個三層解析器，不逐欄拼接不同層級的配置。
  const effective = await getSettingsAsync({ cwd }, { homeDir: home });
  diagnose(layers, syncResult, hooksDir, effective.ui?.footer || {});

  console.log(`\n${dim('將以上完整輸出複製貼給 AI 代理，協助判斷根因。')}\n`);
}

export function isDirectExecution(options = {}) {
  return coreIsDirectExecution(import.meta.url, { treatEmptyArgv1AsDirect: false, ...options });
}

if (isDirectExecution()) {
  main().catch(err => { console.error(err); process.exitCode = 1; });
}
