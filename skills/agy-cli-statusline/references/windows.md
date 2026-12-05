# Windows 平台特定規範（Reference）

> [!IMPORTANT]
> 本檔案記錄 Windows 平台的編碼與路徑相容規範。
> 1. **禁止以 `read_file` 或 `edit_file` 工具直接存取 `~/.gemini/` 下的 `settings.json`** — 所有設定檔更新均由 `scripts/configure-statusline.mjs` 自動處理。
> 2. **禁止改寫、簡化、重新格式化任何程式碼區塊內容**。

---

## 目錄

- [1. UTF-8 BOM 編碼鐵則（寫設定檔絕對禁止帶 BOM）](#1-utf-8-bom-編碼鐵則寫設定檔絕對禁止帶-bom)
- [2. Windows 寫檔強制 `{ encoding: 'utf8' }`](#2-windows-寫檔強制-encoding-utf8)
- [3. Windows BOM 自動清理（由配置腳本自動執行）](#3-windows-bom-自動清理由配置腳本自動執行)
- [4. 記憶體查詢：Get-CimInstance 取代已棄用的 wmic](#4-記憶體查詢get-ciminstance-取代已棄用的-wmic)
- [5. settings.json 中 Windows 路徑跳脫範本](#5-settingsjson-中-windows-路徑跳脫範本)
- [6. 舊版 sh.exe 相容橋接器廢棄說明（Issue #8）](#6-舊版-shexe-相容橋接器廢棄說明issue-8)
- [7. 子行程（Child Process）執行：強制 windowsHide: true](#7-子行程child-process執行強制-windowshide-true)

---

## 1. UTF-8 BOM 編碼鐵則（寫設定檔絕對禁止帶 BOM）

Windows 上有多個「預設帶 UTF-8 BOM（`EF BB BF`）」的寫檔路徑，無論代理使用 PowerShell 還是 cmd 觸發都可能中招。agy CLI（Go）的 JSON 解析器遇到 BOM 會直接崩潰報 `invalid character 'ï' looking for beginning of value`，且錯誤訊息完全看不出是編碼問題。

### ❌ 絕對禁止的寫檔路徑

寫入任何 `.gemini` 之下的 JSON 設定檔（`settings.json` 等）時，**絕對禁止**走下列任一路徑：

- ❌ **PowerShell 5.1**：`Set-Content -Encoding UTF8`、`Out-File -Encoding UTF8`、`Add-Content -Encoding UTF8`、`>` / `>>` 重新導向（**全部帶 BOM 且不可關閉**）
- ❌ **PowerShell 7+**：`Set-Content -Encoding UTF8`、`Out-File -Encoding UTF8`（**仍預設帶 BOM**；必須改用 `-Encoding utf8NoBOM`）
- ❌ **cmd 經由 PowerShell**：`powershell -Command "Set-Content ..."`、`pwsh -c "Out-File ..."`——表面在 cmd 環境，BOM 來源實際仍是 PowerShell
- ❌ **.NET 預設多載**：`[IO.File]::WriteAllText($p, $json)`、`[IO.File]::WriteAllText($p, $json, [Text.Encoding]::UTF8)`（兩者皆帶 BOM）
- ❌ **Python**：`open(p, 'w', encoding='utf-8-sig')`（顯式 BOM）、或在 Windows 上未指定 `encoding` 退回系統 locale（如 cp950，會直接破壞 JSON）
- ❌ **編輯器**：Notepad「UTF-8 with BOM」、舊版 Visual Studio 新檔預設、`code --wait` 後手動儲存為 UTF-8 with BOM
- ❌ **剪貼簿管線**：`clip` 或第三方剪貼簿管理員可能注入 BOM

### ✅ 必須改用的「保證不寫 BOM」路徑

按優先順序：

1. **首選**：Agent 內建的檔案寫入工具（純 UTF-8 無 BOM，不經由 Shell 中介）
2. **次選（PowerShell 7+）**：`Set-Content -Encoding utf8NoBOM`
3. **跨版本保險方案（PS 5.1 / PS 7 / .NET Framework / .NET Core 全版本通用）**：
   ```powershell
   [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
   ```
   透過明確傳入 `UTF8Encoding($false)`，保證無 BOM。
4. **Node 腳本路徑**：
   ```bash
   node -e "require('fs').writeFileSync(path, json, {encoding:'utf8'})"
   ```
   Node 的 UTF-8 預設不含 BOM。

### 寫入後驗證（強制）

每寫完一份設定檔，必須再次讀取前 3 個位元組驗證；若為 `EF BB BF`，必須就地剝除並重寫，直到通過為止。這是 Windows 上唯一可靠的最後一道防線：

```powershell
$b = [System.IO.File]::ReadAllBytes($path)
if ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) {
  [System.IO.File]::WriteAllBytes($path, $b[3..($b.Length-1)])
}
```

若步驟 1 預檢階段曾標記出已被 BOM 污染的設定檔，本步驟必須一併執行上述剝除流程，將既有檔案修正為無 BOM 版本。

---

## 2. Windows 寫檔強制 `{ encoding: 'utf8' }`

部署 Hook 主腳本（`statusline-quota.mjs`）與背景快取程式（`fetch-local-quota.mjs`）時，所有 `fs.writeFileSync` 或 `fs.writeFile` 呼叫**必須且強制指定 `{ encoding: 'utf8' }`**。

若未指定，Windows 預設會以 UTF-16 編碼寫入檔案，導致 agy CLI 啟動時發生解析錯誤並直接崩潰。

```js
// ✅ 正確
fs.writeFileSync(targetPath, content, { encoding: 'utf8' });

// ❌ 錯誤（Windows 上會寫成 UTF-16）
fs.writeFileSync(targetPath, content);
```

---

## 3. Windows BOM 自動清理（由配置腳本自動執行）

`configure-statusline.mjs` 在讀寫設定檔時，會自動偵測並剝除檔案開頭的 `EF BB BF`（UTF-8 BOM），無須由 AI 代理手動呼叫 `read_file` 讀取設定檔。

---

## 4. 記憶體查詢：Get-CimInstance 取代已棄用的 wmic

Microsoft 已於 Windows 11 預設棄用並移除 `wmic`。在查詢 CLI 行程記憶體用量（WorkingSetSize）時，使用 PowerShell `Get-CimInstance Win32_Process`，同時相容 Windows 10 與 11。

---

## 5. settings.json 中 Windows 路徑跳脫範本

### 為什麼 Windows 平台使用無雙引號動態啟動器 `run-statusline.cmd`（架構評估）

在跨平台評估中，Windows 的 `statusLine.command` 存在幾個關鍵的系統底層限制：
1. **Go `exec.CommandContext(ctx, "cmd", "/c", command)` 與 `\"` 字面引號污染陷阱（最關鍵）**：
   在 Windows 版 `agy.exe` 中，底層是透過 Go 標準庫 `exec.CommandContext(ctx, "cmd", "/c", command)` 執行狀態列指令。Go 的 `syscall.EscapeArg` 在組裝 Windows `CreateProcessW` 命令列時，只要參數包含空白或雙引號，就會在外層包裹雙引號 `"..."`，並將**內部所有的雙引號 `"` 強制加上反斜線轉義為 `\"`**。然而 `cmd.exe /c` 僅會剝除最外層的雙引號，**不會解開 `\"` 跳脫**，因而導致字面引號污染路徑與命令。
2. **升級／切換 Node.js 版本自適應需求**：為讓 Windows 使用者在透過官方安裝包、`nvm-windows`、`fnm`、`Volta`（含 `%VOLTA_HOME%` 與 `%LOCALAPPDATA%\Volta`）、`mise`、`proto` 或 `Scoop` 升級、切換或重裝 Node.js 後（即使當下 `PATH` 未立即生效）皆可自動恢復，改以同目錄的無狀態 Batch 啟動器 `run-statusline.cmd` 統一入口；並強制使用純 CRLF 與無 UTF-8 BOM。
3. **`.cmd` 安全設計鐵則**：`run-statusline.cmd` **嚴禁開啟 `EnableDelayedExpansion`**（避免含 `!` 路徑遭吃字），**嚴禁使用包覆 `%USERPROFILE%` / `%LOCALAPPDATA%` 等外部路徑變數的 `if (...)` 括號區塊**（避免路徑含 `)` 造成 `cmd.exe` 語法錯誤），先以 `cmd.exe` 內建 `%%~$PATH:I`（零 `where.exe` 子行程）尋找 `node.exe`，找不到時再依序探測穩定別名與真實版本目錄（掃描 `*` 並支援有無 `v` 前綴之版本目錄，最後才退回 shims）並以純十進位數值 SemVer 比較取最高版，且精準僅排除 `electron.exe` / `antigravity.exe` 與嵌入式資源路徑段（絕不誤殺 `C:\Users\antigravity\...`）；若完全找不到 `node.exe`，僅印出純 ASCII `[Statusline] Node.js not found - install Node.js to resume`（避免 CP950 亂碼）並回傳 `exit /b 0`（避免觸發 `agy` 連續 30 次失敗停用該次工作階段狀態列），亦支援 `--hook-target` 模式供 `hooks.json` 複用。

因此，Windows 平台上的 `statusLine.command` **絕對禁止包含任何雙引號 `"`**，並依掛鉤目錄路徑特性自動選擇：
- **路徑不含空白與 cmd 控制字元時（多數情況）**：直接寫入 `<hooksDir>\run-statusline.cmd`。
- **路徑包含空白（例如 `C:\Users\John Doe\...`）且無 cmd 控制字元時**：寫入無雙引號的 `pushd <hooksDir> && run-statusline.cmd --popd`（`pushd` 支援跨磁碟切換，進入 `run-statusline.cmd` 後若第 1 參數為 `--popd` 立即執行 `popd` 還原原始工作目錄）。
- **路徑含 `&`、`^`、`%`、`(`、`)`、`!` 等 cmd 控制字元時（極端邊界）**：防禦性退讓為無雙引號且 URL 編碼的 `node --import file:///... -e 0`。

`statusLine` 物件的 `command` 欄位在 Windows 平台範本（無空格路徑）：

```json
"statusLine": {
  "enabled": true,
  "type": "command",
  "command": "<真實的使用者家目錄絕對路徑>\\.gemini\\antigravity-cli\\hooks\\run-statusline.cmd"
}
```

若使用者家目錄包含空格（例如 `C:\Users\John Doe`），則為：

```json
"statusLine": {
  "enabled": true,
  "type": "command",
  "command": "pushd C:\\Users\\John Doe\\.gemini\\antigravity-cli\\hooks && run-statusline.cmd --popd"
}
```

> ⚠️ **絕對禁止照抄** `<真實的使用者家目錄絕對路徑>` 此佔位符。`configure-statusline.mjs` 會動態解析當前系統環境中的真實絕對路徑（例如 `C:\Users\andy`）替換之。

---

## 6. 舊版 sh.exe 相容橋接器廢棄說明（Issue #8）

### 歷史背景與廢棄原因

早期版（`< v1.3.5`）的 agy CLI 狀態列執行器在部分 Windows 環境下曾依賴 `sh -c` 執行指令。為避免以 `powershell.exe` 替代 `sh.exe` 導致每次更新閃爍黑色終端機視窗，過去 `configure-statusline.mjs` 會透過 `csc.exe /target:winexe` 在本地編譯一個無簽章、靜默轉發 `cmd.exe /c` 的 `sh.exe`（`4,608` 位元組）至 `%LOCALAPPDATA%\agy\bin\sh.exe`。

然而，此類本機動態編譯且無數位簽章的隱藏執行檔易觸發企業防毒軟體（如 Symantec 自動防護掃描 `Heur.AdvML.B`）誤判為惡意軟體並隔離，進而中斷後續執行。自 `agy.exe (v1.3.5+)` 起，Windows 底層已全面改由 Go `exec.CommandContext(ctx, "cmd", "/c", command)` 原生執行狀態列指令，不再需要 `sh.exe` 橋接器。

### 現行處置機制

1. **停止編譯 `sh.exe`**：`configure-statusline.mjs` 已移除 `csc.exe` 與 `sh_hidden.cs` 本地編譯流程，設定階段不再衍生外部編譯器或 PowerShell 子行程。
2. **自動清理舊版微型 `sh.exe` 殘留**：於 Windows 執行設定時，`cleanupLegacyWindowsShBridge()` 會檢查 `%LOCALAPPDATA%\agy\bin\sh.exe`；僅當該檔存在、非符號連結（Symbolic Link）且檔案大小 `<= 16,384` 位元組（對應舊版編譯的 `4,608` 位元組橋接器，排除大於 `1.5 MB` 的真實 Git / MSYS2 `sh.exe`）時予以安全移除。
3. **舊版 CLI 升級建議**：若極早期環境仍使用 `< v1.3.5` 的 `agy` 並出現 `sh` 缺失錯誤，應升級 `agy` CLI 至 `v1.3.5+`（目前為 `1.5.10+`），切勿手動複製 `powershell.exe` 或編譯未簽署 `sh.exe`。

---

## 7. 子行程（Child Process）執行：強制 windowsHide: true

在 Node.js 中使用 `child_process.spawn` 或 `child_process.execSync` 呼叫外部指令（如 `git`、`Get-CimInstance`）時，作業系統預設會瞬間彈出並關閉黑色終端機視窗。在高頻率背景輪詢場景下會造成毀滅性的視覺干擾（持續閃爍）。

**強制規範**：所有 `spawn` 與 `execSync` 呼叫必須攜帶 `{ windowsHide: true }`：

```js
execSync(cmd, { windowsHide: true, encoding: 'utf8' });
spawn(cmd, args, { windowsHide: true });
```
