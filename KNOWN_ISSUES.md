# 已知问题与修复记录（magpie-perchai）

> 每条都带实测证据与复发检测命令。审计基线：0.1.0 `9a3b6db`（2026-12-13 全量自检）。

## BUG #1 额度 `used` 单位错误（USD 绝对额当百分比上报）— 已修 0.2.0

### 现象
5h 窗口 `window5hUsd: 0.25 / window5hCapUsd: 1` 时插件上报 `used: 250`。

### 实测证据
宿主 0.1.5560 内嵌契约：`used (percent, 0–100 …)`、`used: w?.used == null ? null : Math.max(0, num(w?.used))`；`amount`/`limit` 只做透传、不参与百分比计算。`/v1/magpie/quotas` 实测返回 `{used:92.39, remaining:7.61}` 同口径。

### 根因
`pt()` 把美元 ×1000 后直接填进 `used`；宿主把 `used>=98` 视为已用尽 → 账号被排到最后。

### 修复
`percentOf(amount, cap)` 算真百分比；金额走 `amount/limit/unit`（`*Usd` → USD，`*Pt` → PT）；两侧不齐时省略 `used`、标 `aside` 并给 `display`；**永不填 0**。

### 复发检测
```powershell
node --test unit.test.mjs        # 「额度：used 是百分比；没报 used 就不填 0」
```

## BUG #2 200 + JSON 错误信封被翻译成 200 成功 — 已修 0.2.0

### 现象
请求 `stream:true`，上游回 `200 application/json {"ok":false,"error":"plan_model_blocked"}`，插件输出 `200` + `finish_reason:"stop"` + `[DONE]`，零正文。

### 根因
`callModel` 把所有 2xx 都交给 `parseSse`，没有按**响应** content-type 分路；`parseSse` 找不到 `data:` 就产出 0 个事件，`result()` 于是给出 `content:null`。

### 修复
按 content-type 分路：`text/event-stream` 走 SSE；其余按正文形状判断（错误信封 → 真实状态码；合法 completion → 非流式原样 / 流式转 SSE；都不是 → 502）。

### 复发检测
```powershell
node --test protocol.test.mjs    # 「200 + application/json 业务错误信封…」
```

## BUG #3 SSE 只认 LF，CRLF 流丢正文 — 已修 0.2.0

`parseSse` 用 `indexOf("\n\n")`，CRLF 分隔时一个事件都解析不出（实测 `pong` 丢失，只剩终止帧）。改为增量 CR/LF 状态机 + 多行 `data:` 拼接 + EOF 尾块冲刷 + 1 MiB 未终止事件护栏。

## BUG #4 空流返回 200 `content:null` — 已修 0.2.0

无产出检查。现在正文/思考/工具三样都没有 → 502 `empty_answer`；流式在**握手阶段**就判掉并返回真实状态码。

## BUG #5 流式响应从不带 usage — 已修 0.2.0

`done.usage` 只进非流式 `result()`。现在 `[DONE]` 前补 `{choices:[],usage}` 帧（宿主非流式 usage 会被类型化改写，流式才保留扩展字段）。

## BUG #6 生成 POST 自动重发（重复计费风险）— 已修 0.2.0

`fetchWithRetry` 对网络错误与 502/503/504 各重试 3 次；实测一次调用打 3 次上游。生成请求改为只发一次；只读调用（账号/目录）另有缓存与单飞。

## BUG #7 动态模型 id 失效 — 已修 0.2.0

宿主 0.1.5560 桥接原文：`out.models = Object.fromEntries(...map(([k,m]) => [k, hooked({...m, id: k})]))`，出站读 `apiId: m.api?.id ?? m.id`。0.1.0 静态/动态共用一个 builder，动态缺 `api.id` → 上游可能收到展示名。现在两种形态分开生成，并提供 `resolveModel()` 双向归一（key / optionId / `perchai/` 前缀）。

## BUG #8 浏览器登录收尾泄漏进程与临时目录 — 已修 0.2.0

### 现象
登录成功后隔离窗口不关、`%TEMP%\magpie-perchai-login-*` 删除报 EPERM（实测残留 8 个 chrome 进程 + 47MB profile）。

### 根因
内层 `finally` 先 `ws.close()`，外层 `cleanup()` 的守卫是 `ws.readyState === 1`，此时已是 2 → `Browser.close` 从不发送；`child.kill()` 只杀 Chrome 启动器。

### 取证
```powershell
node -e "…open ws…; ws.close(); console.log(ws.readyState)"   # → 2
```
独立探针复现：关闭后端口仍活、`rmSync` 报 EPERM。

### 修复
顺序改为：关浏览器（页面 ws `Browser.close` → 浏览器级 ws `Browser.close` → 轮询端口 → `taskkill /T /F` 兜底）→ 关 ws → 带重试删 profile。

### 复发检测
```powershell
node --test browser-login.e2e.test.mjs
# 跑完 Get-Process chrome / Get-ChildItem $env:TEMP -Filter magpie-perchai-login-* 应无新增
```

## BUG #9 CLI Token 导入被标成 cookie — 已修 0.2.0

`methods` 里 `authOf(found.secret)` 固定写 `authMode: "cookie"`，CLI Bearer 导入后所有请求都以 `Cookie:` 发出。现在 `authMode` 跟随实际校验方式。

## BUG #10 登录取消信号取错参数 — 已修 0.2.0

宿主调用 `callback(undefined, { signal })`；0.1.0 写成 `callback(_url, _input, signal)`，`signal` 恒为 `undefined`。全部改为第二参解构，并透传到浏览器登录与导入流程。

## BUG #11 403 `not_authorized` 被说成"模型权限"，实际是账号没选套餐 — 已修 0.2.0

### 现象
会话有效的账号（`/api/perchai/account` 200、`/api/perchai/models` 200）调 `model-call` 恒回：

```
403 {"ok":false,"error":"Not authorized","errorCode":"not_authorized"}
```

0.1.0/0.2.0 早期把它翻成「暂时不接受该模型的请求」，让人以为换模型就行。

### 实测证据（2026-12-13，真实账号）
```
GET  /api/perchai/account  → 200 {session:{planCode:null,planName:null,entitlements:[],
                                    tierSelectionRequired:true,ultraOffered:true},
                                  usageMeter:null, creditBalancePt:0}
POST /api/perch-terminal/model-call → 403 not_authorized
POST /api/perch-terminal/turn-ticket → 401 not_authenticated（该路由不收 cookie）
```
加 `Origin`/`Referer`、`x-perch-call-delta: 1`、只带单条 `sb-*-auth-token` cookie、Bearer 变体，403 完全不变 → 排除 CSRF、header 形状与 cookie 拼接（同一串 cookie 在 account/models 上都 200）。

### 根因
`403 not_authorized` 是**账号级**未开通（`planCode` 空、`entitlements` 空、`usageMeter` 空、`tierSelectionRequired: true`），不是单个模型的权限。站点要求新账号先在网页上点一次套餐（Starter 免费）。

### 修复
1. `classifyUpstreamError` 新增分支：403 + `not_authorized/unauthorized/forbidden` → `429` + `signIn: kept` + `retry_after: 600` + 文案直接点名"先点一次 Starter（免费）套餐"，并带"额度"措辞让宿主 fail-fast。
2. 只在该错误路径读一次账号快照（60s 缓存）以给出精确文案；5xx 不多打站点，"一次 502 只打一次上游"仍成立。
3. 额度卡片 `planName` 为空时显示 `Perch AI（未选套餐）`；`session.tierSelectionRequired` 与 `planCode==null` 两种路径都识别。
4. 附带修：`{"ok":false,"error":"plan_model_blocked"}`（码只在 `error` 字段、无 `errorCode`）原来退化成 `502 upstream_error`，现在按 snake_case 码识别 → `404 model_unavailable`。

### 复发检测
```powershell
node --test unit.test.mjs        # 「403 not_authorized…翻译成「没选套餐」」+「200 信封只把码放在 error 字段」
magpie provider test perchai     # 未开通账号应提示选套餐，且 magpie provider perchai 仍显示 signed in
```

## 风险（未修，属上游/契约限制）

- **没有公开 refresh 端点**：`/auth/v1/token?grant_type=refresh_token` 在本站 404，真刷新走 Supabase 项目域 + apikey。插件不伪造续期；`autoRelogin` 只能从本机已登录浏览器重新导入。
- **`limit.context` 可能被宿主目录覆盖**：宿主按模型 id 套 models.dev 表；与上游不一致时以网关 `/v1/models` 实测为准。
- **上下文长度 / 能力位是声明值**：`context`、`tools`、`reasoning` 来自 bundle 与协议形状，尚未逐模型实测；`image` 保守声明为 false。
- **`turn-ticket` 准入未接**：前端有 `POST /api/perch-terminal/turn-ticket`（401），是否对当前账号强制需要登录后实测。
- **增量上传（`x-perch-call-delta` / `messagesDelta`）未接**：目前每轮全量上传 messages/tools，长会话带宽偏大但不影响正确性。
