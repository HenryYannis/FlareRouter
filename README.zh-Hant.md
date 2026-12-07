# FlareRouter

[简体中文](README.md) | 繁體中文 | [English](README.en.md)

部署在單一 Cloudflare Worker 上的個人 AI 閘道：同時提供 OpenAI 相容介面（Chat Completions 與 Responses API）和 Anthropic Messages 介面，把多家服務商集中到一個網址、一把密鑰，失敗時自動切換到下一家。

[![CI](https://github.com/HenryYannis/FlareRouter/actions/workflows/check.yml/badge.svg)](https://github.com/HenryYannis/FlareRouter/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![FlareRouter](docs/social-preview.png)

為個人自用設計：沒有使用者系統、計費和配額，不需建置，管理頁拆成 HTML/CSS/JS 後由入口注入成單頁打進 Worker。錯誤訊息一律原文回傳、原文顯示，不做隱藏。

![概覽](docs/screenshots/overview.webp)

![上游](docs/screenshots/providers.webp)

![設定](docs/screenshots/settings.webp)

## 功能

- **服務商管理**：名稱、ID、協定類型（OpenAI 相容 / OpenAI Responses / Anthropic）、Base URL、API Key（頁面只顯示遮罩後的預覽）、模型清單（可從服務商的 `/models` 拉取後勾選）、啟用、順序、逾時
- **模型分組（智慧調度與負載均衡）**：將不同上游、不同提供商的模型聚合為統一分組（如 `group/glm`、`group/claude`）。提供三種核心調度規則：**順序容災**（Failover，依優先級依次嘗試）、**輪詢均衡**（Round-Robin，請求在組內各健康節點按序輪流分發以均衡負載）、**隨機分流**（Random，隨機選取起始節點）；用戶端以 `group/{id}`（或別名 `{id}`）直接發起呼叫；分組可無縫加入全局容災鏈中，與單模型混合編排；組內模型支援靈活上移/下移排序
- **OpenAI 相容介面**：`/v1/chat/completions`（串流 SSE 原樣轉送）、`/v1/responses`（OpenAI Responses API，含原生轉送與跨協定轉換）、`/v1/embeddings`、`/v1/models`（自動依目前呼叫密鑰的模型權限策略動態過濾）；圖片與語音：`/v1/images/generations`、`/v1/images/edits`、`/v1/audio/transcriptions`、`/v1/audio/speech`（TTS；對齊控制台閘道並補充合成，依模型找到服務商後原樣轉送）
- **Anthropic 介面**：`/v1/messages`（含串流）、`/v1/messages/count_tokens`，Claude Code 可直接接入
- **協定全自動互轉**：三種入口（Chat Completions / Responses / Messages）都能呼叫任意協定的服務商，請求體（`messages` ⇄ `input`/`instructions`）、回應、串流 SSE 事件（Chunk ⇄ Responses 事件 ⇄ Anthropic 事件）、工具呼叫全自動無縫轉換
- **模型定址**：`服務商 ID/模型`，例如 `openrouter/google/gemini-2.5-pro`；模型分組 `group/{分組 ID}`（如 `group/glm`）；也可只寫模型名稱或分組別名（在已啟用服務商和分組中尋找）；提供 `FlareRouter/auto`（兼任 `auto`），依容災鏈從頭嘗試
- **容災切換與智慧熔斷**：失敗（網路錯誤、逾時、任何非 2xx）就依容災鏈換下一個；同服務商遇 401/402/403/429 或欠費/配額用盡等帳號級故障時自動 0ms 快速熔斷跳過該商剩餘模型；串流請求只在上游開始回傳之前切換；請求標頭 `x-gateway-fallback: off` 可單次關閉，設定中也可整體關閉
- **呼叫密鑰與模型限制**：以 `Authorization: Bearer`、`x-api-key` 或 `api-key` 驗證；管理頁支援密鑰名稱管理、長密鑰中間省略安全顯示；支援**模型存取控制**（全部允許 / 白名單模式 / 黑名單模式），不僅支援單模型萬用字元規則，更支援**按分組**（如 `group/*`、`group/glm`）和**按服務商**（如 `provider/*`、`siliconflow/*`）的大粒度權限授權與攔截；提供大粒度快捷標籤選擇器（可按「服務商」或「分組」一鍵勾選）與「清空」規則按鈕；支援 Token 配額上限與一鍵重置已用；操作列統一為 `[複製] [編輯] [刪除]` 三聯按鈕；支援一鍵輪換、隨時查看明文、刪除；D1 儲存明文與雜湊；越權請求由閘道入口 0ms 快速攔截（403 Forbidden）並記錄稽核日誌
- **呼叫日誌**：存在 D1，以 `ctx.waitUntil` 非同步寫入；可依狀態、容災、協定、服務商、密鑰、模型、錯誤關鍵字篩選，可清空；失敗的每次嘗試都記錄上游原始錯誤
- **管理頁**：同一個 Worker 的 `/admin`，以管理員密碼登入；概覽（含 HTTP 常見錯誤 400~504 速查表）、上游、分組、密鑰、測試、日誌、設定（含容災與隱私脫敏）；模組化原始碼位於 `src/admin/`（`app.js`、`chat.js`、`i18n.js`、`style.css`、`chat.css`、`index.html`）；支援簡體/繁體/English 三語切換；日夜模式預設跟隨系統（與 FlarePanel 一致），可手動切換，含玻璃風格；「測試」支援多輪串流、思考過程摺疊與 Markdown（僅存本機瀏覽器）
- **隱私與資料脫敏**：出站前自動將敏感資訊（API Key、資料庫連線密碼、IPv4、自訂敏感詞）替換為確定性暗號（如 `{{MASK_TOKEN_...}}`），並在上游模型回應（含非串流與串流 SSE）時無縫還原；暗號基於確定性雜湊，不破壞 Prompt Cache 命中率；支援針對單一服務商設定脫敏策略（如官方直連放行，第三方代理強制脫敏）；記錄日誌時自動保護敏感內容，防止憑據落庫

## 部署

需要 Node.js 22+ 和一個 Cloudflare 帳號（免費方案即可）。

```bash
git clone https://github.com/HenryYannis/FlareRouter.git
cd FlareRouter
npm install
npx wrangler login

# 1. 建立 KV（服務商設定）：把輸出的 id 填入 wrangler.toml 的 [[kv_namespaces]]
npx wrangler kv namespace create flarerouter-config

# 2. 建立 D1（呼叫密鑰 + 日誌）：把輸出的 database_id 填入 wrangler.toml 的 [[d1_databases]]
npx wrangler d1 create flarerouter

# 3. 建立資料表
npm run db:migrate

# 4. 設定管理員密碼（互動輸入，不會寫入檔案）
npx wrangler secret put ADMIN_PASSWORD

# 5. 部署
npx wrangler deploy
```

預設部署到 `https://flarerouter.<你的子網域>.workers.dev`。想用自己的網域：在 `wrangler.toml` 中把 `workers_dev` 改成 `false`，取消 `routes` 的註解並填上網域（網域須在同一個 Cloudflare 帳號下），`wrangler deploy` 會自動建立 DNS 記錄和憑證；該子網域已有 DNS 記錄的話請先刪除。

部署後開啟 `https://你的網址/admin`，以管理員密碼登入：

1. 在「上游」頁新增服務商（Base URL 通常以 `/v1` 結尾）。模型清單可留空儲存，再按「從服務商拉取」勾選寫入；勾選即時寫入
2. 在「分組」頁可將不同服務商的模型聚合為統一邏輯分組（如 `group/glm`），設定調度策略與容災優先級
3. 在「密鑰」頁產生密鑰，明文只顯示一次；可配置細粒度模型規則或大粒度分組/服務商權限
4. 在「測試」頁可多輪試聊（串流，走真實轉發/容災/日誌）；在「日誌」頁查看結果
5. 在「設定」頁配置容災鏈（支援選擇單一模型與模型分組 `group/*`，留空則依服務商順序取每家的第一個模型）、日誌保留與備份

（管理頁右上角可隨時切換簡體中文、繁體中文或 English。）

之後更新程式碼只需 `npx wrangler deploy`；有新的資料庫遷移時再執行一次 `npm run db:migrate`（已執行過的遷移會自動略過）。

想推送即部署：Cloudflare 控制台 → Workers & Pages → 你的 Worker → 設定 → 建置，連結 GitHub 儲存庫的 `main`，部署指令填 `npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`。

### 保留個人設定並跟隨上游更新（選用）

想把自己的 KV/D1 ID、網域提交到 Git 又不想公開時，可以建立一個私有儲存庫作為下游：

1. 私有儲存庫中只改 `wrangler.toml` 等個人設定，其餘檔案不動，以 `git merge` 合併本儲存庫的 `main`（不要 squash）
2. 在私有儲存庫加一個排程工作流程：`git fetch` 本儲存庫 → `git merge upstream/main` → 沒有衝突就推送，有衝突就開 issue
3. 想上游一更新就立即同步：在你的 fork 設定 Secrets `DOWNSTREAM_REPO`（如 `you/flarerouter-private`）和 `DOWNSTREAM_TOKEN`（對下游有 Contents 讀寫權限的細粒度 PAT），`.github/workflows/notify-downstream.yml` 會送出 `repository_dispatch`（類型 `flarerouter-updated`）；沒有設定這兩個 Secrets 時自動略過

## 設定

### wrangler.toml

| 項目 | 作用 |
| --- | --- |
| `[[kv_namespaces]]` `binding = "CONFIG"` | 服務商設定、各項設定、登入失敗次數；`id` 換成自己建立的 KV ID |
| `[[d1_databases]]` `binding = "DB"` | 呼叫密鑰、呼叫日誌；`database_id` 換成自己建立的 D1 ID，資料表結構在 `migrations/` |
| `workers_dev` / `routes` | 使用 workers.dev 子網域還是自己的網域 |
| `[triggers] crons = ["0 19 * * *"]` | 每天 UTC 19:00 依「日誌保留天數」清理舊日誌 |
| `[observability]` | Workers 日誌與可觀測性，預設開啟 |

### 機密與本機變數

唯一的機密是 `ADMIN_PASSWORD`（管理頁登入密碼）：

- 線上：`npx wrangler secret put ADMIN_PASSWORD`，不要寫入 `wrangler.toml`
- 本機：`cp .dev.vars.example .dev.vars`，把 `ADMIN_PASSWORD=change-me` 改成自己的密碼（`.dev.vars` 已列入 `.gitignore`）

未設定 `ADMIN_PASSWORD` 時無法登入管理頁。變更密碼會讓所有舊工作階段失效。

### 管理頁中的設定

服務商、容災鏈和以下設定都存在 KV 中，在管理頁修改：

- 容災開關（預設開啟）
- 隱私與脫敏：全域脫敏開關、內建敏感規則（API Key、資料庫連線字串、IPv4）與自訂敏感詞清單
- 每個服務商的脫敏策略（跟隨全域 / 開啟 / 關閉）、逾時（預設 60 秒，最長 300 秒），以及串流時是否補上 `stream_options.include_usage`（預設開啟）
- 日誌保留天數（預設 30，0 為永久保留）
- 是否記錄訊息原文（預設關閉，只記錄中繼資料）

「設定 → 備份」可以匯出／匯入設定（匯出檔含上游 Key 明文，請妥善保管；匯入會整體覆蓋目前的服務商與設定）。

## 呼叫範例

### OpenAI 相容介面

```bash
# 列出模型
curl https://ai.example.com/v1/models \
  -H "Authorization: Bearer sk-fr-你的密鑰"

# 非串流
curl https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer sk-fr-你的密鑰" \
  -H "Content-Type: application/json" \
  -d '{"model":"openrouter/google/gemini-2.5-pro","messages":[{"role":"user","content":"你好"}]}'

# 呼叫模型分組（依分組設定的策略智慧調度，如順序容災、輪詢均衡或隨機分流）
curl https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer sk-fr-你的密鑰" \
  -H "Content-Type: application/json" \
  -d '{"model":"group/glm","messages":[{"role":"user","content":"你好"}]}'

# 串流
curl -N https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer sk-fr-你的密鑰" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"寫一句詩"}]}'

# 本次不容災（失敗直接回傳上游原始錯誤）
curl https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer sk-fr-你的密鑰" \
  -H "x-gateway-fallback: off" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini/gemini-2.5-flash","messages":[{"role":"user","content":"hi"}]}'
```

在 Cherry Studio、Chatbox、Cursor 等用戶端中：API 位址填 `https://ai.example.com/v1`，密鑰填 `sk-fr-...`，模型填 `服務商 ID/模型` 或 `auto`。

回應標頭會帶上 `x-gateway-provider`、`x-gateway-model`、`x-gateway-attempts`、`x-gateway-fallback`、`x-gateway-protocol`，方便查看這次實際走了哪一家。
所有候選都失敗時，HTTP 狀態取最後一次上游的狀態碼（沒有則為 502），`error.message` 和 `error.attempts` 中有每一次嘗試的原始錯誤。

`GET /health` 不需要密鑰，回傳 `{"status":"ok","name":"flarerouter"}`，可用於存活檢查。

### Anthropic 介面

#### 新增 Anthropic 服務商

在管理頁「服務商 → 新增服務商」，協定類型選「Anthropic Messages」：

- Base URL：`https://api.anthropic.com`（帶不帶 `/v1` 都可以）
- API Key：`sk-ant-...`（閘道以 `x-api-key` 傳給上游；`anthropic-version` 預設為 `2023-06-01`，呼叫方有帶就沿用呼叫方的）
- 「從服務商拉取」會請求上游的 `/v1/models`

其他提供 Anthropic 相容介面的服務商也可以用這個類型新增。

#### 三種入口 × 三種上游協定轉換

| 入口 | 上游是 Anthropic | 上游是 OpenAI 相容 (Chat) | 上游是 OpenAI Responses |
| --- | --- | --- | --- |
| `POST /v1/messages` | 原樣轉送（只換 model，`anthropic-version`、`anthropic-beta` 沿用呼叫方的） | 轉成 chat/completions，回應和串流轉回 Anthropic 事件 | 自動轉換請求體與串流事件 |
| `POST /v1/chat/completions` | 轉成 Messages，回應和串流轉回 OpenAI chunk | 原樣轉送 | 自動轉換請求體與串流事件 |
| `POST /v1/responses` | 轉成 Messages，回應和串流轉回 Responses 事件 | 轉成 chat/completions，回應和串流轉回 Responses 事件 | 原樣轉送 |

轉換涵蓋：system、多輪對話、圖片（base64 / URL）、tools / tool_use / tool_result、tool_choice、stop_reason ⇄ finish_reason、usage（含快取命中）。
容災鏈對三種入口都有效，可以跨協定切換（例如 Claude 官方 529 過載 → 換到 OpenRouter 上的模型），串流開始回傳後不再切換。
回應標頭 `x-gateway-protocol` 顯示這次是 `入口->上游`，例如 `anthropic->openai`；日誌中也會記錄入口協定和上游協定。

`/v1/messages/count_tokens`：上游是 Anthropic 時直接轉送；上游是 OpenAI 相容時回傳本機估算（回應標頭 `x-gateway-estimated: 1`）。

錯誤依入口協定的格式回傳（`/v1/messages` 回傳 `{"type":"error","error":{...}}`），`message` 中保留上游原始錯誤。

```bash
curl https://ai.example.com/v1/messages \
  -H "x-api-key: sk-fr-你的密鑰" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'
```

#### 接入 Claude Code

```bash
export ANTHROPIC_BASE_URL=https://ai.example.com
export ANTHROPIC_AUTH_TOKEN=sk-fr-你的呼叫密鑰
# 指定模型（Claude Code 預設會送出 claude-sonnet-… 這類官方名稱，閘道找不到就會回傳 404）
export ANTHROPIC_MODEL=anthropic/claude-sonnet-4-5                # 服務商 ID/模型，或 auto
export ANTHROPIC_DEFAULT_HAIKU_MODEL=anthropic/claude-haiku-4-5   # 背景小任務用的快速模型
claude
```

也可以寫入 `~/.claude/settings.json`：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://ai.example.com",
    "ANTHROPIC_AUTH_TOKEN": "sk-fr-你的呼叫密鑰",
    "ANTHROPIC_MODEL": "anthropic/claude-sonnet-4-5",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "anthropic/claude-haiku-4-5"
  }
}
```

- 上面的 `anthropic` 是你在管理頁為服務商取的 ID，請換成自己的；模型也可以指向 OpenAI 相容的服務商（如 `openrouter/google/gemini-2.5-pro`），閘道會自動轉換協定。
- 用 `ANTHROPIC_API_KEY` 取代 `ANTHROPIC_AUTH_TOKEN` 也可以（送出的是 `x-api-key` 標頭），閘道兩種都接受。
- 也可以不設 `ANTHROPIC_MODEL`，而是把 Claude Code 送出的官方模型名稱（如 `claude-sonnet-4-5`）直接寫入某個服務商的模型清單，閘道會依模型名稱比對。

### 模型分組與調度策略

在管理頁「分組」中可將跨服務商、跨廠商的同類模型聚合為一個統一的分組入口（用戶端呼叫格式：`group/{分組ID}` 或 `{分組ID}`）：

- **順序容災 (Failover)**：始終優先呼叫組內排在首位的健康模型，若首選失敗（網路逾時、欠費、4xx/5xx）則自動無縫降級嘗試組內第 2、第 3 個候選節點。
- **輪詢均衡 (Round-Robin)**：在閘道邊緣動態記錄請求計數器，依次輪換將新請求分發至組內各健康節點，實現多帳號、多渠道間的負載均衡與並發削峰；若目前輪到的節點失敗，仍會繼續向下嘗試剩餘候選。
- **隨機分流 (Random)**：每次請求隨機挑選組內一個健康節點作為起始目標，實現去中心化的輕量隨機流量分流；若隨機命中的節點失敗，則順延環形容災。
- **全局容災鏈融合**：在「設定 → 容災切換」的容災鏈中，可直接新增 `group/{分組ID}`。當請求進入容災流程時，閘道會自動將該分組展開為其包含的所有健康目標，實現多層容災編排。

## 隱私與資料脫敏

對齊企業級安全網關（如 Magpie）的資料防護標準。在向大模型發送 Prompt、上下文程式碼或排查日誌時，嚴防生產憑證（API Key、Bearer Token、資料庫連線字串、IPv4）與自訂私有詞（如真實姓名、商業機密）洩漏給外部大模型廠商。

### 核心機制與優勢

- **雙向無感還原（已恢復）**：
  1. **入站替換**：網關在將請求發送給上游大模型前，毫秒級攔截敏感資訊並替換為確定性暗號（如 `{{MASK_TOKEN_...}}`、`{{MASK_CUSTOM_...}}`）；
  2. **模型處理**：上游大模型僅感知暗號占位符並完成推理或工具生成（Tool Calling）；
  3. **出口還原**：網關在把回應回傳給呼叫端的一瞬間，自動將暗號無縫還原為真實敏感詞。客戶端或自動化智慧體拿到的是真值，無需改動任何下游業務邏輯。
- **獨創 SSE Token 碎片滑動拼接還原器**：
  攻克了大模型在串流打字輸出時，將暗號切碎成多個極小微包（例如 `{{`、`MASK_`、`CUSTOM_`、`218a703b`、`}}`）導致單幀正規表示式無法匹配的行業難題。網關在滑動視窗拼齊閉合符號的瞬間完成明文解密，串流打字與非串流同樣順暢。
- **Prompt Cache 友善**：
  暗號採用確定性雜湊演算法，相同敏感詞在請求中產生的暗號完全一致，完全不破壞 Anthropic / DeepSeek 的前綴快取（Prompt Cache）命中率。
- **純邊緣 KV 持久化**：
  暗號對應由 Cloudflare KV 永久保存，克服了傳統網關「只存單機記憶體、重啟即失效」的痛點，支援跨對話、跨歷史的多輪對話精準還原，且無需執行資料庫遷移。
- **細粒度服務商策略**：
  每個服務商可單獨配置脫敏規則（`跟隨全域` / `強制開啟` / `強制放行`）。例如對本機部署模型直連放行，對第三方中轉代理強制開啟脫敏。
- **日誌安全稽核**：
  寫入 D1 的呼叫日誌已自動過濾敏感內容，管理後台提供非同步明細視窗，支援安全核對脫敏前後的原詞與占位符對照。

## 本機開發與自我測試

```bash
cp .dev.vars.example .dev.vars          # 改成本機用的管理員密碼
npm run db:migrate:local
npx wrangler dev                         # http://localhost:8787/admin

npm test                                 # Miniflare 自我測試（假 OpenAI + 假 Anthropic 上游）：驗證、轉送、協定互轉、串流、容災、日誌、Cron 清理等
npm run check                            # wrangler deploy --dry-run
```

GitHub Actions（`.github/workflows/check.yml`）會在每次 PR 和推送到 `main` 時執行：語法檢查、`npm test`、`npm run check`、gitleaks 密鑰掃描。

## 說明與限制

- 請求內容除了 `model` 換成上游的實際模型名稱，其餘欄位原樣轉送；串流請求預設補上 `stream_options.include_usage`（某個服務商不接受的話，可在編輯中關閉）。
- 上游沒有回傳 usage 時，token 數依字數粗略估算。
- 逾時只計算到上游回傳回應標頭為止，之後的串流輸出不限時長。
- 服務商設定在每個 Worker 執行個體中快取 30 秒；呼叫密鑰驗證快取 30 秒（撤銷後，其他執行個體最多 30 秒後生效）。
- 管理員登入：連續 10 次密碼錯誤會依 IP 鎖定 15 分鐘；工作階段 7 天，Cookie 為 HttpOnly + Secure + SameSite=Strict。
- 日誌預設保留 30 天，每天 UTC 19:00 由 Cron 清理；預設不記錄訊息原文。
- 圖片生成 / 編輯、語音辨識 / TTS 與 chat、embeddings、messages 一樣走呼叫密鑰驗證，依模型解析服務商後原樣轉送（支援容災）；Anthropic 協定的服務商不接 embeddings 與媒體介面（容災時自動略過）。請求體預設上限 25MB，媒體逾時預設 120 秒（可用環境變數 `MAX_MEDIA_BYTES`、`MEDIA_TIMEOUT_MS` 調整）。不支援 Cloudflare Workers AI 綁定。
- 協定互轉的限制：
  - Anthropic → OpenAI：`cache_control`、`top_k`、伺服器端工具（web_search 等）、引用（citations）會被捨棄。`thinking` 轉成 `reasoning_content`，簽章放在 `reasoning_signature`。上游 OpenAI 的 `reasoning_content` 會轉成 thinking 區塊；沒有簽章的 thinking 在送回 Anthropic 前改成普通文字，避免無簽章區塊被拒絕。PDF 文件轉成 OpenAI `file` 片段，上游不支援時會報錯。
  - OpenAI → Anthropic：未傳 `max_tokens`（或 `max_completion_tokens`）時，先用「從服務商拉取」時記下的該模型輸出上限（Anthropic 官方、OpenRouter 等會提供），沒有再預設 4096（顯式 0 會保留）；`temperature` 限制在 0–1；`n`、`logprobs`、`seed` 不轉送；`json_object` / `json_schema` 會折進 system；帶 `reasoning_signature` 的思考按 thinking 區塊送回。
  - 跨協定時命中 `stop_sequence` 會回報為一般結束（OpenAI 不區分）。
  - 工具的 JSON Schema 原樣轉送；部分 OpenAI 相容服務商對 Schema 較挑剔（如不接受 `$schema`、`format`），用 Claude Code 呼叫這類上游時可能回傳 400，錯誤原文會直接顯示。
- `/v1/messages/count_tokens` 不寫入呼叫日誌；上游為 OpenAI 時是粗略估算。

## 相關專案

- [FlarePanel](https://github.com/HenryYannis/FlarePanel)：Cloudflare Pages 多站點管理後台，管理留言、瀏覽量、會員帳號和 R2 檔案，同樣不需建置、純 Cloudflare 部署。

## 授權條款

[MIT](LICENSE) © 2026 程小宝
