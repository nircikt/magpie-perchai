import test from "node:test"
import assert from "node:assert/strict"
import { _internal } from "./index.mjs"

const { authHeaders, cleanSecret, upstreamBody, createTranslator, callModel, buildUsage, buildModels } = _internal

function sseResponse(events) {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("auth headers: cookie vs bearer", () => {
  assert.deepEqual(authHeaders({ key: "Cookie: a=1; b=2", metadata: { authMode: "cookie" } }), { cookie: "a=1; b=2" })
  assert.deepEqual(authHeaders({ key: "Bearer abc", metadata: { authMode: "bearer" } }, { locale: "zh-CN" }), {
    authorization: "Bearer abc",
    "x-perch-locale": "zh-CN",
  })
  assert.equal(cleanSecret("Authorization: Bearer  xyz  "), "xyz")
})

test("upstreamBody wraps request and preserves tool calling fields", () => {
  const payload = upstreamBody({
    model: "anthropic-claude-sonnet-5-5",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "now" } }],
    tool_choice: "auto",
    temperature: 0.3,
    max_tokens: 1024,
  }, {})
  assert.equal(payload.lane, "chat")
  assert.equal(payload.clientSurface, "cli")
  assert.equal(payload.manualModelOptionId, "anthropic-claude-sonnet-5-5")
  assert.deepEqual(payload.request.messages, [{ role: "user", content: "hi" }])
  assert.equal(payload.request.max_tokens, 1024)
  assert.equal(payload.request.tools[0].function.name, "now")
  assert.equal(payload.request.tool_choice, "auto")
})

test("upstreamBody auto model has no manualModelOptionId", () => {
  const payload = upstreamBody({ model: "auto", messages: [{ role: "user", content: "hi" }] }, {})
  assert.equal(payload.manualModelOptionId, undefined)
  assert.equal(payload.request.model, "auto")
})

test("streaming translator emits content, reasoning, tools and usage", () => {
  const chunks = []
  const tr = createTranslator({
    streaming: true,
    model: "auto",
    enqueue: (text) => chunks.push(text),
  })
  tr.push({ type: "reasoning_delta", text: "think" })
  tr.push({ type: "answer_delta", text: "hello" })
  tr.push({ type: "tool_call_delta", toolCalls: [{ id: "call_1", name: "now", rawArgumentsText: "{}" }] })
  tr.push({ type: "done", ok: true, usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }, toolCalls: [{ id: "call_1", name: "now", rawArgumentsText: "{}" }] })
  tr.finish()

  const data = chunks.join("").split("\n\n").filter(Boolean).map((c) => c.replace(/^data: /, "")).filter((c) => c && c !== "[DONE]").map((c) => JSON.parse(c))
  const content = data.flatMap((c) => c.choices[0].delta.content ? [c.choices[0].delta.content] : []).join("")
  const reasoning = data.flatMap((c) => c.choices[0].delta.reasoning_content ? [c.choices[0].delta.reasoning_content] : []).join("")
  assert.equal(content, "hello")
  assert.equal(reasoning, "think")
  assert.ok(data.some((c) => c.choices[0].delta.tool_calls?.[0]?.function?.name === "now"))
  assert.equal(data.at(-1).choices[0].finish_reason, "tool_calls")
  assert.ok(chunks.join("").includes("[DONE]"))
})

test("non-streaming call returns a chat.completion", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.match(url, /\/api\/perch-terminal\/model-call$/)
    const body = JSON.parse(init.body)
    assert.equal(body.lane, "chat")
    assert.equal(body.manualModelOptionId, undefined)
    assert.equal(body.request.messages[0].content, "ping")
    return sseResponse([
      { type: "reasoning_delta", text: "r" },
      { type: "answer_delta", text: "pong" },
      { type: "done", ok: true, usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
    ])
  }
  try {
    const res = await callModel({
      body: { model: "auto", messages: [{ role: "user", content: "ping" }], stream: false },
      auth: { key: "abc", metadata: { authMode: "bearer" } },
      options: {},
      streaming: false,
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.choices[0].message.content, "pong")
    assert.equal(json.choices[0].message.reasoning_content, "r")
    assert.equal(json.usage.total_tokens, 3)
    assert.equal(json.choices[0].finish_reason, "stop")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("401 upstream response is marked expired for magpie", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  })
  try {
    const res = await callModel({
      body: { model: "auto", messages: [{ role: "user", content: "ping" }], stream: true },
      auth: { key: "bad", metadata: { authMode: "bearer" } },
      options: { retries: 0 },
      streaming: true,
    })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("usage builder maps rolling windows and credits", () => {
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
  assert.equal(usage.windows.length, 3)
  assert.equal(usage.windows[0].used, 250)
  assert.equal(usage.windows[0].limit, 1000)
  assert.equal(usage.windows[0].span, 18000)
  assert.equal(usage.windows[2].name, "Manual · month")
})

test("free-tier models are marked free with starter option ids", () => {
  const models = buildModels()
  const freeKeys = Object.keys(models).filter((k) => models[k].free === true)
  // starter 白名单(bundle 515949 + 895505 实测证据)
  assert.deepEqual(freeKeys.sort(), [
    "auto", "deepseek-v4.1-flash", "ernie-5.5-flash", "glm-5.3-flash",
    "kimi-k2.5", "minimax-m2", "qwen3.8-flash",
  ])
  // free 模型必须用 starter 白名单里的 option id(crusoe 变体等)
  assert.equal(models["deepseek-v4.1-flash"].id, "openrouter-deepseek-deepseek-v4-1-flash-crusoe")
  assert.equal(models["glm-5.3-flash"].id, "openrouter-z-ai-glm-5-3-flash-crusoe")
  assert.equal(models["ernie-5.5-flash"].id, "qianfan-ernie-5-5-flash-preview")
  assert.equal(models["qwen3.8-flash"].id, "wandb-qwen3-6-35b-a3b")
  // 付费模型不得标 free
  assert.equal(models["gpt-5.5"].free, false)
  assert.equal(models["claude-opus-5.5"].free, false)
  assert.equal(models["promo-deepseek"].free, false)
})
