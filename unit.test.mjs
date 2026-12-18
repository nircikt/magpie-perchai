import test from "node:test"
import assert from "node:assert/strict"

import { _internal as P } from "./index.mjs"
import { cleanSecret, authHeaders } from "./src/http.mjs"
import { createTranslator } from "./src/protocol.mjs"
import { MODEL_SPECS, dynamicModels, dynamicEntry, resolveModel, resetModelOverrides, staticModels } from "./src/models.mjs"
import { classifyUpstreamError, retryAfterOf, scrubModelDetail, stripHtml } from "./src/errors.mjs"
import { createCatalog, parseCatalogPayload } from "./src/catalog.mjs"

const { upstreamBody, callModel, buildUsage, percentOf, resetUsageCache } = P

function sseResponse(events, { crlf = false } = {}) {
  const body = events.map((e) => `data: ${JSON.stringify(e)}${crlf ? "\r\n" : "\n"}`).join(crlf ? "\r\n\r\n" : "\n\n") + (crlf ? "\r\n\r\n" : "\n\n")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("auth headers: cookie vs bearer，并剥掉粘贴前缀", () => {
  assert.deepEqual(authHeaders({ key: "Cookie: a=1; b=2", metadata: { authMode: "cookie" } }), { cookie: "a=1; b=2" })
  assert.deepEqual(authHeaders({ key: "Bearer abc", metadata: { authMode: "bearer" } }, { locale: "zh-CN" }), {
    authorization: "Bearer abc",
    "x-perch-locale": "zh-CN",
  })
  assert.equal(cleanSecret("Authorization: Bearer  xyz  "), "xyz")
  assert.equal(cleanSecret('"sb-x=1; sb-y=2"'), "sb-x=1; sb-y=2")
  // 没有 metadata 时默认 bearer，不能把 cookie 串当 Bearer 发出去
  assert.deepEqual(authHeaders({ key: "sb-x=1" }), { authorization: "Bearer sb-x=1" })
})

test("upstreamBody: 包 request + 保留工具字段 + 展示 key 归一为上游 id", () => {
  const payload = upstreamBody({
    model: "claude-sonnet-5.5",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "now" } }],
    tool_choice: "auto",
    temperature: 0.3,
    max_tokens: 1024,
  }, {})
  assert.equal(payload.lane, "chat")
  assert.equal(payload.clientSurface, "cli")
  // 展示 key 必须换成上游 optionId，否则站点收到不存在的模型
  assert.equal(payload.manualModelOptionId, "anthropic-claude-sonnet-5-5")
  assert.equal(payload.request.model, "anthropic-claude-sonnet-5-5")
  assert.deepEqual(payload.request.messages, [{ role: "user", content: "hi" }])
  assert.equal(payload.request.max_tokens, 1024)
  assert.equal(payload.request.tools[0].function.name, "now")
  assert.equal(payload.request.tool_choice, "auto")
})

test("upstreamBody: auto 不带 manualModelOptionId；空消息本地 400 不烧上游", () => {
  const payload = upstreamBody({ model: "auto", messages: [{ role: "user", content: "hi" }] }, {})
  assert.equal(payload.manualModelOptionId, undefined)
  assert.throws(() => upstreamBody({ model: "auto", messages: [] }, {}), /messages 不能为空/)
  assert.throws(() => upstreamBody({ model: "auto", messages: [{ content: "x" }] }, {}), /缺 role/)
})

test("模型表：静态/动态两种形态 + key/id 双向归一", () => {
  const s = staticModels()
  const d = dynamicModels()
  assert.equal(Object.keys(s).length, MODEL_SPECS.length)
  for (const [key, optionId] of MODEL_SPECS.map((r) => [r[0], r[1]])) {
    assert.equal(s[key].id, optionId)
    assert.equal(d[key].api.id, optionId)
    assert.equal(resolveModel(key).optionId, optionId)
    assert.equal(resolveModel(optionId).optionId, optionId)
    assert.equal(resolveModel(`perchai/${key}`).optionId, optionId)
    assert.equal(typeof s[key].tool_call, "boolean")
    assert.equal(typeof d[key].toolcall, "boolean")
    assert.equal(d[key].capabilities.input.image, false)
  }
  assert.equal(resolveModel("perchai/deepseek-v4.1-flash").optionId, "openrouter-deepseek-deepseek-v4-1-flash-crusoe")
})

test("免费档标记只来自 starter 白名单", () => {
  const models = dynamicModels()
  const freeKeys = Object.keys(models).filter((k) => models[k].free === true).sort()
  assert.deepEqual(freeKeys, [
    "auto", "deepseek-v4.1-flash", "ernie-5.5-flash", "glm-5.3-flash",
    "kimi-k2.5", "minimax-m2", "qwen3.8-flash",
  ])
  assert.equal(models["gpt-5.5"].free, false)
  assert.equal(models["promo-deepseek"].free, false)
})

test("翻译器：正文/思考/工具 + usage 帧 + tool index 用槽位不用 choice", () => {
  const frames = []
  const tr = createTranslator({ streaming: true, model: "auto", enqueue: (t) => frames.push(t) })
  tr.push({ type: "reasoning_delta", text: "think" })
  tr.push({ type: "answer_delta", text: "hello" })
  tr.push({ type: "tool_call_delta", toolCalls: [{ id: "call_1", name: "now", rawArgumentsText: "{}" }] })
  tr.push({ type: "tool_call_delta", toolCalls: [{ id: "call_2", name: "later", rawArgumentsText: '{"a":1}' }] })
  tr.push({ type: "done", ok: true, usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } })
  tr.finish()

  const text = frames.join("")
  const events = text.split("\n\n").filter(Boolean).map((c) => c.replace(/^data: /, "")).filter((c) => c && c !== "[DONE]").map((c) => JSON.parse(c))
  const deltas = events.flatMap((e) => e.choices.map((c) => c.delta ?? {}))
  assert.equal(deltas.map((d) => d.content ?? "").join(""), "hello")
  assert.equal(deltas.map((d) => d.reasoning_content ?? "").join(""), "think")
  // 两个工具第二个必须 index:1，且 choices[].index 恒 0
  const toolFrames = events.filter((e) => e.choices[0]?.delta?.tool_calls)
  assert.deepEqual(toolFrames.map((e) => e.choices[0].delta.tool_calls[0].index), [0, 1])
  assert.ok(toolFrames.every((e) => e.choices[0].index === 0))
  // usage 帧存在（计费口径）
  const usageFrame = events.find((e) => e.usage)
  assert.equal(usageFrame.usage.total_tokens, 12)
  assert.deepEqual(usageFrame.choices, [])
  const finishFrame = events.find((e) => e.choices[0]?.finish_reason)
  assert.equal(finishFrame.choices[0].finish_reason, "tool_calls")
  assert.ok(text.includes("[DONE]"))
})

test("翻译器：空壳工具（null / {} / function:5）不算产出", () => {
  const frames = []
  const tr = createTranslator({ streaming: true, model: "auto", enqueue: (t) => frames.push(t) })
  tr.push({ type: "tool_call_delta", toolCalls: [null, {}, { function: 5 }] })
  assert.equal(tr.produced, false)
  assert.equal(tr.toolCount, 0)
})

test("非流式：SSE 折叠成 chat.completion 且带 usage", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    { type: "reasoning_delta", text: "r" },
    { type: "answer_delta", text: "pong" },
    { type: "done", ok: true, usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
  ])
  try {
    const res = await callModel({
      body: { model: "auto", messages: [{ role: "user", content: "ping" }], stream: false },
      auth: { key: "abc", metadata: { authMode: "bearer" } },
      options: {},
      streaming: false,
      fetchImpl: globalThis.fetch,
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.choices[0].message.content, "pong")
    assert.equal(json.choices[0].message.reasoning_content, "r")
    assert.equal(json.usage.total_tokens, 3)
  } finally {
    globalThis.fetch = original
  }
})

test("200 信封只把码放在 error 字段：snake_case 当码，不许退化成 502", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: "plan_model_blocked" }), {
    status: 200, headers: { "content-type": "application/json" },
  })
  try {
    const res = await callModel({
      body: { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }], stream: false },
      auth: { key: "k", metadata: { authMode: "bearer" } },
      options: {},
      streaming: false,
      fetchImpl: globalThis.fetch,
    })
    assert.equal(res.status, 404)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    assert.match((await res.json()).error.message, /套餐|模型/)
  } finally {
    globalThis.fetch = original
  }
})

test("错误归一：401 只由真鉴权码触发，403 套餐不足 → 模型级 404", () => {
  const auth = classifyUpstreamError({ status: 401, raw: JSON.stringify({ ok: false, error: "not_authenticated" }) })
  assert.equal(auth.status, 401)
  assert.equal(auth.signIn, "expired")

  const model = classifyUpstreamError({ status: 403, raw: JSON.stringify({ ok: false, error: "plan_model_blocked" }) })
  assert.equal(model.status, 404)
  assert.equal(model.signIn, "kept")
  assert.equal(model.modelLevel, true)
  // 模型级消息里不得出现会被宿主当账号死亡的词
  assert.doesNotMatch(model.message, /expired|unauthorized|access denied|invalid_token|重新登录/i)

  const credits = classifyUpstreamError({ status: 429, raw: JSON.stringify({ ok: false, errorCode: "usage_limit_reached" }) })
  assert.equal(credits.status, 429)
  assert.ok(credits.retryAfter > 0)
  assert.match(credits.message, /额度|余额/)
})

test("403 not_authorized（实测：planCode 为空）翻译成「没选套餐」，不是模型权限也不打死账号", () => {
  const raw = JSON.stringify({ ok: false, error: "Not authorized", errorCode: "not_authorized" })
  const withHint = classifyUpstreamError({ status: 403, raw, hint: { tierSelectionRequired: true, planCode: null } })
  assert.equal(withHint.status, 429)
  assert.equal(withHint.signIn, "kept")
  assert.equal(withHint.type, "tier_selection_required")
  assert.match(withHint.message, /Starter/)
  assert.match(withHint.message, /额度/)
  assert.ok(withHint.retryAfter >= 600)
  assert.doesNotMatch(withHint.message, /unauthorized|expired|invalid_token/i)

  const noHint = classifyUpstreamError({ status: 403, raw })
  assert.equal(noHint.status, 429)
  assert.equal(noHint.signIn, "kept")
  assert.match(noHint.message, /套餐/)
  // 不能当成单模型问题（换模型没用，整个账号都没开通）
  assert.notEqual(noHint.modelLevel, true)
})

test("retry-after：头 / body / 缺省都有值，且永不返回 0", () => {
  assert.equal(retryAfterOf({ header: "7" }), 7)
  assert.equal(retryAfterOf({ data: { retry_after: 12 } }), 12)
  assert.equal(retryAfterOf({ data: { limit: { resetAt: new Date(Date.now() + 60_000).toISOString() } } }), 60)
  assert.ok(retryAfterOf({}) > 0)
  assert.ok(retryAfterOf({ header: "0" }) > 0)
})

test("错误体剥 HTML 与凭据片段", () => {
  const dirty = '<html><body>Bad Gateway <script>evil()</script> Bearer abcdef123456 ?token=zzz</body></html>'
  const clean = stripHtml(dirty)
  assert.doesNotMatch(clean, /<html>|script/)
  assert.doesNotMatch(clean, /abcdef123456/)
  assert.doesNotMatch(clean, /token=zzz/)
})

test("额度：used 是百分比；没报 used 就不填 0", () => {
  assert.equal(percentOf(0.25, 1), 25)
  assert.equal(percentOf(1, 0), undefined)
  assert.equal(percentOf(undefined, 1), undefined)

  const usage = buildUsage({
    session: { planCode: "pro", planName: "Pro" },
    profile: { email: "a@example.com" },
    creditBalancePt: 1500,
    usageMeter: {
      roostRolling: {
        enabled: true,
        window5hUsd: 0.25, window5hCapUsd: 1, window5hNextFreedAt: "2026-12-05T18:00:00Z",
        window7dUsd: 2, window7dCapUsd: 10, window7dNextFreedAt: "2026-12-12T00:00:00Z",
      },
      monthlyManualPt: 12000,
    },
  }, {})
  assert.equal(usage.plan, "Pro")
  assert.equal(usage.user, "a@example.com")
  assert.equal(usage.balance, "1500 PT")
  assert.equal(usage.windows[0].name, "Roost · 5h")
  assert.equal(usage.windows[0].used, 25)
  assert.equal(usage.windows[0].limit, 1)
  assert.equal(usage.windows[0].unit, "USD")
  assert.equal(usage.windows[0].span, 18000)
  assert.equal(usage.windows[1].used, 20)
  // 手工额度没给上限：必须省略 used 并标 aside，不能填 0 / 编上限
  const manual = usage.windows[2]
  assert.equal(manual.name, "Manual · month")
  assert.equal(manual.used, undefined)
  assert.equal(manual.aside, true)
  assert.equal(manual.amount, 12000)
  assert.equal(manual.limit, undefined)

  // 厂商只报了上限没报用量 → 不得出现 used:0
  const onlyCap = buildUsage({ usageMeter: { roostRolling: { enabled: true, window5hCapUsd: 1 } } }, {})
  assert.equal(onlyCap.windows[0].used, undefined)
  assert.equal(onlyCap.windows[0].aside, true)
})

test("额度：上限来自 options 时按百分比计算", () => {
  const usage = buildUsage({ usageMeter: { monthlyManualPt: 37500 } }, { manualMonthlyPt: 75000 })
  assert.equal(usage.windows[0].used, 50)
  assert.equal(usage.windows[0].limit, 75000)
})

test("额度：PT 单位与直接百分比也要正确上报", () => {
  const pt = buildUsage({
    usageMeter: {
      roostRolling: { enabled: true, window5hPt: 900, window5hCapPt: 1000, window5hNextFreedAt: "2026-12-05T18:00:00Z" },
    },
  }, {})
  assert.equal(pt.windows[0].used, 90)
  assert.equal(pt.windows[0].unit, "PT")

  const direct = buildUsage({
    usageMeter: { roostRolling: { enabled: true, window7dUsedPct: 42.5 } },
  }, {})
  assert.equal(direct.windows[0].used, 42.5)
  assert.equal(direct.windows[0].unit, "USD")
})

test("模型：dynamicEntry 的 api.url 跟随配置的 baseUrl", () => {
  const entry = dynamicEntry({ key: "a", optionId: "o", name: "A", baseUrl: "https://mirror.example/" })
  assert.equal(entry.api.url, "https://mirror.example/v1")
  const defaultEntry = dynamicEntry({ key: "a", optionId: "o", name: "A" })
  assert.equal(defaultEntry.api.url, "https://chat.perchai.app/v1")
})

test("目录：静态 ⊆ 动态，动态 optionId 漂移必须覆盖静态", () => {
  const catalog = createCatalog({ fetchImpl: async () => new Response("{}", { status: 500 }), baseUrlOf: () => "https://chat.perchai.app", headersOf: () => {} })
  const staticMap = staticModels()
  const live = { "kimi-k2.5": { key: "kimi-k2.5", optionId: "bedrock-new-id", name: "Kimi K2.5", context: 128000, output: 8192, tools: true, free: true, reasoning: true } }
  const merged = catalog.merge(staticMap, live, { baseUrl: "https://chat.perchai.app" })
  assert.equal(merged["kimi-k2.5"].api.id, "bedrock-new-id")
  assert.equal(merged["kimi-k2.5"].limit.context, 128000)
  // 漂移必须贯通到请求层：展示 key 也要解析到新 optionId
  assert.equal(resolveModel("kimi-k2.5").optionId, "bedrock-new-id")
  const payload = upstreamBody({ model: "kimi-k2.5", messages: [{ role: "user", content: "hi" }] }, {})
  assert.equal(payload.manualModelOptionId, "bedrock-new-id")
  assert.equal(payload.request.model, "bedrock-new-id")
  resetModelOverrides()
  assert.equal(resolveModel("kimi-k2.5").optionId, "bedrock-mantle-moonshotai-kimi-k2-5")
})

test("目录：显示名冲突时不覆盖，回退唯一 optionId", () => {
  void createCatalog({ fetchImpl: async () => new Response("{}", { status: 500 }), baseUrlOf: () => "https://chat.perchai.app", headersOf: () => {} })
  const list = [
    { key: "dup", optionId: "opt-a", name: "dup" },
    { key: "dup", optionId: "opt-b", name: "dup" },
  ]
  // parseCatalogPayload 是内部纯函数，直接调用做冲突用例
  const out = parseCatalogPayload({ models: list })
  assert.equal(Object.keys(out.models).length, 2)
  assert.ok(out.models["opt-a"] || out.models["dup"])
  assert.ok(out.models["opt-b"])
})

test("模型级错误文案不得带账号死亡词", () => {
  const detail = "your invalid token expired and unauthorized"
  const out = scrubModelDetail(detail)
  assert.doesNotMatch(out, /invalid token|expired|unauthorized/i)
  const classified = classifyUpstreamError({ status: 403, raw: JSON.stringify({ errorCode: "weird", error: "token expired" }), modelId: "x" })
  assert.doesNotMatch(classified.message, /invalid|expired|unauthorized|token/i)
})

test("账号缓存：resetUsageCache 清空，且默认 maxConcurrency 为 1", async () => {
  const { PerchAIAuthPlugin } = await import("./index.mjs")
  resetUsageCache()
  const hooks = await PerchAIAuthPlugin({}, { fetch: async () => new Response("{}", { status: 500 }) })
  assert.equal(hooks.auth.maxConcurrency, 1)
  resetUsageCache()
})

test("额度：超额统一 clamp 到 100；秒级 reset 转毫秒", () => {
  assert.equal(percentOf(1.5, 1), 100)
  const usage = buildUsage({
    usageMeter: { roostRolling: { enabled: true, window5hUsd: 2, window5hCapUsd: 1, window5hNextFreedAt: 1765000000 } },
  }, {})
  assert.equal(usage.windows[0].used, 100)
  assert.equal(usage.windows[0].resetsAt, 1765000000 * 1000)
})

test("额度：USD 残留 cap 不盖掉完整 PT 用量", () => {
  const usage = buildUsage({
    usageMeter: { roostRolling: { enabled: true, window5hCapUsd: 1, window5hPt: 900, window5hCapPt: 1000 } },
  }, {})
  assert.equal(usage.windows[0].used, 90)
  assert.equal(usage.windows[0].unit, "PT")
})

test("目录：异常小的 context 不覆盖静态值；reasoning 未声明不默认开", () => {
  const catalog = createCatalog({ fetchImpl: async () => new Response("{}", { status: 500 }), baseUrlOf: () => "https://chat.perchai.app", headersOf: () => {} })
  const live = { "kimi-k2.5": { key: "kimi-k2.5", optionId: "bedrock-mantle-moonshotai-kimi-k2-5", context: 100, output: 50 } }
  const merged = catalog.merge(staticModels(), live)
  assert.equal(merged["kimi-k2.5"].limit.context, 200000)
  assert.equal(merged["kimi-k2.5"].capabilities.reasoning, false)
  resetModelOverrides()
})
