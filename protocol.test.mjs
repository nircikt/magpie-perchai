// 协议边界回归（对应 perchai-audit/AUDIT.md A3–A7/A12–A17 的探针）
// 全部直接打真实源码路径，不重抄表达式。
import test from "node:test"
import assert from "node:assert/strict"

import { PerchAIAuthPlugin } from "./index.mjs"
import { createTranslator, looksLikeSseText, normalizeUsage, readSse } from "./src/protocol.mjs"

const enc = (s) => new TextEncoder().encode(s)
const streamOf = (chunks) => new ReadableStream({
  start(controller) {
    for (const c of chunks) controller.enqueue(typeof c === "string" ? enc(c) : c)
    controller.close()
  },
})

function sse(body, { contentType = "text/event-stream; charset=utf-8", status = 200 } = {}) {
  return new Response(body, { status, headers: { "content-type": contentType } })
}

const AUTH = { key: "k", metadata: { authMode: "bearer" } }
const body = (extra = {}) => ({ model: "auto", messages: [{ role: "user", content: "hi" }], ...extra })

async function run(payload, { streaming = true, fetchImpl, options = {}, signal } = {}) {
  const { _internal } = await import("./index.mjs")
  return _internal.callModel({
    body: { ...payload, ...(signal ? { signal } : {}) },
    auth: AUTH,
    options,
    streaming,
    fetchImpl,
  })
}

const textOf = async (res) => { let t = ""; for await (const c of res.body) t += new TextDecoder().decode(c); return t }

test("CRLF 分隔的 SSE 必须解析出正文", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      `data: ${JSON.stringify({ type: "answer_delta", text: "pong" })}\r\n\r\n` +
      `data: ${JSON.stringify({ type: "done", ok: true })}\r\n\r\n`,
    ),
  })
  assert.equal(res.status, 200)
  assert.match(await textOf(res), /"content":"pong"/)
})

test("多行 data 按规范拼接", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      'data: {"type":"answer_delta",\ndata: "text":"split"}\n\n' +
      'data: {"type":"done","ok":true}\n\n',
    ),
  })
  assert.equal(res.status, 200)
  assert.match(await textOf(res), /"content":"split"/)
})

test("EOF 前没有结尾空行的尾块也要收", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      `data: ${JSON.stringify({ type: "answer_delta", text: "tail" })}\n\n` +
      `data: ${JSON.stringify({ type: "done", ok: true })}`, // 无结尾 \n\n
    ),
  })
  assert.equal(res.status, 200)
  assert.match(await textOf(res), /"content":"tail"/)
})

test("注释/keep-alive 帧不打断解析", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      ": keep-alive\n\n" +
      `data: ${JSON.stringify({ type: "answer_delta", text: "ok" })}\n\n` +
      ": ping\n\n" +
      `data: ${JSON.stringify({ type: "done", ok: true })}\n\n`,
    ),
  })
  assert.match(await textOf(res), /"content":"ok"/)
})

test("跨 chunk 拆开的 CRLF 不被拆成两个换行", async () => {
  const res = await run(body(), {
    fetchImpl: async () => new Response(streamOf([
      `data: ${JSON.stringify({ type: "answer_delta", text: "x" })}\r`,
      "\n\r",
      `\ndata: ${JSON.stringify({ type: "done", ok: true })}\r\n\r\n`,
    ]), { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  assert.match(await textOf(res), /"content":"x"/)
})

test("200 + application/json 业务错误信封必须变成错误响应，不能当成功", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      JSON.stringify({ ok: false, error: "plan_model_blocked", errorCode: "plan_model_blocked" }),
      { contentType: "application/json" },
    ),
  })
  assert.equal(res.status, 404)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const json = await res.json()
  assert.match(json.error.message, /套餐/)
  assert.doesNotMatch(json.error.message, /expired|unauthorized|invalid_token|重新登录/i)
})

test("200 + JSON 合法 completion：非流式原样、流式转 SSE", async () => {
  const completion = {
    id: "x", object: "chat.completion", created: 1, model: "auto",
    choices: [{ index: 0, message: { role: "assistant", content: "json-ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
  const nonStream = await run(body({ stream: false }), {
    streaming: false,
    fetchImpl: async () => sse(JSON.stringify(completion), { contentType: "application/json" }),
  })
  assert.equal(nonStream.status, 200)
  assert.equal((await nonStream.json()).choices[0].message.content, "json-ok")

  const streamed = await run(body(), {
    fetchImpl: async () => sse(JSON.stringify(completion), { contentType: "application/json" }),
  })
  assert.equal(streamed.status, 200)
  const text = await textOf(streamed)
  assert.match(text, /"content":"json-ok"/)
  assert.match(text, /"usage"/)
  assert.match(text, /\[DONE\]/)
})

test("空流不得算成功（200 content:null 回归）", async () => {
  const res = await run(body({ stream: false }), {
    streaming: false,
    fetchImpl: async () => sse(""),
  })
  assert.equal(res.status, 502)
  const json = await res.json()
  assert.equal(json.error.type, "empty_answer")
})

test("生成 POST 只发一次（502 不得自动重发）", async () => {
  let calls = 0
  const res = await run(body(), {
    fetchImpl: async () => { calls += 1; return new Response("bad gateway", { status: 502 }) },
  })
  assert.equal(calls, 1)
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.ok(Number(res.headers.get("retry-after")) > 0)
})

test("网络错误 → 503 + kept，不打死账号", async () => {
  const res = await run(body(), { fetchImpl: async () => { throw new Error("ECONNREFUSED") } })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("429 恒带 retry-after 头与 body 字段", async () => {
  const res = await run(body(), {
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, errorCode: "usage_limit_reached" }), {
      status: 429, headers: { "content-type": "application/json", "retry-after": "45" },
    }),
  })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "45")
  const json = await res.json()
  assert.equal(json.retry_after, 45)
  assert.equal(json.error.retry_after, 45)
})

test("流中途出错：发错误帧且不再补 stop/[DONE] 冒充成功", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      `data: ${JSON.stringify({ type: "answer_delta", text: "partial" })}\n\n` +
      `data: ${JSON.stringify({ type: "error", message: "upstream died" })}\n\n`,
    ),
  })
  assert.equal(res.status, 200) // 已经开始输出，状态码改不了
  const text = await textOf(res)
  assert.match(text, /"content":"partial"/)
  assert.match(text, /"error"/)
  assert.doesNotMatch(text, /\[DONE\]/)
})

test("上游错误帧在首个正文前 → 真实状态码（不是 200 假成功）", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(`data: ${JSON.stringify({ type: "error", message: "nope", errorCode: "not_authenticated" })}\n\n`),
  })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("取消：signal 中止后返回 499，且不把取消说成账号失效", async () => {
  const ac = new AbortController()
  const res = await run(body(), {
    signal: ac.signal,
    fetchImpl: async (_url, init) => {
      // 模拟：请求发出后立刻被取消
      const err = new Error("aborted")
      err.name = "AbortError"
      init.signal?.addEventListener("abort", () => {})
      ac.abort()
      throw Object.assign(err, { name: "AbortError" })
    },
  })
  assert.equal(res.status, 499)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("空闲看门狗：上游首字节后挂住 → 504 而不是永挂", async () => {
  const hang = new ReadableStream({
    start(controller) { controller.enqueue(enc("data: {\"type\":\"answer_delta\",\"text\":\"a\"}\n\n")) /* 永不 close */ },
  })
  const res = await run(body(), {
    options: { idleMs: 120 },
    fetchImpl: async () => new Response(hang, { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  // 已经吐了正文，所以是 200 流；随后因空闲在流内报错
  assert.equal(res.status, 200)
  const text = await textOf(res)
  assert.match(text, /超时|error/)
})

test("loader.fetch：GET /models 返回目录；非 chat 路径给 404；空 body 给 400", async () => {
  const hooks = await PerchAIAuthPlugin({}, { fetch: async () => new Response("{}", { status: 500 }) })
  const loader = await hooks.auth.loader(async () => ({ key: "k", metadata: { authMode: "bearer" } }))
  const models = await loader.fetch("https://chat.perchai.app/v1/models", { method: "GET" })
  assert.equal(models.status, 200)
  const list = await models.json()
  assert.equal(list.object, "list")
  assert.ok(list.data.length >= 20)
  assert.ok(list.data.every((m) => typeof m.id === "string" && m.api?.id))

  const notChat = await loader.fetch("https://chat.perchai.app/v1/embeddings", { method: "POST", body: "{}" })
  assert.equal(notChat.status, 404)

  const noBody = await loader.fetch("https://chat.perchai.app/v1/chat/completions", { method: "POST" })
  assert.equal(noBody.status, 400)
})

test("loader.fetch：只认注入的 fetch（不再偷偷用 globalThis.fetch）", async () => {
  let injected = 0
  const hooks = await PerchAIAuthPlugin({}, {
    fetch: async () => { injected += 1; return sse(`data: ${JSON.stringify({ type: "answer_delta", text: "viaInjected" })}\n\ndata: {"type":"done","ok":true}\n\n`) },
  })
  const loader = await hooks.auth.loader(async () => ({ key: "k", metadata: { authMode: "bearer" } }))
  const res = await loader.fetch("https://chat.perchai.app/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify(body()),
  })
  assert.equal(injected, 1)
  assert.match(await textOf(res), /viaInjected/)
})

test("readSse：超大未终止事件块给 SSE_OVERFLOW，不让内存无限涨", async () => {
  const big = `data: ${"x".repeat(1 << 20)}` // 未终止
  const res = new Response(streamOf([big, big]), { status: 200, headers: { "content-type": "text/event-stream" } })
  await assert.rejects(async () => {
    for await (const _ of readSse(res, { idleMs: 0 })) { /* 不该产出 */ }
  }, /超大事件块/)
})

test("翻译器 finish 幂等：重复 finish 不产生第二组 usage/[DONE]", () => {
  const frames = []
  const tr = createTranslator({ streaming: true, model: "auto", enqueue: (t) => frames.push(t) })
  tr.push({ type: "answer_delta", text: "a" })
  tr.push({ type: "done", ok: true, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
  tr.finish()
  const first = frames.length
  tr.finish()
  assert.equal(frames.length, first)
})

test("SSE 的 event: 名是类型来源，不能丢事件", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      'event: answer_delta\ndata: {"text":"eventNamed"}\n\n' +
      'event: done\ndata: {}\n\n',
    ),
  })
  assert.equal(res.status, 200)
  assert.match(await textOf(res), /"content":"eventNamed"/)
})

test("content-type 标成 text/plain 的 SSE 也要按正文形状解析", async () => {
  const res = await run(body(), {
    fetchImpl: async () => sse(
      `data: ${JSON.stringify({ type: "answer_delta", text: "plain-stream" })}\n\n` +
      `data: ${JSON.stringify({ type: "done", ok: true })}\n\n`,
      { contentType: "text/plain; charset=utf-8" },
    ),
  })
  assert.equal(res.status, 200)
  assert.match(await textOf(res), /"content":"plain-stream"/)
})

test("只看正文首行也能识别 SSE 形状（looksLikeSseText）", () => {
  assert.equal(looksLikeSseText('event: answer_delta\ndata: {"text":"a"}'), true)
  assert.equal(looksLikeSseText(': keep-alive\n\ndata: x'), true)
  assert.equal(looksLikeSseText('{"choices":[{"message":{"content":"a"}}]}'), false)
  assert.equal(looksLikeSseText(""), false)
})

test("非流式 JSON 超长正文（>64KB）不能被截断成 502", async () => {
  const content = "x".repeat(100_000)
  const res = await run(body({ stream: false }), {
    streaming: false,
    fetchImpl: async () => sse(
      JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] }),
      { contentType: "application/json" },
    ),
  })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.content.length, 100_000)
})

test("非流式 JSON 只有 reasoning 也算产出，不是空回答", async () => {
  const res = await run(body({ stream: false }), {
    streaming: false,
    fetchImpl: async () => sse(
      JSON.stringify({ choices: [{ message: { role: "assistant", content: null, reasoning_content: "thinking" }, finish_reason: "stop" }] }),
      { contentType: "application/json" },
    ),
  })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.choices[0].message.reasoning_content, "thinking")
})

test("usage 只有单个分项时不编造 0，也不凭空补 total", () => {
  assert.deepEqual(normalizeUsage({ total_tokens: 100 }), { total_tokens: 100 })
  assert.deepEqual(normalizeUsage({ prompt_tokens: 3 }), { prompt_tokens: 3 })
  assert.deepEqual(normalizeUsage({ prompt_tokens: 3, completion_tokens: 4 }), {
    prompt_tokens: 3, completion_tokens: 4, total_tokens: 7,
  })
})

test("工具增量参数（function.arguments / delta）按增量追加，不截断", () => {
  const frames = []
  const tr = createTranslator({ streaming: true, model: "auto", enqueue: (t) => frames.push(t) })
  tr.push({ type: "tool_call_delta", toolCalls: [{ id: "c1", name: "shell", function: { arguments: "{\"cmd\":" } }] })
  tr.push({ type: "tool_call_delta", toolCalls: [{ id: "c1", function: { arguments: "\"ls\"}" } }] })
  const out = JSON.parse(JSON.stringify(tr.result()))
  assert.equal(out.choices[0].message.tool_calls[0].function.arguments, '{"cmd":"ls"}')
})

test("loader.fetch：读响应体中途 RST 必须兜成 502，不冒到宿主", async () => {
  const broken = new Response(new ReadableStream({
    start(controller) { controller.enqueue(enc("{")); controller.error(new Error("socket reset")) },
  }), { status: 200, headers: { "content-type": "application/json" } })
  const hooks = await PerchAIAuthPlugin({}, { fetch: async () => broken })
  const loader = await hooks.auth.loader(async () => ({ key: "k", metadata: { authMode: "bearer" } }))
  const res = await loader.fetch("https://chat.perchai.app/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify(body({ stream: false })),
  })
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("loader.fetch：stream 缺省时按非流式返回 JSON，不误给 SSE", async () => {
  const hooks = await PerchAIAuthPlugin({}, {
    fetch: async () => sse(
      JSON.stringify({ choices: [{ message: { role: "assistant", content: "no-stream" }, finish_reason: "stop" }] }),
      { contentType: "application/json" },
    ),
  })
  const loader = await hooks.auth.loader(async () => ({ key: "k", metadata: { authMode: "bearer" } }))
  const res = await loader.fetch("https://chat.perchai.app/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify(body()),
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8")
  assert.equal((await res.json()).choices[0].message.content, "no-stream")
})
