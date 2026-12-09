[English](README.md) | [中文](README.zh-CN.md)

# magpie-scnet-plus

![SCNet](icon.png)

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

面向 OpenCode / [magpie](https://github.com/yetone/magpie) 的 **SCNet（国家超算互联网）** 增强版供应商插件（`scnet`），为 Claude Code、Codex、Gemini CLI、OpenCode、pi 等 Agent 提供 SCNet 完整模型列表、分模型免费额度、`FREE` 动态标注、网页 Cookie 登录与每日签到。零运行时依赖、无需构建。

## 与 `magpie-scnet-connect` 的区别

两个插件均接入同一 `scnet` 渠道（`www.scnet.cn` + `api.scnet.cn/api/llm/v1`）并共用同一账号额度池。**magpie-scnet-plus** 在以下四点上有所不同：

- **完整模型列表 + 网关实时合并**：加载 `~/.sclaw/agent/models.json` 中的全部模型（不再只限于 `priceLabel === 'free'` / `SCNet-Max`），并合并补充网关 `GET /models` 返回的额外可用模型。
- **网页 Cookie 登录**：新增「SCNet 网页 Cookie 登录」，点击自动打开 SCNet 控制台并引导按 `F12 → Network → 刷新` 复制 `Cookie` / `Token`，换取 `sk-…` Key 并保留完整会话。
- **分模型额度窗口与动态 `FREE` 标注**：按模型聚合上报所有生效免费额度包（`amount` / `limit` / `runsOutAt`），并自动将有剩余免费额度（`balance > 0`）的模型标为 `free: true` + `tag: 'FREE'`。
- **桌面端会话复用**：导入本机 SCNet 客户端 Key 时，会尝试校验并复用客户端 `accessToken` 会话（过期则自动降级为纯 Key 模式）。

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

- **零依赖、无构建**：纯 ESM（`"type": "module"`），仅使用 Node/Bun 内置模块与全局 `fetch` / `Response` / `TransformStream`。
- **完整模型目录与网关实时合并**：从 `~/.sclaw/agent/models.json` 读取完整模型元数据（`contextWindow`、`maxTokens`、`input`、`reasoning`、`thinkingMode`、`toolCalling`、`priceLabel`），并与网关 `GET /models` 返回的实时列表合并补充；均不可用时回退至 `BUILTIN_MODEL`（`SCNet-Max`）。
- **动态 `FREE` 标注与按模型额度窗口**：对持有平台会话 `cookies` 的账号查询 `/acx/charge/account/llmapi/resource/list/statistics`，按模型聚合生效免费额度包（`amount` / `limit` / `runsOutAt`），并将剩余额度 `balance > 0`（或 `priceLabel === 'free'`）的模型自动标为 `free: true` 与 `tag: 'FREE'`。
- **四种登录方式**：支持手机短信登录、网页 Cookie 登录（自动打开 SCNet 控制台并提示 F12 Network 复制步骤）、手动输入 `sk-…` API Key，以及导入本机 SCNet 客户端 Key（桌面端 `accessToken` 仍有效时一并保存会话）。
- **网关抖动自愈层**：`scnet-fetch.js` 自动处理伪装为 `invalid_request_error` 的 5xx、400+`10013` 签名重试、SSE 中途断流重连、`max_completion_tokens → max_tokens`、`x-magpie-effort`（`off → none`）映射，以及 `429 SCNET_FREE_CREDIT_EMPTY` 故障切换。
- **无真实账号可测**：`node --test` 全量通过 `t.mock.method(globalThis, 'fetch', ...)` 打桩测试，不发真实网络请求。

## 快速开始

```sh
magpie plugin add rwjxrj/magpie-scnet-plus
magpie plugin login scnet
magpie provider test scnet SCNet-Max
magpie quota
```

| 登录方式 | 支持能力 |
| --- | --- |
| **SCNet 手机短信登录** | 模型调用、查看各模型免费额度、`FREE` 标注、手动/每日自动签到，以及 6 天期满自动用会话 Cookie 续期 Key。 |
| **SCNet 网页 Cookie 登录** | 自动打开 `https://www.scnet.cn/ui/console/index.html#/llm/free-credit`，按页面指引 `F12 → Network → 刷新` 复制请求头中的 `Cookie`（或 `Token`）粘贴即可；自动换取 `sk-…` Key 并启用额度、`FREE` 标注与签到。 |
| **SCNet 模型服务 API Key** | 直接输入 `sk-…` Key 调用模型（无平台 `cookies`，`usage` 会提示纯 API Key 无法查询平台额度）。 |
| **导入本机 SCNet 客户端 Key** | 只读导入本机桌面端已落盘的 `sk-…` Key（`~/.sclaw/agent/scnet-credentials`）及 `accessToken`（`scnet-client/config.json`）；若桌面端会话仍有效则同步启用额度与签到，失效则自动降级为纯 Key 模式。 |

## 工作原理

1. **模型发现（`config` 与 `provider.models`）**：
   - 读取 `~/.sclaw/agent/models.json`（`providers.scnet.models[]`）中的全部模型元数据，并将 `SCNet-Max` 排在首位。
   - 使用账号 `sk-` Key 请求 `GET https://api.scnet.cn/api/llm/v1/models`，补充本地目录尚未收录的网关模型。
   - 账号持有平台 `cookies` 时，同步拉取生效免费额度包，将 `balance > 0`（或 `priceLabel === 'free'`）的模型标记为 `free: true` 与 `tag: 'FREE'`。
2. **请求转发（`auth.loader`）**：
   - 仅放行 `${DEFAULT_BASE_URL}/chat/completions`，剥离调用方带来的 `cookie` / `x-api-key` / `x-goog-api-key` / `content-length`，注入 `Authorization: Bearer <key>`，并将 `max_completion_tokens` 转为 `max_tokens`、`x-magpie-effort`（`off` → `none`）转为 `reasoning_effort`。
   - `SCNet-Max` 遭遇上游额度耗尽时映射为 HTTP `429`（`SCNET_FREE_CREDIT_EMPTY`），触发 magpie 多账号故障切换。
3. **额度与签到（`auth.usage`、`auth.checkin`、`auth.refresh`）**：
   - 通过 `www.scnet.cn/acx/...` 携带 `jsessionid` + `Token` 与 `scnet-client/4.2.3` 请求头查询额度与执行每日签到。
   - 无 `cookies` 的纯 API Key 账号仍可正常对话，`usage` 返回 `{ windows: [], error: '当前为纯 API Key 账号，无法查询平台额度' }`，不会误触发 `signIn: 'expired'`。

## 安全与凭据

- 账号 `cookies`、`sk-` Key 等凭据统一由 magpie 保存在其 `plugin-auth.json`（权限 `0600`）中，插件目录不落盘任何密钥。
- 本机客户端导入仅以只读方式读取 `~/.sclaw/agent/scnet-credentials/*.json` 与 `%APPDATA%/scnet-client/config.json`。
- `www.scnet.cn` 会话 Cookie 与 `api.scnet.cn` 模型 Key 严格隔离，绝不跨域名发送。

## 开发与测试

```sh
npm test   # node --test（mock globalThis.fetch，不发真实网络请求）
```

## 许可证

MIT。移植自 [Phoeky/dsh-scnet-connect](https://github.com/Phoeky/dsh-scnet-connect)，更多插件规范见 [Magpie 插件文档](https://usemagpie.ai/docs/zh/plugins)。
