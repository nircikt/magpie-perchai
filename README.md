# magpie-perchai

Perch AI（`https://chat.perchai.app/`）的 magpie / OpenCode 供应商插件。它把 magpie 的 Chat Completions 请求反代到 Perch 的 `POST /api/perch-terminal/model-call`，再把 Perch 的 SSE 事件流转换成标准 Chat Completions 流，因此所有 agent 都能用 `perchai/<模型>`。

## 上游协议（实测）

| 用途 | 端点 | 说明 |
| --- | --- | --- |
| 模型调用 | `POST /api/perch-terminal/model-call` | body 必须是 `{ request: {...}, lane: "chat" }`；SSE 事件：`answer_delta`、`reasoning_delta`、`tool_call_delta`、`tool_use_end`、`done` |
| 账号与额度 | `GET /api/perchai/account` | 返回 `session`、`profile`、`usageMeter`、`creditBalancePt` |
| 登录态 | Cookie（网页）或 `Authorization: Bearer <token>`（CLI） | 两种都支持 |

未登录时 `GET /api/perchai/account` 返回 `401 {"ok":false,"error":"not_authenticated"}`；`POST /api/perch-terminal/model-call` 用扁平 body 返回 `400 {"error":"Missing messages."}`，用 `{request:{...}}` 才会进入鉴权，返回 `401 {"ok":false,"error":"Unauthorized","errorCode":"not_authenticated"}`。

## 安装

从 GitHub 安装（就地拉取，magpie 会自动更新到默认分支最新提交）：

```powershell
magpie plugin add nircikt/magpie-perchai
magpie plugin login perchai
magpie plugin
```

或本地文件夹就地加载（不安装任何东西）：

```powershell
magpie plugin add "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-perchai"
magpie plugin login perchai
magpie plugin
```

登录时选一种认证方式：

1. **网页登录态 Cookie**：浏览器登录 `chat.perchai.app`，从任意发往该站 `/api/...` 的请求里复制完整 `Cookie` 请求头，粘贴进插件。
2. **CLI Bearer Token**：Perch Terminal 的 `cliServerAccessToken`，直接粘贴 token（不要带 `Bearer ` 前缀，带了也能识别）。

登录成功后把 provider 打开：

```powershell
magpie provider on perchai
magpie provider test perchai
magpie quota
```

## 模型

插件固定暴露这些模型 id（`<key>` 即 `perchai/<key>`）：

| key | 上游 `manualModelOptionId` |
| --- | --- |
| `auto` | 不指定，交给 Perch Roost 自动路由 |
| `gpt-5.5` / `gpt-5.4` / `gpt-5.4-mini` | `codex-oauth-gpt-5-5` 等 |
| `claude-sonnet-5.5` / `claude-opus-5.5` / `claude-haiku-5.5` | `anthropic-claude-...` |
| `gemini-4-argon` / `gemini-4-carbon` / `gemini-4-hydrogen` / `gemini-4-neon` / `gemini-3.8-flash` | `gemini-gemini-...` |
| `deepseek-v4.1-flash` / `deepseek-v4.1-flash-1017` | `openrouter-deepseek-deepseek-v4-1-flash...` |
| `glm-5.3` / `glm-5.3-flash` / `kimi-k3` / `qwen3.8-flash` | `openrouter-...` |
| `grok-4.6` | `grok-oauth-grok-4-6` |
| `promo-deepseek` | `promo-deepseek-v4-1-flash-1017`（仅当账号有 promo 权益时可用） |

具体上游 option id 来自站点前端的模型注册表（`14zmpkjvjxa5d.js` 里的 module 805526）。低档套餐调用高档模型会得到 Perch 自己的 `403 plan_model_blocked / starter_model_blocked`，插件原样透传，不做 401 误判。

## 可选配置

`magpie plugin options perchai '<json>'`：

```json
{
  "baseUrl": "https://chat.perchai.app",
  "locale": "zh-CN",
  "lane": "chat",
  "clientSurface": "cli",
  "manualMonthlyPt": 75000,
  "retries": 3,
  "extraHeaders": { "x-custom": "value" },
  "extraBody": {}
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `baseUrl` | `https://chat.perchai.app` | 自建/镜像地址 |
| `locale` | 不发送 | 发送 `x-perch-locale` |
| `lane` | `chat` | Perch 调用 lane |
| `clientSurface` | `cli` | 请求标记 |
| `manualMonthlyPt` | 75000（Ultra 225000） | 用量卡片里 Manual 月额度上限 |
| `retries` | 3 | 502/503/504 重试次数 |
| `extraHeaders` / `extraBody` | 空 | 追加请求头 / model-call body |

## 行为细节

- 流式请求：`answer_delta` → `delta.content`，`reasoning_delta` → `delta.reasoning_content`，`tool_call_delta` / `tool_use_end` → `delta.tool_calls`，`done` → `finish_reason` + usage。
- 非流式请求：完整累积后返回一个 `chat.completion`。
- 上游 401 会带 `X-Magpie-Sign-In: expired`，让 magpie 标记账号需要重新登录；403 标 `kept`，避免把“套餐不含该模型”误判成登录失效。
- 502/503/504 最多重试 3 次，和网页端一致。
- `auth.usage` 从 `/api/perchai/account` 读取 Roost/Manual 的 5h、7d 滚动窗口和 Manual 月额度，以及积分余额。

## 验证

本机 Node 24：

```powershell
& "D:\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe" --test "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-perchai\unit.test.mjs" "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-perchai\integration.test.mjs"
```

实测输出：8/8 通过（单元测试 7 + 端到端 mock 网关 1）；`node --check index.mjs` 无语法错误。端到端测试覆盖了 `config`、`auth.methods[].authorize`、`auth.loader().fetch`（SSE 转 Chat Completions）和 `auth.usage`。
