# Changelog

## 0.2.1 — 2026-12-18

全量架构与协议优化（跳过需要真实账号抓包的两项：`stream_restart` 真实语义、工具调用闭环；已在 `KNOWN_ISSUES.md` 登记为待实测）。

### 协议与传输
- **`loader.fetch` 最外层兜底**：上游 RST / 读响应体异常是 Promise 拒绝，不再冒到宿主；AbortError→499，连接重置→502 `upstream_reset`（skill AU1/AU2）。
- **非流式 JSON 不再被 64 KiB 截断**：成功正文限额提升到 32 MiB，错误体仍限 64 KiB；长回答不再误报 502。
- **SSE 按正文形状分路**：上游把事件流标成 `text/plain` / `application/json` 时，按首行 `data:` / `event:` / `:` 再判一次，不再丢整条流（skill AG3）。
- **SSE `event:` 名参与类型归一**：`event: answer_delta` + `data: {"text":...}` 不再被当无类型事件，空答案闸不再误伤。
- **stream 缺省语义修正**：`stream` 缺省按 OpenAI 语义处理为非流式，不再把缺省请求误给 SSE。
- **reasoning 是真实产出**：非流式 JSON 只有 `reasoning_content` / `reasoning` / `reasoning_details` 时不再判空答案；流式 JSON 出口也补发 reasoning 帧（skill AG8/BA2）。
- **usage 不编造 0**：只有 `total_tokens` 时不补 0 的 prompt/completion；只有单项时不凭空补 total（skill O4/AF2）。
- **工具增量参数**：同时兼容累计前缀与 OpenAI 风格 `function.arguments` / `delta` 增量，不再因形状差异截断参数。

### 模型、目录与额度
- **动态目录优先**：静态表已知模型也采纳动态目录的 `optionId` / `context` / `output` / `tools` / `free`，上游 id 漂移不再导致 404（skill AT1）。
- **`dynamicEntry` 跟随 `baseUrl`**：镜像/自建地址下 `provider.models` 的 `api.url` 不再写死官方地址。
- **额度支持 PT 与直接百分比**：滚动窗口同时读 `*Usd` / `*Pt` 与 `usedPct` 字段，单位跟字段走，缺侧省略、绝不填 0。
- **目录读取有界、键去冲突**：目录响应限 4 MiB；显示名重复时回退唯一 optionId，避免覆盖。
- **默认并发降为 1**：按 skill §4 的实测基线，避免多并发触发上游重置；用户可用 `maxConcurrency` 显式调大。

### 架构与交付
- **缓存按实例隔离 + 键加鉴权模式**：账号/目录缓存不再跨注入 fetch/headers 串号；键含 authMode + SHA-256；单飞 job 只清理自己，force 刷新不再删掉新任务；`resetUsageCache()`/`catalog.reset()` 可清理（skill V5/V6）。
- **optionId 漂移贯通请求层**：动态目录学到的新 optionId 注册为运行时覆盖表，`resolveModel`/`upstreamBody` 直接发送新 id，不再只改展示层。
- **额度口径统一**：`percentOf` 与直接百分比都 clamp 0–100；窗口按完整度择优（PT 成对用量不被 USD 残留 cap 盖掉）；删除 1 USD=1000 PT 的猜测换算；秒级 reset 时间戳转毫秒。
- **目录条目防串名**：只有上游显式 `key` 才作展示键，显示名只进 `name`；异常小的 context（<1024）不覆盖静态值；`reasoning` 未声明默认 false；`supportsFree` 不再当免费档判据，已知模型 free 以人工白名单为准。
- **模型级错误文案清洗**：未分类 403 的上游 detail 会洗掉 `invalid token` / `expired` / `unauthorized` 等账号死亡词，避免宿主误杀账号。
- **Perch 软件内存导入加固**：修正 x64 `MEMORY_BASIC_INFORMATION.RegionSize` 结构；扫描加 256 MiB 总量预算与 4 MiB 结果上限，按命中窗口截取，不再整段内存拼接。
- **新增发布门与 CI**：`scripts/verify-release.mjs` 校验干净树 / tag / 版本 / GitHub Release / 装机版本与 provider 开关；`.github/workflows/plugin-check.yml` 跑 Node 22 测试、自检门、离线发布门和编码扫描（Windows 专属 DPAPI 用例按平台跳过）。

## 0.2.0 — 2026-12-13
## 0.2.0 — 2026-12-13

全量自检修复（审计基线 0.1.0 `9a3b6db`，报告见工作区 `perchai-audit/AUDIT.md`）。

### 修掉的实质缺陷
- **额度 `used` 单位错了**：把 USD 绝对额当百分比上报（0.25/1 报成 `250`，宿主按 `used>=98` 当已用尽 → 账号被排到最后）。改为真百分比 + `amount/limit/unit`，给不出百分比就省略 `used` 并标 `aside`，**绝不填 0**。
- **200 + JSON 不再伪装成功**：按响应 content-type 与正文形状分路；`{ok:false}` / `error` 信封归一成真实状态码；合法 JSON completion 也能正确翻译（非流式原样、流式转 SSE）。
- **SSE 解析补全**：CRLF / 裸 CR / 跨 chunk 拆分的 CRLF、多行 `data:`、注释帧、EOF 未终止尾块；1 MiB 未终止事件护栏。
- **空答案闸**：上游无正文/无思考/无工具 → 502 `empty_answer`，不再返回 `200 + content:null`。
- **流式补 usage 帧**：`[DONE]` 前发 `{choices:[],usage}`，宿主计费/对账不再丢数。
- **生成 POST 不再自动重发**：0.1.0 对 502/503/504 重试 3 次（实测一次请求打 3 次上游），改为只发一次；只读路径（账号/目录）各自有缓存与单飞。
- **握手前判错误**：流式请求先确认首帧/终帧，错误与空回答以真实状态码返回（不再 `provider test` 假 ✓）。
- **模型 id 归一**：展示 key / 上游 optionId / `perchai/` 前缀三种写法都能解析；静态（config）与动态（provider.models）两种形状分开生成，动态把上游 id 放 `api.id`（宿主会把顶层 `id` 覆盖成 map 键）。
- **401/403/404/429 分层**：401 只由精确鉴权码触发；403 套餐不足/未选套餐 → 模型级 404 + `kept`；额度耗尽 → 429 + 欠费词；限流 → 429 + `rate limit` 词 + 恒带 `retry-after`（头与 body 都给）。模型级错误文案刻意避开宿主会当「账号死亡」的词。
- **登录链路**：`callback` 改读第二参 `{signal}`（0.1.0 读第三参，永远拿不到取消信号）；CLI Bearer 导入不再被误标成 cookie；删除一个恒抛错的死登录入口；手动粘贴与其它方式统一走同一套校验（HTTP OK + `ok` + `session` 三条件）。
- **浏览器登录收尾**：0.1.0 先关 CDP 再试 `Browser.close`（守卫永远为假）→ 浏览器进程 + 47MB 临时 profile 泄漏。改为先关浏览器（页面 ws → 浏览器陪 ws → 等端口死 → `taskkill /T` 兜底）→ 再关 ws → 再带重试删 profile；实测收尾后 0 残留进程、0 残留目录。
- **取消穿透**：`signal` 中止即返回 499 并取消上游 reader；下游 `cancel()` 会 abort 上游 fetch 并结束解析器。
- **超时**：错误体读取限时限量（64KB）；流式有空闲看门狗（默认 90s，`idleMs` 可调）。
- **cookie 库口径统一**：SQL 只取 `perchai.app` 域树（原来 `LIKE '%perchai.app'` 会命中 `evilperchai.app`），JS 侧再按同一规则复核；顺带读 `expires_utc`。
- **`options.fetch` 注入点**：所有出口都走注入的 fetch（测试与自建出口可替换），不再偷偷用 `globalThis.fetch`。
- **403 `not_authorized` 的真实含义**（活体测出）：会话有效但账号 `planCode` 为空 / `entitlements` 空 / `tierSelectionRequired: true` 时，站点对**所有**模型调用回 403 未授权。原来被翻成"暂时不接受该模型"，会误导人换模型；现在翻成「账号还没选套餐（额度未开通）：先点一次 Starter（免费）」，`429 + kept + retry_after 600`，并让额度卡片显示 `（未选套餐）`。
- **只放在 `error` 字段的业务码**（`{"ok":false,"error":"plan_model_blocked"}`，无 `errorCode`）：原来退化成 `502 upstream_error`，现在按 snake_case 码识别，正确映射成模型级 404 / 额度 429。

### 新功能
- **动态模型目录**：接 `GET /api/perchai/models`（实测该路由存在），成功 TTL 10min / 失败 30s / inflight 单飞；失败回退静态表并标 `Symbol.for("magpie.fellBack")`。静态表按当前 bundle 修正了 3 条漂移的上游 optionId。
- **同包只读工具**：`perchai_account`（套餐/额度百分比/积分）、`perchai_models`（静态 ∪ 动态目录、免费档、上游 optionId）。
- **卡片动作**（宿主支持时）：`recheck` 重新读取账号状态、`models` 强制刷新目录。
- **可选自动续登** `options.autoRelogin: true`：Perch 没有公开 refresh 端点（`/auth/v1/token` 在本站 404），因此不伪造 refresh 协议，只在开启时从本机已登录的浏览器/客户端重新导入；默认关闭。
- `magpie.icon` / `magpie.providers` 元数据补齐；`scripts/check.mjs` 自检门（manifest / 契约形状 / 编码纪律 / 模型表一致性，640 项断言）。

### 测试
- 44 项单元/契约测试 + 2 项真实浏览器 e2e 全绿；新增 `protocol.test.mjs`（协议边界矩阵）、`selfcheck.test.mjs`（门禁自测）。
