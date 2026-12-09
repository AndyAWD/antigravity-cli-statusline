# 設定檔規範（Reference）

> [!IMPORTANT]
> 本檔案記錄狀態列設定檔的 JSON 結構與跨平台執行命令規範。
> 1. **禁止以 `read_file` 或 `edit_file` 工具直接存取 `~/.gemini/` 下的 `settings.json`** — 所有設定檔更新均由 `scripts/configure-statusline.mjs` 自動處理。
> 2. **禁止改寫、簡化、重新格式化任何 JSON 區塊或路徑範本**。

---

## 目錄

- [1. 三層設定檔架構與優先級](#1-三層設定檔架構與優先級)
- [2. statusLine 物件結構（macOS / Linux）](#2-statusline-物件結構macos--linux)
- [3. statusLine 物件結構（Windows）](#3-statusline-物件結構windows)
- [4. ui.language 與 ui.footer.items 結構](#4-uilanguage-與-uifooteritems-結構)
- [5. 原生 /statusline 斜線指令支援](#5-原生-statusline-斜線指令支援)
- [6. 跨電腦移植與相容性設計](#6-跨電腦移植與相容性設計)
- [7. 掛鉤部署清單與模組化相容規範](#7-掛鉤部署清單與模組化相容規範)

---

## 1. 三層設定檔架構與優先級

`configure-statusline.mjs` 腳本會自動同步更新三層設定檔，確保 CLI 本體與狀態列渲染腳本讀取一致的設定：

| 層級 | 路徑語法 | 動態解析方式 | 優先級 |
|---|---|---|---|
| **CLI 專屬設定檔（最高優先級）** | `~/.gemini/antigravity-cli/settings.json` | 展開 `$HOME` / `USERPROFILE` | **🔥 最高（覆蓋全域）** |
| **全域設定檔** | `~/.gemini/settings.json` | 展開 `$HOME` / `USERPROFILE` | 中 |
| **專案設定檔** | `<workspace>/.gemini/settings.json` | 當前工作區根目錄 | 條件性（若存在）|

> [!NOTE]
> CLI 專屬設定檔 `~/.gemini/antigravity-cli/settings.json` 由 `agy` CLI 讀取以決定 `statusLine.command`。`configure-statusline.mjs` 會在保留使用者既有屬性（如 `permissions`、`trustedWorkspaces`、`model`、`colorScheme` 等）的前提下，局部更新 `ui.language`、`ui.footer` 與 `statusLine`。

---

## 2. statusLine 物件結構（macOS / Linux）

寫入下列 JSON 至**所有三層**設定檔的根節點（無空格路徑與含空格路徑分別如下）：

```json
"statusLine": {
  "enabled": true,
  "type": "command",
  "command": "exec /bin/sh <真實的使用者家目錄絕對路徑>/.gemini/antigravity-cli/hooks/run-statusline.sh"
}
```

若使用者家目錄含空白（或單引號等特殊字元），則以 POSIX 單引號安全包裹：

```json
"statusLine": {
  "enabled": true,
  "type": "command",
  "command": "exec /bin/sh '/Users/John Doe/.gemini/antigravity-cli/hooks/run-statusline.sh'"
}
```

> [!IMPORTANT]
> **為什麼 macOS / Linux 改用無版號動態啟動器 `exec /bin/sh .../run-statusline.sh`**：
> `agy` CLI 的狀態列執行器底層透過非互動式（Non-interactive）`/bin/sh -c "<command>"` 呼叫掛鉤，預設 `PATH` 僅包含 `/usr/bin:/bin:/usr/sbin:/sbin`。過去若將 `process.execPath`（例如 `~/.nvm/versions/node/v24.0.0/bin/node`）寫死於 `settings.json`，只要使用者日後升級至 Node.js v26 並移除舊版 v24，狀態列便會立刻報錯並於累積失敗 30 次後在該次工作階段暫停。
> 透過 `run-statusline.sh` 無狀態即時探測（依序檢查顯式覆寫 `STATUSLINE_NODE_BIN`、逐段掃描 `PATH`、NVM `alias/default` 鏈與 `fnm` 預設別名、Homebrew 穩定連結與 `node@*` keg-only、NVM / fnm / Volta / mise / asdf / nodenv / proto / `n` 真實版本安裝目錄並以數值 SemVer 排序擇高，最後才退回系統路徑與 shims；同時精準僅排除 `.app/` 與內嵌資源路徑，絕不誤殺路徑含 `antigravity` 的家目錄，亦絕不 `source nvm.sh` 以免超過 5 秒逾時），搭配前導 `exec /bin/sh` 與腳本尾端 `exec "$NODE_BIN" ...`，既能保持兩層父行程樹（相容 `getCliMemoryMB()`）與自動適應未來 Node.js 升級，亦不依賴 `+x` 執行權限；並支援 `--hook-target` 供 `hooks.json` 跨平台複用。
> 若環境暫時完全找不到任何 `node`，`run-statusline.sh` 會輸出 `[Statusline] Node.js not found - install Node.js to resume` 並以退出碼 `0` 結束，避免累積 30 次失敗遭 `agy` 停用，待裝好 Node.js 後下次刷新即可自動恢復。

> ⚠️ **絕對禁止照抄** `<真實的使用者家目錄絕對路徑>` 此類佔位符。AI 代理必須透過 `configure-statusline.mjs` 動態解析當前系統環境中真實的絕對路徑。

---

## 3. statusLine 物件結構（Windows）

詳見 [windows.md §5](windows.md#5-settingsjson-中-windows-路徑跳脫範本)。Windows 上因 `agy.exe` 底層透過 Go `exec.CommandContext(ctx, "cmd", "/c", command)` 呼叫，任何雙引號 `"` 都會被 Go 的 `syscall.EscapeArg` 轉義為 `\"` 並被後續命令解析器當作字面雙引號字元，因此 Windows 指令**絕對禁止包含雙引號 `"`**：
- 若掛鉤目錄路徑**不含空白與 cmd 控制字元**，寫入無雙引號的 `<hooksDir>\run-statusline.cmd`：

```json
"statusLine": {
  "enabled": true,
  "type": "command",
  "command": "<真實的使用者家目錄絕對路徑>\\.gemini\\antigravity-cli\\hooks\\run-statusline.cmd"
}
```

- 若掛鉤目錄路徑**包含空白**（例如 `C:\Users\John Doe`）且無 cmd 控制字元，則寫入無雙引號的 `pushd <hooksDir> && run-statusline.cmd --popd`（`run-statusline.cmd` 入口啟動後立即 `popd` 還原原工作目錄）：

```json
"statusLine": {
  "enabled": true,
  "type": "command",
  "command": "pushd C:\\Users\\John Doe\\.gemini\\antigravity-cli\\hooks && run-statusline.cmd --popd"
}
```

- 僅當路徑包含 `&`、`^`、`%`、`(`、`)`、`!` 等極端 cmd 控制字元時，才防禦性退讓為無雙引號的 `node --import file:///... -e 0`。

> [!NOTE]
> Windows 系統下即使 `PATH` 暫時缺少 `node.exe`（或剛切換/升級 Node.js 版本如 `nvm-windows`、`fnm`、`Volta`、`mise`、`proto`、`Scoop`、官方安裝包），`run-statusline.cmd` 會先透過 `cmd.exe` 內建 `%%~$PATH:I`（零 `where.exe` 子行程）與標準安裝路徑，再掃描各版本管理工具真實安裝目錄（支援有無 `v` 前綴資料夾，含 `%LOCALAPPDATA%\Volta`、`%MISE_DATA_DIR%`／`%LOCALAPPDATA%\mise`、`%PROTO_HOME%`、`%SCOOP%`）依純十進位數值 SemVer 自動挑選最新可用版本（最後才退回 shims）；若完全找不到 `node.exe`，則輸出 `[Statusline] Node.js not found - install Node.js to resume` 並以 `exit /b 0` 結束，防止觸發連續 30 次失敗停用機制。

---

## 4. ui.language 與 ui.footer.items 結構

```json
"ui": {
  "language": "zh-tw",
  "footer": {
    "labelStyle": "text",
    "items": [
      "model-name",
      "quota",
      "context-used",
      "memory-usage"
    ]
  }
}
```

- `ui.language` 可為 `zh-tw` / `zh-cn` / `us` / `jp`
- `ui.footer.labelStyle` 可為 `"text"`（預設，顯示文字標籤與冒號，如 `模型: Gemini 3.1 Pro`）、`"emoji"`（以專屬 Emoji 取代文字標籤並省略冒號，如 `🤖 Gemini 3.1 Pro`）或 `"nf"`（以 Nerd Font 圖示取代文字標籤並省略冒號，需終端機安裝 Nerd Font，如 `nf-fa-robot` (`U+EE0D`) + 空白 + `Gemini 3.1 Pro`）
- `ui.footer.items` 為英文識別碼陣列，順序決定狀態列主左側顯示順序
- `ui.footer.rightItems`（選用）是單一右欄的一維陣列，只包含標準指標 ID 或內部的 `n` 空列佔位；尾端 `n` 會被修剪，沒有有效指標時不儲存此鍵。各列的 `│` 固定對齊。
- 排序式以獨立的 `r` 切換至右欄，例如 `e:model-name, n, e:git-branch, r, e:pending-input`。以 `r` 開頭可只顯示右欄（`items: []`）；第二個以後的 `r` 不再切欄。`r` 不是樣式前綴。
- 支援的識別碼（共 41 項）：`model-name` / `agent-profile` / `agent-state` / `mode` / `active-model` / `quota` / `quota-bar` / `quota-reset-countdown` / `quota-reset-time` / `quota-weekly` / `quota-weekly-bar` / `quota-weekly-countdown` / `quota-weekly-reset-time` / `plan-tier` / `account-email` / `context-used` / `context-used-bar` / `token-count` / `token-count-bar` / `cache-hit` / `cache-hit-bar` / `cache-hit-total` / `cache-hit-total-bar` / `project-path` / `project-full-path` / `git-branch` / `vcs-dirty` / `vcs-type` / `memory-usage` / `cli-version` / `conversation-id` / `conversation-title` / `sandbox-status` / `tool-confirmation` / `pending-input` / `background-tasks` / `subagents` / `artifacts` / `plugin-version` / `plugin-update` / `app-version`
- 特殊識別碼：左側 `items` 中的 `n`（也接受 `newline`）強制換行；右側 `rightItems` 中的 `n` 表示留空一列。
- 自訂設定：
  - `ui.footer.labelStyle`：標籤顯示樣式（`"text"`、`"emoji"` 或 `"nf"`，預設 `"text"`）
  - `ui.footer.barLength`：長條圖格數（預設 `10`）
  - `ui.footer.timeFormat`：重置時間格式，可選 `"smart"` / `"auto"`（預設，同日 `HH:mm`、跨日 `yyyy/MM/dd HH:mm`）、`"yyyy/MM/dd HH:mm"`、`"12h"`、`"24h"`
  - 渲染器與歷史鍵防禦：目前狀態列採用 `standard` 渲染器（透過 `lib/renderers/index.mjs` 管理）。`ui.footer.theme`（及 `ui.footer.style`、`ui.labelStyle`）為向下相容之清理鍵，於讀取與配置時會主動移除；未來若新增動畫或自訂風格（如 `dino`），應採用明確設定鍵（例如 `ui.footer.renderer`），不得重複使用 `ui.footer.theme`

---

## 5. 原生 `/statusline` 斜線指令支援

Antigravity CLI 內建 `/statusline` 斜線指令，可於 TUI 互動介面中直接管理狀態列：

- `/statusline`：切換啟用或停用狀態列。
- `/statusline <command>`：直接設定自訂狀態列命令並立即啟用（無需重啟 CLI）。
- `/statusline on` / `/statusline off`：明確開啟或關閉自訂狀態列。
- `/statusline delete` / `/statusline reset`：清除自訂命令並還原為內建預設狀態列。

此外，`configure-statusline.mjs` 亦向下相容維護舊版 CLI 所需的設定項目，無須由 AI 代理手動編輯設定檔。

---

## 6. 跨電腦移植與相容性設計

### 寫入 `settings.json` 時

- **macOS / Linux**：使用 `exec /bin/sh <hooksDir>/run-statusline.sh`（路徑含空白或特殊字元時以單引號安全包裹），不再寫死特定版本 `process.execPath`。啟動器會於執行當下即時解析 `PATH`、NVM、fnm、Homebrew（含 `node@*`）、Volta、mise、asdf、nodenv、proto 與 `n` 等路徑，升級 Node.js 後免重設即可自動適應。
- **Windows**：使用無雙引號的 `<hooksDir>\run-statusline.cmd`（含空白路徑使用 `pushd <hooksDir> && run-statusline.cmd --popd`；極端控制字元才退回 `node --import file:///... -e 0`）。完全避開 Go `exec.Command("cmd", "/c", command)` 的 `\"` 字面引號污染，同時支援在版本切換或 `PATH` 遺失時自動退讓搜尋可用 `node.exe`（含無 `v` 前綴之 Volta / mise / proto 目錄）。

### 跨電腦移植時的自動更新機制

由於複製設定檔到新電腦時絕對路徑可能改變，在新電腦執行本技能的 `configure-statusline.mjs` 時，腳本會自動動態解析新電腦的絕對路徑並更新設定。

---

## 7. 掛鉤部署清單與模組化相容規範

1. **四層模組化架構與遞迴部署**：
   - `skills/agy-cli-statusline/scripts/lib/` 依職責劃分為四層：`core/`、`collectors/`、`metrics/` 與 `renderers/`。
   - 執行 `configure-statusline.mjs` 時，會一併將 `statusline-quota.mjs`、`fetch-local-quota.mjs`、跨平台動態啟動器（`run-statusline.sh` 純 LF 與 `0o755`、`run-statusline.cmd` 純 CRLF）、遞迴複製的 `hooks/lib/`（保留四層目錄結構）以及 `.hook-version.json` 部署至 `~/.gemini/antigravity-cli/hooks/`。
   - `hooks/.hook-version.json` 記錄所有已部署檔案（含 `statusline-quota.mjs`、`fetch-local-quota.mjs`、`run-statusline.sh`、`run-statusline.cmd` 與 `lib/**/*.mjs`）的 SHA-256 雜湊值，供 `diagnose-statusline.mjs` 驗證同步狀態。
2. **`statusLine.command` 與 `trusted_hooks.json` 相容性**：
   - 採用固定無版號動態啟動器（`run-statusline.sh` / `run-statusline.cmd`）後，使用者僅需在首次從舊版升級時執行 `/statusline <command>` 或重啟 `agy` 完成一次 `~/.gemini/trusted_hooks.json` 白名單（`statusLine:<command>`；註：屬未定義於官方手冊之 CLI 實作觀察行為）授權，日後無論升級或切換 Node.js 版本（如 v24 → v26）或更新外掛內部模組，指令字串皆維持不變，無須重複授權。
