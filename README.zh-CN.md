[English](README.md) | [中文](README.zh-CN.md)

# magpie-scnet-plus

![SCNet](icon.png)

[![npm](https://img.shields.io/npm/v/magpie-scnet-plus.svg)](https://www.npmjs.com/package/magpie-scnet-plus)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

面向 [magpie](https://github.com/yetone/magpie) 的 **SCNet（国家超算互联网）** 供应商插件（`scnet`），为 Claude Code、Codex、Gemini CLI、OpenCode、pi 等 Agent 统一接入 SCNet 完整模型列表、分模型免费额度、`FREE` 动态标注、网页 Cookie 登录与每日签到。零运行时依赖，无需构建。

## 架构概览

```
 Claude Code / Codex / OpenCode / pi …
        │  Anthropic · Responses · Chat · Gemini
        ▼
 magpie 网关 (127.0.0.1:3425)
        │  OpenAI Chat Completions (流式 / 非流式)
        ▼
 magpie-scnet-plus ── 登录 · 目录合并 · 思考档位映射 · 重试自愈 · 额度统计
        ├──▶ https://api.scnet.cn/api/llm/v1/chat/completions   (模型对话推理)
        ├──▶ https://api.scnet.cn/api/llm/v1/models             (网关实时模型列表)
        └──▶ https://www.scnet.cn/acx/... & /sso/...            (短信/Cookie 登录、额度、签到)
```

## 核心特性

- **零依赖、无构建**：纯 ESM（`"type": "module"`），仅依赖 Node/Bun 内置模块与全局 `fetch` / `Response` / `TransformStream`。
- **完整模型目录与网关实时合并**：从 `~/.sclaw/agent/models.json` 读取完整模型元数据（`contextWindow`、`maxTokens`、`input`、`reasoning`、`thinkingMode`、`toolCalling`、`priceLabel`），并与网关 `GET /models` 返回的实时列表合并；两者均不可用时回退至 `BUILTIN_MODEL`（`SCNet-Max`）。
- **分模型额度窗口与动态 `FREE` 标注**：为持有平台会话 `cookies` 的账号查询 `/acx/charge/account/llmapi/resource/list/statistics`，按模型聚合所有生效免费额度包（`amount` / `limit` / `runsOutAt`），并自动将有剩余免费额度（`balance > 0` 或 `priceLabel === 'free'`）的模型标为 `free: true` 与 `tag: 'FREE'`。没有 `priceLabel: 'free'` 的模型属于付费模型，调用会扣 SCNet 账号余额。
- **四种登录方式**：支持手机短信登录、网页 Cookie 登录（自动打开 SCNet 控制台并引导 F12 Network 复制）、手动输入 `sk-…` API Key，以及导入本机 SCNet 客户端 Key（桌面端 `accessToken` 仍有效时自动复用会话）。
- **网关抖动自愈层**：自动处理伪装为 `invalid_request_error` 的 5xx、400+`10013` 签名重试、SSE 中途断流重连、`max_completion_tokens → max_tokens`、`x-magpie-effort`（`off → none`）映射，以及 `429 SCNET_FREE_CREDIT_EMPTY` 多账号故障切换。
- **离线可测**：`node --test` 测试套件通过 `t.mock.method(globalThis, 'fetch', ...)` 全量打桩，不发真实网络请求。

## 快速开始

```sh
magpie plugin add magpie-scnet-plus
magpie plugin login scnet
magpie provider test scnet SCNet-Max
magpie quota
```

| 登录方式 | 支持能力 |
| --- | --- |
| **SCNet 手机短信登录** | 模型调用、分模型免费额度查询、`FREE` 标注、手动/每日自动签到，以及 6 天期满自动通过会话 Cookie 续期 Key。 |
| **SCNet 网页 Cookie 登录** | 自动打开 `https://www.scnet.cn/ui/console/index.html#/llm/free-credit`，按页面提示 `F12 → Network → 刷新` 复制请求头中的 `Cookie`（或 `Token`）粘贴即可；自动换取 `sk-…` Key 并启用额度、`FREE` 标注与签到。 |
| **SCNet 模型服务 API Key** | 直接输入 `sk-…` Key 调用模型（无平台 `cookies`，`usage` 会提示纯 API Key 无法查询平台额度）。 |
| **导入本机 SCNet 客户端 Key** | 只读读取本机桌面端已落盘的 `sk-…` Key（`~/.sclaw/agent/scnet-credentials`）及 `accessToken`（`scnet-client/config.json`）；若桌面端会话仍有效则同步启用额度与签到，失效则自动降级为纯 Key 模式。**导入会把客户端的登录会话复制进 magpie**：会话以账号 `cookies` 保存，6 天 Key 过期后插件用它创建自己的活动 API Key，并替换导入的客户端 Key。 |

## 工作原理

1. **模型发现（`config` 与 `provider.models`）**
   - 读取 `~/.sclaw/agent/models.json`（`providers.scnet.models[]`）中的全部模型元数据，并将 `SCNet-Max` 排在首位。
   - 使用账号 `sk-` Key 请求 `GET https://api.scnet.cn/api/llm/v1/models`，补充本地目录尚未收录的网关模型。
   - 账号持有平台 `cookies` 时，同步拉取生效免费额度包，将 `balance > 0`（或 `priceLabel === 'free'`）的模型标记为 `free: true` 与 `tag: 'FREE'`。
2. **请求转发（`auth.loader`）**
   - 仅放行 `${DEFAULT_BASE_URL}/chat/completions`，剥离调用方带来的 `cookie` / `x-api-key` / `x-goog-api-key` / `content-length`，注入 `Authorization: Bearer <key>`，并将 `max_completion_tokens` 转为 `max_tokens`、`x-magpie-effort`（`off` → `none`）转为 `reasoning_effort`。
   - `SCNet-Max` 遭遇上游额度耗尽时映射为 HTTP `429`（`SCNET_FREE_CREDIT_EMPTY`），触发 magpie 多账号故障切换。
3. **额度与签到（`auth.usage`、`auth.checkin`、`auth.refresh`）**
   - 通过 `www.scnet.cn/acx/...` 携带 `jsessionid` + `Token` 与 `scnet-client/4.2.3` 请求头查询额度与执行每日签到。
   - 无 `cookies` 的纯 API Key 账号仍可正常对话，`usage` 返回 `{ windows: [], error: '当前为纯 API Key 账号，无法查询平台额度' }`，不会误触发 `signIn: 'expired'`。

## 安全与凭据

- 账号 `cookies`、`sk-` Key 等凭据统一由 magpie 保存在其 `plugin-auth.json`（权限 `0600`）中，插件目录不落盘任何密钥。
- 本机客户端导入读取 `~/.sclaw/agent/scnet-credentials/*.json` 与 `%APPDATA%/scnet-client/config.json` 时是只读的；但其中的登录会话会被复制进 magpie 并作为账号 `cookies` 保存，后续用于创建并替换活动 API Key。
- `www.scnet.cn` 会话 Cookie 与 `api.scnet.cn` 模型 Key 严格隔离，绝不跨域名发送。

## 开发与测试

```sh
npm test   # node --test（mock globalThis.fetch，不发真实网络请求）
```

## 致谢

`magpie-scnet-plus` 基于 [Phoeky/magpie-scnet-connect](https://github.com/Phoeky/magpie-scnet-connect) 开发，后者是 [Phoeky/dsh-scnet-connect](https://github.com/Phoeky/dsh-scnet-connect) 的 magpie 移植版。

- `LICENSE`、`icon.png`、`lib/scnet-benefits.js`、`lib/scnet-fetch.js`、`lib/scnet-web-login.js` 来自 `magpie-scnet-connect`。
- `lib/magpie.js` 与 `test/magpie.test.js` 由该项目演化而来，并在此基础上扩展。

本插件自己新增的部分是：完整模型目录与网关 `/models` 合并、分模型免费额度窗口、动态 `FREE` 标注、网页 Cookie 登录引导与桌面端会话复用。

## 许可证

MIT。更多插件规范见 [Magpie 插件文档](https://usemagpie.ai/docs/zh/plugins)。
