# FlareRouter

[简体中文](README.md) | [繁體中文](README.zh-Hant.md) | English

A personal AI gateway on a single Cloudflare Worker: it serves both OpenAI-compatible APIs (Chat Completions and Responses API) and the Anthropic Messages API, puts all your providers behind one URL and one key, and fails over to the next provider when one fails.

[![CI](https://github.com/HenryYannis/FlareRouter/actions/workflows/check.yml/badge.svg)](https://github.com/HenryYannis/FlareRouter/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![FlareRouter](docs/social-preview.png)

Built for one person: no user accounts, billing or quotas, no build step. The admin UI is HTML/CSS/JS injected into one page and bundled into the Worker. Errors are always returned and shown verbatim, never hidden.

![Overview](docs/screenshots/overview.webp)

![Upstreams](docs/screenshots/providers.webp)

![Settings](docs/screenshots/settings.webp)

## Features

- **Providers**: name, ID, protocol (OpenAI-compatible, OpenAI Responses, or Anthropic), base URL, API key (shown masked), model list (can be pulled from the provider's `/models` and ticked), enabled, order, timeout
- **Model Groups (Intelligent Scheduling & Load Balancing)**: aggregate models across different upstreams and providers into unified logical groups (e.g., `group/glm`, `group/claude`). Supports three core dispatch strategies: **Failover** (try healthy targets in strict priority order), **Round-Robin** (cycle sequential requests across healthy nodes for concurrency load balancing), and **Random** (pick a random starting target with circular failover); call using `group/{id}` or bare alias `{id}`; groups can be added directly to the global failover chain alongside single models; easily reorder targets with move up/down controls
- **OpenAI-compatible API**: `/v1/chat/completions` (SSE streaming passed through), `/v1/responses` (OpenAI Responses API, native forwarding and cross-protocol conversion), `/v1/embeddings`, `/v1/models` (dynamically filtered by the calling key's model access policy); images and audio: `/v1/images/generations`, `/v1/images/edits`, `/v1/audio/transcriptions`, `/v1/audio/speech` (TTS; aligned with the FlarePanel console gateway plus speech synthesis; forwarded as-is to the provider that lists the model)
- **Anthropic API**: `/v1/messages` (with streaming) and `/v1/messages/count_tokens`; works with Claude Code
- **Full 3-Protocol Automatic Conversion**: any of the three entry points (Chat Completions / Responses / Messages) can call any provider protocol; requests (`messages` ⇄ `input`/`instructions`), responses, streaming SSE events (Chunk ⇄ Responses Events ⇄ Anthropic Events), and tool calls are converted automatically
- **Model addressing**: `providerId/model` (e.g. `openrouter/google/gemini-2.5-pro`); model group `group/{groupId}` (e.g. `group/glm`); a bare model name or group alias (looked up in enabled providers and groups); or `FlareRouter/auto` (also accepts `auto`) to walk the failover chain from the top
- **Failover & Fast Circuit Breaking**: a network error, timeout or any non-2xx moves to the next entry in the chain; account-level failures (401/402/403/429 or quota exhausted) immediately fast-fail (0ms) and skip remaining models under the same provider; streams switch only before the upstream starts responding; the header `x-gateway-fallback: off` disables it for one request, and a setting disables it globally
- **Gateway Keys & Model Access Control**: authenticate with `Authorization: Bearer`, `x-api-key` or `api-key`; manage key names with compact ellipsis display for long keys; supports **Model Access Control** (Allow All / Whitelist / Blacklist), supporting single-model wildcard rules alongside coarse-grained access control **by group** (e.g. `group/*`, `group/glm`) and **by provider** (e.g. `provider/*`, `siliconflow/*`); includes coarse-grained category chips (quick-select by "Provider" or "Group") and a "Clear" rules button; supports Token quota limits with one-click usage reset; unified `[Copy] [Edit] [Delete]` action buttons; one-click key rotation, raw key unmasking, and deletion; D1 stores raw keys and hashes; unauthorized model calls are intercepted at the gateway entry within 0ms (403 Forbidden) and logged
- **Logs**: stored in D1, written asynchronously with `ctx.waitUntil`; filter by status, failover, protocol, provider, key, model or error text, and clear them; every failed attempt keeps the upstream's raw error
- **Admin page**: `/admin` on the same Worker, admin-password sign-in; tabs for Overview (with HTTP 400~504 error quick reference table), Upstreams, Groups, Keys, Test, Logs and Settings (failover and privacy redaction live under Settings); modular sources under `src/admin/` (`app.js`, `chat.js`, `i18n.js`, `style.css`, `chat.css`, `index.html`); supports Simplified Chinese, Traditional Chinese, and English; day/night theme follows the system like FlarePanel (manually switchable, with a glass style); Test supports multi-turn streaming, collapsible thinking, and Markdown (stored only in this browser)
- **Privacy & Data Redaction**: Outbound sensitive data (API keys, database connection strings, IPv4 addresses, custom sensitive keywords) are automatically replaced with deterministic tokens (e.g. `{{MASK_TOKEN_...}}`), and seamlessly restored in upstream responses (both non-streaming and SSE streams); tokens use deterministic hashing without degrading Prompt Cache hit rates; supports per-provider redaction policies (inherit global / always mask / bypass); automatically sanitizes call logs to prevent secrets from touching the database

## Deploy

Needs Node.js 22+ and a Cloudflare account (the free plan works).

```bash
git clone https://github.com/HenryYannis/FlareRouter.git
cd FlareRouter
npm install
npx wrangler login

# 1. KV for provider config: put the returned id in wrangler.toml [[kv_namespaces]]
npx wrangler kv namespace create flarerouter-config

# 2. D1 for gateway keys and logs: put the returned database_id in wrangler.toml [[d1_databases]]
npx wrangler d1 create flarerouter

# 3. Create the tables
npm run db:migrate

# 4. Admin password (typed interactively, never written to a file)
npx wrangler secret put ADMIN_PASSWORD

# 5. Deploy
npx wrangler deploy
```

It deploys to `https://flarerouter.<your-subdomain>.workers.dev`. To use your own domain, set `workers_dev = false` in `wrangler.toml` and uncomment `routes` with your hostname (the zone must be in the same Cloudflare account); `wrangler deploy` creates the DNS record and certificate. Delete any existing DNS record for that hostname first.

Then open `https://your-host/admin` and sign in with the admin password:

1. Under Upstreams, add providers (the base URL usually ends in `/v1`). You can save with an empty model list, then click "Pull from Provider" and tick models; ticks are saved as you go
2. Under Groups, aggregate models across different providers into unified logical groups (e.g., `group/glm`), setting dispatch strategies and failover priorities
3. Under Keys, create gateway API keys (plain text is shown once); configure fine-grained model rules or coarse-grained group/provider permissions
4. Under Test, run multi-turn streaming chats (real proxy/failover/logging); check results under Logs
5. Under Settings, configure the failover chain (supports single models and model groups `group/*`; if empty, the first model of each provider is used, in provider order), log retention and backup

(You can switch between Simplified Chinese, Traditional Chinese, and English in the top-right corner of the admin UI.)

To update, run `npx wrangler deploy`; when a new migration ships, run `npm run db:migrate` again (migrations already applied are skipped).

To deploy on every push: Cloudflare dashboard → Workers & Pages → your Worker → Settings → Build, connect the repo's `main` branch, and use the deploy command `npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`.

### Keep a private config and follow upstream (optional)

To commit your own KV/D1 IDs and domain to Git without making them public, keep a private repo as a downstream:

1. In the private repo, change only personal config such as `wrangler.toml`, leave every other file alone, and `git merge` this repo's `main` (don't squash)
2. Add a scheduled workflow to the private repo: `git fetch` this repo → `git merge upstream/main` → push if there are no conflicts, open an issue if there are
3. For instant sync when upstream changes, set the secrets `DOWNSTREAM_REPO` (e.g. `you/flarerouter-private`) and `DOWNSTREAM_TOKEN` (a fine-grained PAT with Contents read/write on the downstream) on your fork; `.github/workflows/notify-downstream.yml` then sends a `repository_dispatch` of type `flarerouter-updated`. Without those two secrets the step is skipped

## Configuration

### wrangler.toml

| Setting | Purpose |
| --- | --- |
| `[[kv_namespaces]]` `binding = "CONFIG"` | Provider config, settings, failed-login counters; replace `id` with your KV ID |
| `[[d1_databases]]` `binding = "DB"` | Gateway keys and call logs; replace `database_id` with your D1 ID; schema in `migrations/` |
| `workers_dev` / `routes` | workers.dev subdomain or your own domain |
| `[triggers] crons = ["0 19 * * *"]` | Daily at 19:00 UTC, delete logs older than the retention setting |
| `[observability]` | Workers logs and observability, on by default |

### Secrets and local variables

The only secret is `ADMIN_PASSWORD` (the admin page password):

- Production: `npx wrangler secret put ADMIN_PASSWORD`; never put it in `wrangler.toml`
- Local: `cp .dev.vars.example .dev.vars` and change `ADMIN_PASSWORD=change-me` to your own password (`.dev.vars` is in `.gitignore`)

Without `ADMIN_PASSWORD` the admin page can't be signed in to. Changing it signs out every session.

### Settings in the admin page

Providers, the failover chain and these settings are stored in KV and edited in the admin page:

- Failover on/off (on by default)
- Privacy & redaction: global toggle, built-in detection rules (API keys, database connection strings, IPv4) and custom sensitive keyword list
- Per-provider redaction policy (inherit global / always mask / bypass), timeout (default 60 seconds, at most 300), and whether to add `stream_options.include_usage` to streams (on by default)
- Log retention in days (default 30, 0 keeps logs forever)
- Whether to log message text (off by default; only metadata is logged)

Settings → Backup exports and imports the config. The export contains upstream keys in plain text, so keep it safe; an import replaces all current providers and settings.

## Usage

### OpenAI-compatible API

```bash
export GATEWAY_KEY=sk-fr-...   # a gateway key created in the admin page

# List models
curl https://ai.example.com/v1/models \
  -H "Authorization: Bearer $GATEWAY_KEY"

# Non-streaming
curl https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openrouter/google/gemini-2.5-pro","messages":[{"role":"user","content":"Hello"}]}'

# Call model group (intelligent routing: failover, round-robin, or random)
curl https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"group/glm","messages":[{"role":"user","content":"Hello"}]}'

# Streaming
curl -N https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Write a line of poetry"}]}'

# No failover for this request (a failure returns the upstream's raw error)
curl https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "x-gateway-fallback: off" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini/gemini-2.5-flash","messages":[{"role":"user","content":"hi"}]}'
```

In Cherry Studio, Chatbox, Cursor and similar clients: base URL `https://ai.example.com/v1`, key `sk-fr-...`, model `providerId/model` or `auto`.

Response headers `x-gateway-provider`, `x-gateway-model`, `x-gateway-attempts`, `x-gateway-fallback` and `x-gateway-protocol` show which provider actually served the request.
When every candidate fails, the HTTP status is the last upstream's status (502 if there was none), and `error.message` and `error.attempts` carry the raw error of every attempt.

`GET /health` needs no key and returns `{"status":"ok","name":"flarerouter"}`, for uptime checks.

### Anthropic API

#### Add an Anthropic provider

In the admin page, click **Providers → Add provider**, with protocol "Anthropic Messages":

- Base URL: `https://api.anthropic.com` (with or without `/v1`)
- API key: `sk-ant-...` (sent upstream as `x-api-key`; `anthropic-version` defaults to `2023-06-01`, or the caller's value when it sends one)
- "Pull from provider" requests the upstream's `/v1/models`

Other providers with an Anthropic-compatible API can be added the same way.

#### 3 Entry Points × 3 Upstream Protocol Conversions

| Entry point | Anthropic upstream | OpenAI Chat upstream | OpenAI Responses upstream |
| --- | --- | --- | --- |
| `POST /v1/messages` | Passed through (only `model` is replaced; the caller's `anthropic-version` and `anthropic-beta` are kept) | Converted to chat/completions; responses and streams converted back to Anthropic events | Converted to responses; responses and streams converted back to Anthropic events |
| `POST /v1/chat/completions` | Converted to Messages; responses and streams converted back to OpenAI chunks | Passed through | Converted to responses; responses and streams converted back to OpenAI chunks |
| `POST /v1/responses` | Converted to Messages; responses and streams converted back to Responses events | Converted to chat/completions; responses and streams converted back to Responses events | Passed through |

Conversion covers: system, multi-turn, images (base64 / URL), tools / tool_use / tool_call / tool_result, tool_choice, stop_reason ⇄ finish_reason, and usage (including cache hits).
The failover chain applies to all three entry points and can cross protocols (e.g. an official Claude 529 overload → a model on OpenRouter); once a stream starts, it no longer switches.
The response header `x-gateway-protocol` shows `entry->upstream`, e.g. `anthropic->openai`; logs also record both protocols.

`/v1/messages/count_tokens`: forwarded when the upstream is Anthropic; a local estimate when it is OpenAI-compatible (response header `x-gateway-estimated: 1`).

Errors use the entry point's format (`/v1/messages` returns `{"type":"error","error":{...}}`), and `message` keeps the upstream's raw error.

```bash
curl https://ai.example.com/v1/messages \
  -H "x-api-key: $GATEWAY_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","max_tokens":256,"messages":[{"role":"user","content":"Hello"}]}'
```

#### Claude Code

```bash
export ANTHROPIC_BASE_URL=https://ai.example.com
export ANTHROPIC_AUTH_TOKEN=sk-fr-your-gateway-key
# Set a model (Claude Code sends official names like claude-sonnet-…; if the gateway can't find one it returns 404)
export ANTHROPIC_MODEL=anthropic/claude-sonnet-4-5                # providerId/model, or auto
export ANTHROPIC_DEFAULT_HAIKU_MODEL=anthropic/claude-haiku-4-5   # fast model for background tasks
claude
```

Or put it in `~/.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://ai.example.com",
    "ANTHROPIC_AUTH_TOKEN": "sk-fr-your-gateway-key",
    "ANTHROPIC_MODEL": "anthropic/claude-sonnet-4-5",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "anthropic/claude-haiku-4-5"
  }
}
```

- `anthropic` above is the provider ID you chose in the admin page; use your own. The model can also point at an OpenAI-compatible provider (e.g. `openrouter/google/gemini-2.5-pro`) and the gateway converts the protocol.
- `ANTHROPIC_API_KEY` works in place of `ANTHROPIC_AUTH_TOKEN` (it sends an `x-api-key` header); the gateway accepts both.
- Instead of setting `ANTHROPIC_MODEL`, you can add the official model names Claude Code sends (e.g. `claude-sonnet-4-5`) to a provider's model list; the gateway matches by model name.

### Model Groups & Scheduling Strategies

In the admin page under **Groups**, you can aggregate similar models across multiple upstream providers into a single logical group endpoint (clients call via `group/{groupId}` or bare `{groupId}`):

- **Failover**: Always routes to the first priority healthy target in the group. If the primary target fails (timeout, billing/quota error, 4xx/5xx), FlareRouter seamlessly falls back to the 2nd and 3rd candidate nodes.
- **Round-Robin**: Edge counters distribute incoming requests sequentially across all healthy nodes in the group for load balancing and concurrency smoothing. If the currently selected node fails, request execution cascades down to remaining candidates.
- **Random**: Picks a random healthy node in the group as the starting target, achieving decentralized lightweight traffic distribution with circular fallback on failure.
- **Failover Chain Integration**: You can directly add `group/{groupId}` to the global failover chain under **Settings → Failover**. During failover execution, the gateway automatically expands the group into its constituent healthy targets for multi-tiered disaster recovery orchestration.

## Privacy & Data Redaction

Aligned with enterprise-grade AI security gateway standards (such as Magpie). When sending prompts, contextual codebase snippets, or logs to LLMs, FlareRouter prevents production credentials (API keys, Bearer tokens, database connection URIs, IPv4 addresses) and custom sensitive terms (real names, trade secrets) from leaking to upstream model providers.

### Core Architecture & Highlights

- **Bidirectional Transparent Restoration**:
  1. **Inbound Masking**: Before requests leave for upstream LLMs, FlareRouter scans and replaces sensitive values with deterministic tokens (e.g., `{{MASK_TOKEN_...}}`, `{{MASK_CUSTOM_...}}`) in sub-milliseconds;
  2. **Model Processing**: Upstream models only perceive placeholders during reasoning and tool-calling;
  3. **Outbound Restoration**: As soon as the response flows back to the caller, FlareRouter seamlessly replaces all placeholders with their original values. Downstream clients and automated agents receive real secrets without any client-side code modification.
- **Proprietary SSE Token Stream Restorer**:
  Solves the notorious LLM streaming challenge where models fragment placeholder tokens into micro-chunks (e.g. `{{`, `MASK_`, `CUSTOM_`, `218a703b`, `}}`), causing traditional per-chunk regex replacers to fail. FlareRouter buffers within a minimal sliding window and restores plaintext the exact moment the closure `}}` arrives, ensuring streaming feels identical to native typing.
- **Prompt Cache Friendly**:
  Deterministic hashing guarantees identical values produce identical placeholders across requests, preserving 100% of Anthropic and DeepSeek Prompt Cache hit rates.
- **Edge KV Persistence**:
  Placeholder mappings are permanently stored in Cloudflare KV. Unlike traditional gateways that store mappings in ephemeral process memory (which are lost upon restart), FlareRouter guarantees accurate de-anonymization across multi-turn sessions and server reboots with zero database migrations.
- **Per-Provider Granular Policy**:
  Configure redaction behavior per provider (`inherit global` / `always mask` / `bypass`). For example, bypass local/private models while enforcing strict redaction for third-party relays.
- **Audit Logging**:
  Logs persisted to D1 automatically strip raw secrets. The admin dashboard provides an asynchronous inspection modal allowing operators to cross-check masked tokens against their original values.

## Development

```bash
cp .dev.vars.example .dev.vars          # set a local admin password
npm run db:migrate:local
npx wrangler dev                         # http://localhost:8787/admin

npm test                                 # Miniflare tests (fake OpenAI + fake Anthropic upstreams): auth, proxying, protocol conversion, streaming, failover, logs, cron cleanup and more
npm run check                            # wrangler deploy --dry-run
```

GitHub Actions (`.github/workflows/check.yml`) runs on every pull request and every push to `main`: syntax check, `npm test`, `npm run check` and a gitleaks secret scan.

## Notes and limits

- Apart from `model` being replaced with the upstream's real model name, the request body is forwarded as is; streaming requests get `stream_options.include_usage` by default (turn it off in a provider's settings if that provider rejects it).
- When the upstream returns no usage, token counts are a rough estimate from the text length.
- The timeout covers only the wait for response headers; streamed output after that is not time-limited.
- Provider config is cached for 30 seconds per Worker instance, and gateway-key checks for 30 seconds (a revoked key may keep working on other instances for up to 30 seconds).
- Admin sign-in: 10 wrong passwords in a row lock that IP out for 15 minutes; sessions last 7 days, with an HttpOnly + Secure + SameSite=Strict cookie.
- Logs are kept for 30 days by default and cleaned up daily at 19:00 UTC by the cron trigger; message text is not logged by default.
- Image generation / edits, speech transcription and TTS use the same gateway keys as chat; they are forwarded as-is after resolving the provider by model (failover supported). Anthropic providers skip embeddings and media endpoints. Default body limit 25 MB and media timeout 120 s (override with `MAX_MEDIA_BYTES`, `MEDIA_TIMEOUT_MS`). No Cloudflare Workers AI binding.
- Protocol conversion limits:
  - Anthropic → OpenAI: `cache_control`, `top_k`, server tools (web_search etc.) and citations are dropped. Thinking becomes `reasoning_content`, and its signature is kept as `reasoning_signature`. Upstream OpenAI `reasoning_content` becomes a thinking block; unsigned thinking is rewritten to plain text before it is sent back to Anthropic to avoid rejection of unsigned blocks. PDF documents become OpenAI `file` parts, which fail on upstreams that don't support them.
  - OpenAI → Anthropic: when neither `max_tokens` nor `max_completion_tokens` is sent, the model's output limit recorded by "Fetch from Provider" is used (Anthropic and OpenRouter report one), otherwise 4096 (`0` is kept); `temperature` is clamped to 0–1; `n`, `logprobs` and `seed` are not forwarded; `json_object` / `json_schema` are folded into the system prompt. `reasoning_content` becomes a thinking block; unsigned thinking is rewritten to plain text before it is sent back to Anthropic. A signature round-trips as `reasoning_signature`.
  - Across protocols, a `stop_sequence` stop is reported as a normal stop (OpenAI doesn't distinguish them).
  - Tool JSON Schemas are forwarded as is; some OpenAI-compatible providers are strict about schemas (e.g. reject `$schema` or `format`), so Claude Code against such an upstream may get a 400, shown verbatim.
- `/v1/messages/count_tokens` is not logged; against an OpenAI upstream it is a rough estimate.

## Related

- [FlarePanel](https://github.com/HenryYannis/FlarePanel): one admin dashboard for several Cloudflare Pages sites (comments, page views, member accounts, R2 files), also build-free and Cloudflare-only.

## License

[MIT](LICENSE) © 2026 Henry Yannis
