# 步驟 4：三欄 Markdown 對照表完整範例（Reference）

> [!NOTE]
> 本檔案為步驟 4 全選 **39 項標準指標** 時的三欄對照表完整範本（每欄 $R = \lceil 39 / 3 \rceil = 13$ 列，採直向優先 Column-major 排列）。
> 實際執行時請將以下「單行標題 ＋ 表格」先輸出至對話視窗（Chat Response），再於同一回合呼叫單行極簡版 `ask_question`（`ask_question` 規則與 JSON 範本保留於主檔 `SKILL.md`）。

---

## zh-tw 全選 39 項輸出範例（標題含填寫規則 ＋ 13 列表格）

```markdown
📋 **目前已選取的狀態列指標（共 39 項）** — *於下方 Write-in 輸入序號或代碼（如 `2, e1, n, e:quota`；純數字/`t` 為文字、`e` 為 Emoji、`n` 為換行）：*

| # | 指標名稱（識別碼） | # | 指標名稱（識別碼） | # | 指標名稱（識別碼） |
|---|---|---|---|---|---|
| **1** | 🤖 模型名稱 (`model-name`) | **14** | 💎 訂閱方案 (`plan-tier`) | **27** | 💾 記憶體量 (`memory-usage`) |
| **2** | 🪪 使用中代理 (`agent-profile`) | **15** | 📧 帳號信箱 (`account-email`) | **28** | 🚀 Agy CLI 版本 (`cli-version`) |
| **3** | ⚡ 代理狀態 (`agent-state`) | **16** | 🧠 脈絡比例 (`context-used`) | **29** | 💬 對話 ID (`conversation-id`) |
| **4** | ⚙️ 運行模式 (`mode`) | **17** | 🧠 脈絡長條圖 (`context-used-bar`) | **30** | 📝 對話標題 (`conversation-title`) |
| **5** | 🪄 協調器 (`active-model`) | **18** | 💰 權杖數量 (`token-count`) | **31** | 🛡️ 沙盒狀態 (`sandbox-status`) |
| **6** | 🔋 五小時額度 (`quota`) | **19** | 💰 權杖長條圖 (`token-count-bar`) | **32** | 🔔 工具確認框 (`tool-confirmation`) |
| **7** | 🔋 五小時長條圖 (`quota-bar`) | **20** | 🎯 快取命中率 (`cache-hit-rate`) | **33** | 📥 待處理輸入 (`pending-input`) |
| **8** | ⏳ 五小時倒數 (`quota-reset-countdown`) | **21** | 🎯 快取命中圖 (`cache-hit-rate-bar`) | **34** | 🔄 背景任務數 (`background-tasks`) |
| **9** | 🕒 五小時時間 (`quota-reset-time`) | **22** | 📁 專案短路徑 (`project-path`) | **35** | 👥 活躍子代理 (`subagents`) |
| **10** | 📅 每週額度 (`quota-weekly`) | **23** | 📍 專案完整路徑 (`project-full-path`) | **36** | 📄 產出檔案數 (`artifacts`) |
| **11** | 📅 每週長條圖 (`quota-weekly-bar`) | **24** | 🔀 Git 分支 (`git-branch`) | **37** | 🧩 狀態列版本 (`plugin-version`) |
| **12** | ⏲️ 每週倒數 (`quota-weekly-countdown`) | **25** | 🔍 未提交變更 (`vcs-dirty`) | **38** | 🆕 狀態列更新提醒 (`plugin-update`) |
| **13** | 🗓️ 每週時間 (`quota-weekly-reset-time`) | **26** | 🗃️ 版控類型 (`vcs-type`) | **39** | 💻 Agy 2.0 版本 (`app-version`) |
```
