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

登录时按提示选一种方式（前三种都不用手粘凭据）：

1. **浏览器登录（打开独立窗口）** —— 默认推荐。插件起一个隔离的 Chromium 窗口（一次性 profile，不碰你日常浏览器的登录态），你在窗口里登录 `chat.perchai.app`，插件通过 CDP 读取会话 Cookie 并自动校验。登录成功后窗口自动关闭。
2. **从本机浏览器导入（Chrome / Edge 已登录过）** —— 日常浏览器已登录过 Perch 就直接读它的 Cookie 库，免再登。走 DPAPI + AES-256-GCM 解密 v10 cookie。**注意：Chrome 127+ 的 cookie 受 App-Bound Encryption 保护，解不出来时插件会给明确提示，改走第 1 种或第 4 种。**
3. **从 Perch 软件导入（客户端 / CLI 已登录）** —— 扫本机 Perch 客户端 / CLI 的进程内存和配置文件，读出现成的凭据并校验。软件没开或没登录过会提示改走其它方式。
4. **手动粘贴 Cookie / Token（兜底）** —— 远程 / 无浏览器环境用：粘贴完整 `Cookie` 请求头，或 Perch CLI 的 `cliServerAccessToken`（带不带 `Bearer ` 前缀都行）。

> 实现遵循参考仓库 `nircikt/1111` 的关键约定：`authorize()` 立刻返回 `opened: true + method: "auto"`，真正等用户的动作放在 `callback()` 里，避免与 magpie 宿主双向死锁。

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
& "D:\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe" --test "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-perchai\unit.test.mjs" "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-perchai\integration.test.mjs" "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-perchai\login.test.mjs" "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-perchai\browser-login.e2e.test.mjs"
```

实测输出：**18/18 通过**。`node --check` 对 `index.mjs` 与 `src/*.mjs` 全部通过。

- 端到端 mock 网关：`config`、`auth.methods[].authorize`、`auth.loader().fetch`（SSE 转 Chat Completions）、`auth.usage`
- 登录链路：Cookie 头组装、强会话判定（排除登录前的 CSRF/语言 cookie）、v10 加解密、DPAPI 往返、凭据解析、SQLite cookie 库读取
- **真实浏览器 e2e**（自动起隔离 Chrome + 本地 mock Perch）：正向 4.7s 等到自动登录并校验通过；负向（回归）用户不登录时等满超时才报错（修复前 0.46s 就提前“成功”抓到 CSRF）

### 登录修复记录（2026-12-05）

「登录了还是读取不到登录状态」的根因与修复：

1. **提前成功**：登录前页面就会请求 `/api/perchai/account`（401）并种下 `__Host-` CSRF cookie，旧逻辑把这当成功信号，窗口秒退、只抓到 CSRF、校验 401。现改为三重条件：强会话 cookie（`sb-*`/auth-token 类，排除 CSRF 与 `perch_lang`）+ `/api/perchai/*` 出现 HTTP 200 + 插件侧 `verify()` 实测通过；校验不过继续等，15 秒没等到 200 自动 reload 一次。
2. **Chrome 启动器误判**：Chrome 的启动器进程会立刻退出（exitCode=0），真正的浏览器进程带调试端口继续活着——旧逻辑把「直接子进程退出」当「用户关窗」。现只认 CDP 连接关闭，清理时用 `Browser.close` 真正关窗。
3. **本机浏览器导入**：Chrome 127+ 的 v20 App-Bound cookie 无法离线解密、运行中的浏览器 cookie 库被锁（EBUSY）都会给出明确提示，引导改走浏览器登录。
