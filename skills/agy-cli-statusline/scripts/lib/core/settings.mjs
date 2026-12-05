import { promises as fs } from 'fs';
import os from 'os';
import path, { join } from 'path';
import { fileURLToPath } from 'url';

/**
 * 從標準輸入（stdin）讀取中繼資料字串（附帶 400 毫秒逾時與 TTY 防護）。
 * @param {number} [timeoutMs=400]
 * @returns {Promise<string>}
 */
export async function readStdin(timeoutMs = 400) {
  if (process.stdin.isTTY) {
    return '';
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
      resolve(data);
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

/**
 * 依中繼資料候選欄位解析目前工作區專案目錄（支援 file:// URI 自動轉換）。
 * @param {object} [meta]
 * @returns {string}
 */
export function resolveProjectPath(meta) {
  const candidates = [
    meta?.project?.path,
    meta?.workspace?.project_dir,
    meta?.workspace?.current_dir,
    meta?.cwd
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      const cleaned = c.trim();
      if (cleaned.startsWith('file://')) {
        try {
          return fileURLToPath(cleaned);
        } catch (_) {}
      }
      return cleaned;
    }
  }
  return process.cwd();
}

/**
 * 非同步讀取並合併三層設定檔（全域 -> CLI 專屬 -> 專案層），並自動清除遺留干擾欄位。
 * @param {object} [meta]
 * @param {{ homeDir?: string }} [options]
 * @returns {Promise<object>}
 */
export async function getSettingsAsync(meta, options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const globalPath = join(homeDir, '.gemini', 'settings.json');
  const cliPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  const projectDir = resolveProjectPath(meta);
  const projectPath = join(projectDir, '.gemini', 'settings.json');
  let settings = {};

  try {
    const globalContent = await fs.readFile(globalPath, 'utf8');
    const parsed = JSON.parse(globalContent.replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      settings = parsed;
    }
  } catch (_) {}

  try {
    const cliContent = await fs.readFile(cliPath, 'utf8');
    const cliSettings = JSON.parse(cliContent.replace(/^\uFEFF/, ''));
    if (cliSettings && typeof cliSettings === 'object' && !Array.isArray(cliSettings)) {
      const prevOrch = settings.orchestrator;
      settings = { ...settings, ...cliSettings };
      if (
        prevOrch && typeof prevOrch === 'object' && !Array.isArray(prevOrch) &&
        cliSettings.orchestrator && typeof cliSettings.orchestrator === 'object' && !Array.isArray(cliSettings.orchestrator)
      ) {
        settings.orchestrator = { ...prevOrch, ...cliSettings.orchestrator };
      }
      if (cliSettings.ui) {
        settings.ui = { ...settings.ui, ...cliSettings.ui };
        if (cliSettings.ui.footer) {
          settings.ui.footer = { ...settings.ui.footer, ...cliSettings.ui.footer };
        }
      }
    }
  } catch (_) {}

  try {
    const projContent = await fs.readFile(projectPath, 'utf8');
    const projSettings = JSON.parse(projContent.replace(/^\uFEFF/, ''));
    if (projSettings && typeof projSettings === 'object' && !Array.isArray(projSettings)) {
      const prevOrch = settings.orchestrator;
      settings = { ...settings, ...projSettings };
      if (
        prevOrch && typeof prevOrch === 'object' && !Array.isArray(prevOrch) &&
        projSettings.orchestrator && typeof projSettings.orchestrator === 'object' && !Array.isArray(projSettings.orchestrator)
      ) {
        settings.orchestrator = { ...prevOrch, ...projSettings.orchestrator };
      }
      if (projSettings.ui) {
        settings.ui = { ...settings.ui, ...projSettings.ui };
        if (projSettings.ui.footer) {
          settings.ui.footer = { ...settings.ui.footer, ...projSettings.ui.footer };
        }
      }
    }
  } catch (_) {}

  // 防禦：若設定檔中遺留測試主題（如 dino 或非標準屬性），主動清除以避免干擾
  if (settings?.ui?.footer?.theme) {
    delete settings.ui.footer.theme;
  }
  if (settings?.ui?.footer?.style) {
    delete settings.ui.footer.style;
  }
  if (settings?.ui?.labelStyle) {
    delete settings.ui.labelStyle;
  }

  return settings;
}

/**
 * 計算狀態列可用渲染寬度（優先取 meta.terminal_width，啟動預設值 80 時退回快取寬度）。
 * @param {object} [meta]
 * @param {object} [cachedAccount={}]
 * @returns {number}
 */
export function resolveTerminalWidth(meta, cachedAccount = {}) {
  const rawWidth = typeof meta?.terminal_width === 'number' ? meta.terminal_width : 0;
  if (rawWidth > 80) {
    return Math.max(40, rawWidth - 15);
  }
  if (cachedAccount?.terminalWidth && cachedAccount.terminalWidth > 80) {
    return Math.max(40, cachedAccount.terminalWidth - 15);
  }
  if (rawWidth > 0) {
    return Math.max(40, rawWidth - 15);
  }
  const fallbackCols = process.stdout?.columns || 135;
  return Math.max(40, fallbackCols - 15);
}

/**
 * 依作業系統產生無版號、升級 Node.js 後可自動適應的 statusLine.command 執行指令字串：
 * - Windows：絕對不含雙引號（避免 Go exec.Command("cmd", "/c", ...) 轉義為 \"）；
 *   常規路徑直接呼叫 `<hooksDir>\run-statusline.cmd`，含空白則使用 `pushd <hooksDir> && run-statusline.cmd --popd`；
 *   若路徑含 cmd 控制字元（極端邊界）才防禦性退讓為無雙引號 `node --import file:///... -e 0`。
 * - macOS / Linux：產生 `exec /bin/sh <hooksDir>/run-statusline.sh`（含空白或特殊字元以安全單引號跳脫），
 *   不寫死特定版本 `process.execPath`，並以雙重 `exec` 原地替換保持兩層父行程樹完整。
 * @param {string} statuslineScriptPath
 * @param {string} [platform=process.platform]
 * @param {string} [_execPath=process.execPath]
 * @returns {string}
 */
export function getStatusLineCommand(statuslineScriptPath, platform = process.platform, _execPath = process.execPath) {
  const cleanPath = String(statuslineScriptPath || '').replace(/^"(.*)"$/, '$1');
  const p = platform === 'win32' ? path.win32 : path.posix;
  const hooksDir = p.dirname(cleanPath);

  if (platform === 'win32') {
    const launcherPath = p.join(hooksDir, 'run-statusline.cmd');
    if (/[&|^%()!<>"]/.test(hooksDir)) {
      const encodedPath = cleanPath
        .replace(/\\/g, '/')
        .replace(/^\//, '')
        .split('/')
        .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg).replace(/!/g, '%21')))
        .join('/');
      return `node --import file:///${encodedPath} -e 0`;
    }
    if (/\s/.test(hooksDir)) {
      return `pushd ${hooksDir} && run-statusline.cmd --popd`;
    }
    return launcherPath;
  }

  const launcherPath = p.join(hooksDir, 'run-statusline.sh');
  if (/^[A-Za-z0-9_./@+-]+$/.test(launcherPath)) {
    return `exec /bin/sh ${launcherPath}`;
  }
  const quoted = `'${launcherPath.replace(/'/g, "'\\''")}'`;
  return `exec /bin/sh ${quoted}`;
}
