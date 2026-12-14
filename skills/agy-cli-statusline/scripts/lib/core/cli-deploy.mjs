import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isDirectExecution,
  listMjsFilesRecursiveSync,
  readJsonSafeSync,
  readJsonWithBOMDefenseSync,
  sha256FileSync,
  sha256String,
  writeFileSyncAndVerifyNoBOM
} from './fs-utils.mjs';
import { discoverInstalledPluginSync, readPluginManifestFromDirSync } from './plugin-manifest.mjs';
import { normalizeRightItems } from '../metrics/layout-utils.mjs';
import { normalizeLabelStyle } from './normalize.mjs';
import { safeRemoveSync } from './safe-cleanup.mjs';
import { compareSemver } from './semver.mjs';

export const LAUNCHER_FILES = ['run-statusline.sh', 'run-statusline.cmd'];

/**
 * 移除 BOM 並依包裝腳本類型正規化換行符號（.sh 使用純 LF，.cmd 使用純 CRLF）。
 * @param {string} fileName
 * @param {string} content
 * @returns {string}
 */
export function normalizeLauncherContent(fileName, content) {
  const noBom = String(content ?? '').replace(/^\uFEFF/, '');
  const lf = noBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (String(fileName).endsWith('.cmd')) {
    return lf.replace(/\n/g, '\r\n');
  }
  return lf;
}

/**
 * 判斷 statusLine.command 是否屬於本外掛所管理的啟動指令（含舊版直呼 statusline-quota.mjs 與新版動態啟動器）。
 * @param {string} cmd
 * @returns {boolean}
 */
export function isOwnedStatusLineCommand(cmd) {
  const text = typeof cmd === 'string' ? cmd.trim() : '';
  if (!text) return false;
  return (
    text.includes('statusline-quota.mjs') ||
    text.includes('run-statusline.sh') ||
    text.includes('run-statusline.cmd')
  );
}

/**
 * 從命令列字串中抽取前導執行檔路徑或命令名稱（支援前導 `exec `、單引號與雙引號）。
 * @param {string} cmd
 * @returns {string}
 */
export function extractExecutableFromCommand(cmd) {
  let trimmed = typeof cmd === 'string' ? cmd.trim() : '';
  if (!trimmed) return '';
  if (trimmed.startsWith('exec ')) {
    trimmed = trimmed.slice(5).trim();
  }
  const quotedMatch = trimmed.match(/^"([^"]+)"|^'([^']+)'/);
  if (quotedMatch) {
    return (quotedMatch[1] || quotedMatch[2] || '').trim();
  }
  const firstToken = trimmed.split(/\s+/)[0] || '';
  return firstToken.trim();
}

/**
 * 判斷 statusLine.command 是否為指向「本機已部署 hooksDir/statusline-quota.mjs」
 * 但其前導執行檔（例如已移除的舊版 Node.js）已不存在的失效硬編碼指令。
 * 僅精準鎖定 hooksDir 下的 statusline-quota.mjs，避免誤改自訂測試或第三方路徑。
 * @param {string} cmd
 * @param {string} hooksDir
 * @returns {boolean}
 */
export function isDeadDeployedHardcodedStatusLineCommand(cmd, hooksDir) {
  const text = typeof cmd === 'string' ? cmd.trim() : '';
  if (!text || !hooksDir) return false;
  if (text.includes('run-statusline.sh') || text.includes('run-statusline.cmd')) return false;

  const expectedScript = path.resolve(path.join(hooksDir, 'statusline-quota.mjs'));
  const normExpected = expectedScript.replace(/\\/g, '/').toLowerCase();
  const normCmd = text.replace(/\\/g, '/').toLowerCase();
  const encodedExpected = encodeURIComponent(path.basename(expectedScript)).toLowerCase();
  const normDir = path.dirname(expectedScript).replace(/\\/g, '/').toLowerCase();
  const dirPlusFile = `${normDir}/${encodedExpected}`;
  if (!normCmd.includes(normExpected) && !normCmd.includes(dirPlusFile)) {
    return false;
  }

  const execToken = extractExecutableFromCommand(text);
  if (!execToken) return false;
  const looksAbsolute = path.isAbsolute(execToken) || /^[A-Za-z]:[\\/]/.test(execToken);
  if (!looksAbsolute) return false;
  return !fs.existsSync(execToken);
}

/**
 * 檢查目標路徑是否位於指定父目錄內（strict=true 時排除目錄本身）。
 * @param {string} targetPath
 * @param {string} baseDir
 * @param {boolean} [strict=false]
 * @returns {boolean}
 */
export function isPathWithinOrEqual(targetPath, baseDir, strict = false) {
  if (!targetPath || !baseDir) return false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedBase) return !strict;
  const rel = path.relative(resolvedBase, resolvedTarget);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 原子寫入檔案（含 Windows EPERM/EBUSY 短暫重試與無 BOM 驗證）。
 * @param {string} filePath
 * @param {string} content
 */
export function writeFileAtomicRetrySync(filePath, content) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSyncAndVerifyNoBOM(filePath, content);
      return;
    } catch (err) {
      if (attempt < 2 && err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
        const until = Date.now() + 15 * (attempt + 1);
        while (Date.now() < until) { /* Windows 檔案鎖定短暫等待 */ }
        continue;
      }
      throw err;
    }
  }
}

/**
 * 安全清理 hooks/lib/ 中已不再存在於來源 lib/ 的過時 .mjs 檔案（防止符號連結逃逸）。
 * @param {string} hooksLibDir
 * @param {Set<string>} expectedLibSet
 * @param {{ onWarn?: (msg: string) => void }} [options={}]
 */
export function cleanupObsoleteHookLibFilesSync(hooksLibDir, expectedLibSet, options = {}) {
  let isRealDir = false;
  try {
    const st = fs.lstatSync(hooksLibDir);
    isRealDir = !st.isSymbolicLink() && st.isDirectory();
  } catch (_) {}
  if (!isRealDir) return;

  const existing = listMjsFilesRecursiveSync(hooksLibDir);
  for (const rel of existing) {
    if (expectedLibSet.has(rel)) continue;
    const candidate = path.join(hooksLibDir, ...rel.split('/'));
    if (!isPathWithinOrEqual(candidate, hooksLibDir, true)) {
      options.onWarn?.(`[Safe Clean] 跳過超出 hooks/lib/ 範圍的異常路徑: ${candidate}`);
      continue;
    }
    try {
      const realBase = fs.realpathSync(hooksLibDir);
      const realParent = fs.realpathSync(path.dirname(candidate));
      if (!isPathWithinOrEqual(realParent, realBase, false)) {
        options.onWarn?.(`[Safe Clean] 跳過指向 hooks/lib/ 外部的符號連結路徑: ${candidate}`);
        continue;
      }
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      safeRemoveSync(candidate);
    } catch (_) {}
  }
}

/**
 * 部署 CLI 狀態列掛鉤主程式、遞迴 lib/ 模組與 .hook-version.json 中繼資料。
 * @param {object} params
 * @returns {string} hooksDir
 */
export function deployCliHooksFromPluginSync({
  homeDir,
  srcScriptsDir,
  pluginRootDir,
  fallbackPluginVersion = 'unknown',
  onWarn
}) {
  const hooksDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });

  const filesMeta = {};
  let statuslineQuotaContent = '';
  for (const fileName of ['statusline-quota.mjs', 'fetch-local-quota.mjs']) {
    const srcPath = path.join(srcScriptsDir, fileName);
    const dstPath = path.join(hooksDir, fileName);
    const content = fs.readFileSync(srcPath, 'utf8');
    if (fileName === 'statusline-quota.mjs') statuslineQuotaContent = content;
    writeFileAtomicRetrySync(dstPath, content);
    filesMeta[fileName] = sha256String(fs.readFileSync(dstPath, 'utf8'));
  }

  for (const launcherName of LAUNCHER_FILES) {
    const srcPath = path.join(srcScriptsDir, launcherName);
    if (!fs.existsSync(srcPath)) continue;
    const dstPath = path.join(hooksDir, launcherName);
    const normalized = normalizeLauncherContent(launcherName, fs.readFileSync(srcPath, 'utf8'));
    writeFileAtomicRetrySync(dstPath, normalized);
    if (launcherName.endsWith('.sh')) {
      try {
        fs.chmodSync(dstPath, 0o755);
      } catch (_) {}
    }
    filesMeta[launcherName] = sha256String(fs.readFileSync(dstPath, 'utf8'));
  }

  const srcLibDir = path.join(srcScriptsDir, 'lib');
  const hooksLibDir = path.join(hooksDir, 'lib');
  const libRelPaths = listMjsFilesRecursiveSync(srcLibDir);
  for (const relPath of libRelPaths) {
    const parts = relPath.split('/');
    const srcFile = path.join(srcLibDir, ...parts);
    const dstFile = path.join(hooksLibDir, ...parts);
    writeFileAtomicRetrySync(dstFile, fs.readFileSync(srcFile, 'utf8'));
    filesMeta[`lib/${relPath}`] = sha256String(fs.readFileSync(dstFile, 'utf8'));
  }

  cleanupObsoleteHookLibFilesSync(hooksLibDir, new Set(libRelPaths), { onWarn });

  const manifest = pluginRootDir ? readPluginManifestFromDirSync(pluginRootDir, false) : null;
  let deployedVersion = manifest?.version || '';
  if (!deployedVersion && statuslineQuotaContent) {
    const m = statuslineQuotaContent.match(/export\s+const\s+HOOK_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (m) deployedVersion = m[1].trim().replace(/^v/i, '');
  }
  if (!deployedVersion) {
    deployedVersion = fallbackPluginVersion ? String(fallbackPluginVersion).trim().replace(/^v/i, '') : 'unknown';
  }

  writeFileAtomicRetrySync(
    path.join(hooksDir, '.hook-version.json'),
    JSON.stringify({
      pluginVersion: deployedVersion || 'unknown',
      syncedAt: new Date().toISOString(),
      files: filesMeta
    }, null, 2)
  );

  return hooksDir;
}

/**
 * 判斷本機既有的 CLI 掛鉤腳本是否過舊或內容不同步，應於自動同步或「同步套用至 2.0 ＋ CLI」時更新。
 * 僅處理已存在之掛鉤（排除 hook_missing 與 plugin_not_found），且當掛鉤版本新於外掛時不降級覆寫。
 * @param {{ status?: string, hookVersion?: string, pluginVersion?: string } | null | undefined} hookSync
 * @returns {boolean}
 */
export function isOutdatedCliHookSync(hookSync) {
  if (!hookSync || typeof hookSync !== 'object') return false;
  const status = hookSync.status;
  if (
    status !== 'version_mismatch' &&
    status !== 'content_mismatch' &&
    status !== 'legacy_mismatch' &&
    status !== 'legacy_no_meta' &&
    status !== 'legacy_untracked'
  ) {
    return false;
  }
  if (hookSync.hookVersion && hookSync.pluginVersion) {
    const cmp = compareSemver(hookSync.hookVersion, hookSync.pluginVersion);
    if (cmp !== null && cmp > 0) return false;
  }
  return true;
}

/**
 * 檢查既有的 CLI 掛鉤目錄是否與已安裝的外掛版本／內容不同步；僅在掛鉤已安裝時安全覆寫，
 * 絕不為未設定 CLI 的環境建立 hooks 目錄，亦不更動任何 settings.json 或降級較新版本的掛鉤。
 * @param {{ homeDir?: string, pluginRootDir?: string, workspacePath?: string, verifyContentHashes?: boolean, onWarn?: ((msg: string) => void) | null }} [options]
 * @returns {{ synced: boolean, reason: string, hooksDir: string, hookVersion?: string, previousVersion?: string, pluginVersion?: string, error?: string }}
 */
export function maybeAutoSyncCliHooksSync(options = {}) {
  const {
    homeDir = os.homedir(),
    pluginRootDir = '',
    workspacePath = process.cwd(),
    verifyContentHashes = false,
    onWarn = null
  } = options || {};

  const hooksDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks');
  if (
    !fs.existsSync(path.join(hooksDir, 'statusline-quota.mjs')) ||
    !fs.existsSync(path.join(hooksDir, 'fetch-local-quota.mjs'))
  ) {
    return { synced: false, reason: 'hook_missing', hooksDir };
  }

  let resolvedPluginRoot = '';
  if (
    typeof pluginRootDir === 'string' &&
    pluginRootDir.trim() &&
    fs.existsSync(path.join(pluginRootDir, 'skills', 'agy-cli-statusline', 'scripts', 'statusline-quota.mjs'))
  ) {
    resolvedPluginRoot = pluginRootDir;
  } else {
    const discovered = discoverInstalledPluginSync(homeDir, workspacePath);
    if (
      discovered?.dir &&
      fs.existsSync(path.join(discovered.dir, 'skills', 'agy-cli-statusline', 'scripts', 'statusline-quota.mjs'))
    ) {
      resolvedPluginRoot = discovered.dir;
    }
  }

  if (!resolvedPluginRoot) {
    return { synced: false, reason: 'plugin_not_found', hooksDir };
  }

  const pluginScriptsDir = path.join(resolvedPluginRoot, 'skills', 'agy-cli-statusline', 'scripts');
  if (path.resolve(hooksDir) === path.resolve(pluginScriptsDir)) {
    return { synced: false, reason: 'in_sync', hooksDir };
  }

  const manifest = readPluginManifestFromDirSync(resolvedPluginRoot);
  const pluginVersion = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  const meta = readJsonSafeSync(path.join(hooksDir, '.hook-version.json'));
  const rawHookVersion = typeof meta?.pluginVersion === 'string' ? meta.pluginVersion.trim() : '';
  const hookVersion = rawHookVersion && rawHookVersion !== 'unknown' ? rawHookVersion : '';

  if (hookVersion && pluginVersion) {
    const cmp = compareSemver(hookVersion, pluginVersion);
    if (cmp !== null && cmp > 0) {
      return { synced: false, reason: 'hook_newer', hooksDir, hookVersion, pluginVersion };
    }
  }

  let mismatchReason = '';
  if (!hookVersion) {
    mismatchReason = 'legacy_untracked';
  } else if (pluginVersion) {
    const cmp = compareSemver(hookVersion, pluginVersion);
    if ((cmp !== null && cmp < 0) || (cmp === null && hookVersion !== pluginVersion)) {
      mismatchReason = 'version_mismatch';
    }
  }

  if (!mismatchReason && verifyContentHashes) {
    const coreFiles = ['statusline-quota.mjs', 'fetch-local-quota.mjs'];
    for (const rel of coreFiles) {
      if (sha256FileSync(path.join(hooksDir, rel)) !== sha256FileSync(path.join(pluginScriptsDir, rel))) {
        mismatchReason = 'content_mismatch';
        break;
      }
    }
    if (!mismatchReason) {
      for (const launcherName of LAUNCHER_FILES) {
        const srcLauncher = path.join(pluginScriptsDir, launcherName);
        if (!fs.existsSync(srcLauncher)) continue;
        const expectedHash = sha256String(normalizeLauncherContent(launcherName, fs.readFileSync(srcLauncher, 'utf8')));
        const actualHash = sha256FileSync(path.join(hooksDir, launcherName));
        if (!actualHash || actualHash !== expectedHash) {
          mismatchReason = 'content_mismatch';
          break;
        }
      }
    }
    if (!mismatchReason) {
      const pluginLibFiles = listMjsFilesRecursiveSync(path.join(pluginScriptsDir, 'lib'));
      const hookLibFiles = listMjsFilesRecursiveSync(path.join(hooksDir, 'lib'));
      if (
        pluginLibFiles.length !== hookLibFiles.length ||
        pluginLibFiles.some((rel, idx) => rel !== hookLibFiles[idx])
      ) {
        mismatchReason = 'content_mismatch';
      } else {
        for (const rel of pluginLibFiles) {
          if (
            sha256FileSync(path.join(hooksDir, 'lib', rel)) !==
            sha256FileSync(path.join(pluginScriptsDir, 'lib', rel))
          ) {
            mismatchReason = 'content_mismatch';
            break;
          }
        }
      }
    }
  } else if (
    !mismatchReason &&
    (
      !fs.existsSync(path.join(hooksDir, 'lib', 'collectors', 'runtime-model.mjs')) ||
      LAUNCHER_FILES.some(
        f => fs.existsSync(path.join(pluginScriptsDir, f)) && !fs.existsSync(path.join(hooksDir, f))
      )
    )
  ) {
    mismatchReason = 'content_mismatch';
  }

  if (!mismatchReason) {
    return { synced: false, reason: 'in_sync', hooksDir, hookVersion, pluginVersion };
  }

  try {
    deployCliHooksFromPluginSync({
      homeDir,
      srcScriptsDir: pluginScriptsDir,
      pluginRootDir: resolvedPluginRoot,
      fallbackPluginVersion: pluginVersion || 'unknown',
      onWarn
    });
    return {
      synced: true,
      reason: mismatchReason,
      hooksDir,
      previousVersion: hookVersion || 'unknown',
      pluginVersion: pluginVersion || 'unknown'
    };
  } catch (err) {
    if (typeof onWarn === 'function') {
      onWarn(`自動同步 CLI 掛鉤失敗（${err?.message || err}）`);
    }
    return { synced: false, reason: 'error', error: err?.message || String(err), hooksDir };
  }
}

/**
 * 依 CLI R27 契約正規化 footer 的 labelStyle 與 itemStyles。
 * @param {string[]} items
 * @param {Record<string, string>} [itemStyles={}]
 * @param {string} [labelStyle='text']
 * @param {string[]} [rightItems=[]]
 * @returns {{ labelStyle: 'text'|'emoji'|'nf', itemStyles?: Record<string, 'emoji'|'nf'> }}
 */
export function normalizeR27FooterStyles(items = [], itemStyles = {}, labelStyle = 'text', rightItems = []) {
  const combined = [
    ...(Array.isArray(items) ? items : []),
    ...(Array.isArray(rightItems) ? rightItems : [])
  ];
  const activeMetrics = combined.filter(x => x !== 'n' && x !== 'newline');
  const rawOverrides = itemStyles || {};
  const normDefault = normalizeLabelStyle(labelStyle);
  if (normDefault === 'emoji' || normDefault === 'nf') {
    const allSame = activeMetrics.every(id => {
      const effective = rawOverrides[id] ? normalizeLabelStyle(rawOverrides[id]) : normDefault;
      return effective === normDefault;
    });
    if (allSame) {
      return { labelStyle: normDefault };
    }
    const materialized = {};
    for (const id of activeMetrics) {
      const effective = rawOverrides[id] ? normalizeLabelStyle(rawOverrides[id]) : normDefault;
      if (effective === 'emoji' || effective === 'nf') {
        materialized[id] = effective;
      }
    }
    return { labelStyle: 'text', itemStyles: materialized };
  }
  const sparse = {};
  for (const id of activeMetrics) {
    if (rawOverrides[id]) {
      const effective = normalizeLabelStyle(rawOverrides[id]);
      if (effective === 'emoji' || effective === 'nf') {
        sparse[id] = effective;
      }
    }
  }
  return { labelStyle: 'text', itemStyles: sparse };
}

/**
 * 原子安全更新單一 settings.json（防禦 BOM 與損壞設定檔，保留既有欄位）。
 * @param {string} settingsPath
 * @param {object} config
 * @param {object} [options={}]
 * @returns {{ path: string, updated: boolean, reason?: string }}
 */
export function updateSingleSettingsAtomicSync(settingsPath, config, options = {}) {
  const settings = readJsonWithBOMDefenseSync(settingsPath);
  if (settings === null) {
    return { path: settingsPath, updated: false, reason: 'corrupt_json_skipped' };
  }

  if (!settings.ui || typeof settings.ui !== 'object') settings.ui = {};
  settings.ui.language = config.lang;

  if (!settings.ui.footer || typeof settings.ui.footer !== 'object') settings.ui.footer = {};
  delete settings.ui.footer.theme;
  delete settings.ui.footer.style;
  delete settings.ui.labelStyle;

  settings.ui.footer.items = config.items;
  const rightItems = normalizeRightItems(config.rightItems, config.items);
  if (rightItems.length > 0) {
    settings.ui.footer.rightItems = rightItems;
  } else {
    delete settings.ui.footer.rightItems;
  }
  delete settings.ui.footer.rightAlign; // 清除已廢止的多模式欄位
  if (config.timeFormat) settings.ui.footer.timeFormat = config.timeFormat;
  if (config.barLength && !isNaN(config.barLength) && config.barLength > 0) {
    settings.ui.footer.barLength = config.barLength;
  }

  if (options.useR27StyleNormalization) {
    const normalizedStyles = normalizeR27FooterStyles(
      config.items,
      config.itemStyles,
      config.labelStyle || 'text',
      rightItems
    );
    settings.ui.footer.labelStyle = normalizedStyles.labelStyle;
    if (normalizedStyles.itemStyles !== undefined) {
      settings.ui.footer.itemStyles = normalizedStyles.itemStyles;
    } else {
      delete settings.ui.footer.itemStyles;
    }
  } else {
    settings.ui.footer.itemStyles = config.itemStyles;
    settings.ui.footer.labelStyle = config.labelStyle || 'text';
  }

  const command = options.statusLineCommand;
  if (options.updateStatusLine && command) {
    const existingSl = (settings.statusLine && typeof settings.statusLine === 'object' && !Array.isArray(settings.statusLine))
      ? settings.statusLine
      : {};
    const existingCmd = typeof existingSl.command === 'string' ? existingSl.command.trim() : '';
    const shouldHealDeadDeployed = Boolean(
      existingSl.enabled !== false &&
      options.hooksDir &&
      isDeadDeployedHardcodedStatusLineCommand(existingCmd, options.hooksDir)
    );
    if (!options.healDeadStatusLineOnly || shouldHealDeadDeployed) {
      const keepExisting = Boolean(
        !options.healDeadStatusLineOnly &&
        options.preserveExistingStatuslineCommand &&
        isOwnedStatusLineCommand(existingCmd) &&
        !shouldHealDeadDeployed
      );
      settings.statusLine = {
        ...existingSl,
        enabled: true,
        type: 'command',
        command: keepExisting ? existingSl.command : command
      };
    }
  }

  writeFileAtomicRetrySync(settingsPath, JSON.stringify(settings, null, 2));
  return { path: settingsPath, updated: true };
}

if (
  process.argv.includes('--auto-sync') &&
  isDirectExecution(import.meta.url, { treatEmptyArgv1AsDirect: false })
) {
  try {
    const homeDir = process.env.STATUSLINE_AUTO_SYNC_HOME || process.env.HOME || process.env.USERPROFILE || os.homedir();
    const workspacePath = process.env.STATUSLINE_AUTO_SYNC_WORKSPACE || process.cwd();
    maybeAutoSyncCliHooksSync({
      homeDir,
      workspacePath,
      verifyContentHashes: false
    });
  } catch (_) {}
  process.exit(0);
}
