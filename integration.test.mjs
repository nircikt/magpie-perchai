import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { PerchAIAuthPlugin } from "./index.mjs"

function startMockPerch() {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/perchai/account") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        ok: true,
        session: { planCode: "pro", planName: "Pro", userId: "u1" },
        profile: { email: "tester@example.com" },
        usageMeter: { roostRolling: { enabled: true, window5hUsd: 0.1, window5hCapUsd: 1 }, monthlyManualPt: 100 },
      }))
      return
    }
    if (req.method === "POST" && req.url === "/api/perch-terminal/model-call") {
      let raw = ""
      req.on("data", (c) => { raw += c })
      req.on("end", () => {
        assert.equal(req.headers.authorization, "Bearer tok")
        const body = JSON.parse(raw)
        assert.equal(body.lane, "chat")
        assert.equal(body.request.messages[0].content, "ping")
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(`data: ${JSON.stringify({ type: "answer_delta", text: "pong" })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: "done", ok: true, text: "pong", usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } })}\n\n`)
        res.end()
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)))
}

test("end-to-end plugin hooks against a local Perch-like gateway", async () => {
  const server = await startMockPerch()
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    const hooks = await PerchAIAuthPlugin({}, { baseUrl })

    const cfg = { provider: {} }
    await hooks.config(cfg)
    assert.equal(cfg.provider.perchai.name, "Perch AI")
    assert.equal(cfg.provider.perchai.api, `${baseUrl}/v1`)
    assert.ok(cfg.provider.perchai.models["auto"])

    const login = await hooks.auth.methods.at(-1).authorize({ mode: "bearer", secret: "Bearer tok" })
    assert.equal(login.type, "success")
    assert.equal(login.key, "tok")
    assert.equal(login.metadata.authMode, "bearer")

    const loader = await hooks.auth.loader(async () => login)
    const res = await loader.fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "ping" }], stream: true }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    const text = await res.text()
    assert.match(text, /"content":"pong"/)
    assert.match(text, /"finish_reason":"stop"/)
    assert.match(text, /\[DONE\]/)

    const usage = await hooks.auth.usage(async () => login)
    assert.equal(usage.plan, "Pro")
    // 0.1 USD / 1 USD 上限 = 10%（宿主把 used 当百分比；写绝对值会被当 100% 已用尽）
    assert.equal(usage.windows[0].used, 10)
    assert.equal(usage.windows[0].limit, 1)
    assert.equal(usage.windows[0].unit, "USD")
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
