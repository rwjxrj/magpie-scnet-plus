# AGENTS.md

Magpie 插件（不是 OpenCode 插件）：把 SCNet 接成 Magpie 的模型供应商 `scnet`，并提供短信登录、额度查询与每日签到。发布到 npm，用户经 `magpie plugin add magpie-scnet-plus` 安装。插件文档：https://usemagpie.ai/docs/zh/plugins

## 约定

- **零依赖、无构建**：ESM（`"type": "module"`），只用 Node 内置模块和全局 `fetch`/`Response`/`TransformStream`。不要 `npm install` 任何包，也不要提交 lockfile——`npm test` 在干净仓库即可跑。
- 入口 `lib/magpie.js`，默认导出 `{ id, server() }`；`server()` 返回 Magpie 的 `config` / `provider` / `auth` 钩子（登录方式、loader、refresh、usage、checkin）。其余 `lib/scnet-*.js` 每个文件一个关注点，改动时按现有分层放置，不要把逻辑堆回 `magpie.js`。
- 注释用中文，只写代码看不出的原因。
- 测试：`npm test`（即 `node --test`，自动发现 `test/*.test.js`）；单跑一个用 `node --test --test-name-pattern="usage reports"`。测试用 `t.mock.method(globalThis, 'fetch', ...)` 打桩，**绝不发真实网络请求**。读客户端目录的用例还要 `t.mock.method(fs, 'readFileSync', ...)` 注入目录：CI 没有 `~/.sclaw/agent/models.json`，走 `BUILTIN_MODEL` 兜底会让「哪个模型免费」的断言与本机跑出相反结果（`v0.1.4` 就是这样挂的）。

## 必须保持的互操作行为

- 只接受 Chat Completions：`makeLoader` 对非 `${DEFAULT_BASE_URL}/chat/completions` 直接返回 400。鉴权一律改写为 `Bearer <key>`，并删除调用方带来的 `cookie`、`x-api-key`、`x-goog-api-key`、`content-length`。
- 请求体改写：`max_completion_tokens` → `max_tokens`；Magpie 的 `x-magpie-effort` → `reasoning_effort`，Magpie `off` 必须映射为 SCNet `none`（见 `THINKING_LEVEL_MAP`，名字在 `scnet-models.js`）。
- `SCNet-Max` 额度耗尽要让 Magpie 换账号：经 `isQuotaFailure` 判定后返回 429 + `code: SCNET_FREE_CREDIT_EMPTY`，不要改成别的状态码。
- 模型列表与免费判定：`~/.sclaw/agent/models.json`（`providers.scnet[]`）提供完整模型元数据与 `priceLabel === 'free'` 免费标记；网关 `GET /models` 用于校验并补充账号可用的全部模型（不仅限于免费模型）。没有客户端目录且网关不可用时走 `BUILTIN_MODEL` 兜底。网关有、目录没有的 id 只带 `{ id }`，`buildModel` 不替它补 `contextWindow`/`maxTokens`/`reasoning`（`0.1.6` 修的就是这条：凭空 1M 上下文 + reasoning 会让人以为付费模型不花钱）。
- 两套接口不要混：`www.scnet.cn`（cookie 会话 `jsessionid`+`Token`、`SOURCE_HEADERS` 伪装 `scnet-client/4.2.3`）用于登录/签到/额度；`api.scnet.cn/api/llm/v1` 用于模型调用。没有 cookies 的纯 API Key 账号必须可用：`usage` 返回空 `windows` 与说明性 `error`（不触发 `signIn: 'expired'`）、`checkin` 返回 `ineligible`，不要抛错。
- OAuth 账号的 key 有效期 6 天（`KEY_TTL_MS`），续期靠 `refresh(auth)` 用 cookies 重新换 key。短信登录返回 `refresh: ''` 是 Magpie 要求的占位，不要删。
- `scnet-fetch.js` 是刻意的网关抖动自愈层（5xx 却自称 `invalid_request_error`、400+`10013` 每请求签名 10 分钟内只改写一次、SSE 中途中断改写为可重试）。不要用裸 `fetch` 替换它。
- 平台怪癖（改动时别当 bug 修掉）：发短信验证码时 `1004` 也表示手机号已注册（`SMS_OK_CODES`）；平台时间串无时区，按 +08:00 解析；签到状态 `20` = 已领取、`0` = 未领取。

## 发布

- 发布靠 tag：改 `package.json` 版本号与 `magpie` 元数据（名称/摘要/图标），提交后推 `vX.Y.Z`，`.github/workflows/release.yml` 校验 tag 与版本一致、跑测试、经 npm Trusted Publishing（OIDC）发布；`files` 白名单只含 `lib`、`icon.png`、`README.md`、`README.zh-CN.md`。别在本地裸 `npm publish`。
- 项目移植自 `Phoeky/dsh-scnet-connect`，README 的说明保持有效；行为变化时同步更新 README 的能力表。
