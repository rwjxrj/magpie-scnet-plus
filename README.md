[English](README.md) | [中文](README.zh-CN.md)

# magpie-scnet-plus

![SCNet](icon.png)

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An OpenCode / [magpie](https://github.com/yetone/magpie) provider plugin (`scnet`) that connects **SCNet (超算互联网)** full model catalog, per-model free-credit quotas, dynamic `FREE` model badges, web Cookie sign-in, and daily check-in to any agent routed through magpie: Claude Code, Codex, Gemini CLI, OpenCode, pi, and others. Zero runtime dependencies.

## Differences from `magpie-scnet-connect`

Both plugins sign in to the same `scnet` channel (`www.scnet.cn` + `api.scnet.cn/api/llm/v1`) and share the same account credit pool. **magpie-scnet-plus** differs in four key ways:

- **Full model catalog + gateway merge**: Exposes all SCNet models from `~/.sclaw/agent/models.json` (not only `priceLabel === 'free'` / `SCNet-Max`) and merges additional live models returned by `GET /models`.
- **Web Cookie sign-in**: Adds a guided browser Cookie login (`F12 → Network → Refresh`) that opens the SCNet console page, parses `Cookie` / `Token` input, and exchanges an `sk-…` key with full session cookies.
- **Per-model quota windows & dynamic `FREE` badges**: Reports active free-credit packages per model (`amount` / `limit` / `runsOutAt`) and dynamically marks models with active free balance (`balance > 0`) as `free: true` + `tag: 'FREE'`.
- **Desktop session reuse**: When importing the local SCNet Desktop Client key, validates and reuses its `accessToken` session cookie when still active (falling back to API key mode if expired).

## Architecture

```
 Claude Code / Codex / OpenCode / pi …
        │  Anthropic · Responses · Chat · Gemini
        ▼
 magpie gateway (127.0.0.1:3425)
        │  OpenAI Chat Completions (stream / non-stream)
        ▼
 magpie-scnet-plus ── auth · catalog merge · effort map · retry · quota
        ├──▶ https://api.scnet.cn/api/llm/v1/chat/completions   (LLM inference)
        ├──▶ https://api.scnet.cn/api/llm/v1/models             (live model list)
        └──▶ https://www.scnet.cn/acx/... & /sso/...            (SMS/Cookie login, quota, check-in)
```

## Engineering highlights

- **Zero dependencies, no build step.** Pure ESM (`"type": "module"`) using only Node/Bun built-ins and global `fetch` / `Response` / `TransformStream`.
- **Full model catalog + live gateway merge.** Reads full model metadata (`contextWindow`, `maxTokens`, `input`, `reasoning`, `thinkingMode`, `toolCalling`, `priceLabel`) from `~/.sclaw/agent/models.json`, merges live models from `GET /models`, and falls back to `BUILTIN_MODEL` (`SCNet-Max`) when neither is available.
- **Dynamic `FREE` badge & per-model quota windows.** Queries `/acx/charge/account/llmapi/resource/list/statistics` for accounts with platform cookies, aggregates active free-credit packages by model (`amount` / `limit` / `runsOutAt`), and marks models with `balance > 0` (or `priceLabel === 'free'`) with `free: true` and `tag: 'FREE'`.
- **Four sign-in methods.** Supports SMS login, Web Cookie login (opens the SCNet console page with F12 Network copy instructions), manual `sk-…` API key, and importing the local SCNet Desktop Client key (reusing its `accessToken` session when still valid).
- **Resilient upstream fetch layer.** `scnet-fetch.js` handles transient 5xx disguised as `invalid_request_error`, `400 + 10013` signature retries, mid-stream SSE drops, `max_completion_tokens → max_tokens`, `x-magpie-effort` (`off → none`) mapping, and `429 SCNET_FREE_CREDIT_EMPTY` failover.
- **Tested without a real account.** `node --test` suite mocks `globalThis.fetch` end-to-end with zero live network calls.

## Quick start

```sh
magpie plugin add rwjxrj/magpie-scnet-plus
magpie plugin login scnet
magpie provider test scnet SCNet-Max
magpie quota
```

| Sign-in method | Capabilities |
| --- | --- |
| **SCNet 手机短信登录** (SMS) | Model inference, live free-credit quota, `FREE` badges, manual/daily auto check-in, and 6-day key renewal via session cookies. |
| **SCNet 网页 Cookie 登录** (Web Cookie) | Opens `https://www.scnet.cn/ui/console/index.html#/llm/free-credit` and guides copying `Cookie` / `Token` from DevTools Network (`F12 → Network → Refresh`). Exchanges `sk-…` key and enables quota, `FREE` badges, and check-in. |
| **SCNet 模型服务 API Key** | Direct `sk-…` key for model inference (no platform cookies; `usage` explains quota requires a session login). |
| **导入本机 SCNet 客户端 Key** | Reads local SCNet Desktop Client key (`~/.sclaw/agent/scnet-credentials`) and `accessToken` (`scnet-client/config.json`); enables quota & check-in when the client session is still valid, otherwise falls back to API key mode. |

## How it works

1. **Model discovery (`config` & `provider.models`)**:
   - Loads all models from `~/.sclaw/agent/models.json` (`providers.scnet.models[]`) with `SCNet-Max` prioritized.
   - Calls `GET https://api.scnet.cn/api/llm/v1/models` with the account's `sk-` key and merges any additional gateway models not yet in the local catalog.
   - If the account has platform cookies, fetches active free-credit packages and marks models with `balance > 0` (or `priceLabel === 'free'`) as `free: true` + `tag: 'FREE'`.
2. **Request forwarding (`auth.loader`)**:
   - Accepts only `${DEFAULT_BASE_URL}/chat/completions`, strips caller `cookie` / `x-api-key` / `x-goog-api-key` / `content-length`, injects `Authorization: Bearer <key>`, rewrites `max_completion_tokens` → `max_tokens` and `x-magpie-effort` (`off` → `none`) → `reasoning_effort`.
   - Maps upstream quota exhaustion on `SCNet-Max` to HTTP `429` (`SCNET_FREE_CREDIT_EMPTY`) so magpie can fail over to another account.
3. **Quota & check-in (`auth.usage`, `auth.checkin`, `auth.refresh`)**:
   - Uses `www.scnet.cn/acx/...` with `jsessionid` + `Token` cookies and `scnet-client/4.2.3` headers.
   - Pure API-key accounts without cookies remain usable for chat and return `{ windows: [], error: '当前为纯 API Key 账号，无法查询平台额度' }` without triggering `signIn: 'expired'`.

## Security & credentials

- Account tokens, `sk-` keys, and session cookies are stored by magpie in its own `plugin-auth.json` (`0600`), never written into the plugin directory.
- Local client import reads `~/.sclaw/agent/scnet-credentials/*.json` and `%APPDATA%/scnet-client/config.json` in read-only mode.
- Platform `www.scnet.cn` session cookies and model-gateway `api.scnet.cn` keys are strictly separated and never leaked across domains.

## Development

```sh
npm test   # node --test (mocks globalThis.fetch, no real network requests)
```

## License

MIT. Adapted from [Phoeky/dsh-scnet-connect](https://github.com/Phoeky/dsh-scnet-connect). See [Magpie Plugin Docs](https://usemagpie.ai/docs/zh/plugins).
