// 端到端回归：隔离浏览器登录的完整链路（真实浏览器 + 本地 mock Perch）
//
// 覆盖的回归点（本次修复的 bug）：
//   登录前页面就会请求 /api/perchai/account（401）并种下 __Host- CSRF cookie。
//   旧逻辑会把这当「成功」，窗口秒退、只抓到 CSRF、校验 401 ——
//   用户看到「登录了还是读取不到登录状态」。
//   新逻辑必须：等到强会话 cookie + /api/perchai/* 200 + verify 通过才返回。
//
// mock 行为：
//   GET  /                    登录页，2.5 秒后自动「登录」（POST /api/perchai/login 种 sb-* cookie）
//   POST /api/perchai/login   Set-Cookie: sb-e2e-auth-token=tok-123
//   GET  /api/perchai/account 带 sb-e2e-auth-token → 200 {ok,session,profile}；否则 401
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { findBrowser, openPerchBrowserLogin } from "./src/browser.mjs"

function startMockPerch({ autoLoginMs = 2500 } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Perch mock login</title></head>
<body><h1>mock perch login</h1><script>
setTimeout(async () => {
  try {
    await fetch('/api/perchai/login', { method: 'POST' })
    await fetch('/api/perchai/account')
    document.title = 'logged-in'
  } catch (e) { document.title = 'err:' + e }
}, ${autoLoginMs})
</script></body></html>`)
      return
    }
    if (req.method === "POST" && url.pathname === "/api/perchai/login") {
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "sb-e2e-auth-token=tok-123; Path=/" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === "GET" && url.pathname === "/api/perchai/account") {
      const cookie = String(req.headers.cookie ?? "")
      if (cookie.includes("sb-e2e-auth-token=tok-123")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true, session: { planCode: "pro", planName: "Pro" }, profile: { email: "e2e@example.com" } }))
      } else {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: false, error: "not_authenticated" }))
      }
      return
    }
    res.writeHead(404)
    res.end()
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)))
}

const verifyAgainst = (base) => async (cookie) => {
  const res = await fetch(`${base}/api/perchai/account`, { headers: { cookie } })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok && data?.ok === true, status: res.status, error: data?.error, email: data?.profile?.email, plan: data?.session?.planCode }
}

test("browser login: waits for real sign-in, captures + verifies session cookie", { timeout: 90_000 }, async () => {
  const browser = findBrowser()
  if (!browser) {
    console.log("SKIP: no Chromium browser found on this host")
    return
  }
  const server = await startMockPerch({ autoLoginMs: 2500 })
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const started = Date.now()
    const out = await openPerchBrowserLogin({
      browser,
      loginUrl: `${base}/`,
      verify: verifyAgainst(base),
      timeoutMs: 60_000,
    })
    const elapsed = Date.now() - started
    // 修复前会在 ~1s 内「成功」返回（只有 CSRF）；修复后必须等到自动登录（≥2.5s）
    assert.ok(elapsed >= 2000, `returned too early (${elapsed}ms) — premature success regression`)
    assert.match(out.cookie, /sb-e2e-auth-token=tok-123/)
    assert.equal(out.email, "e2e@example.com")
    assert.equal(out.plan, "pro")
    console.log(`login ok in ${elapsed}ms, cookies=${out.cookies}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("browser login: never returns early when user does not sign in", { timeout: 60_000 }, async () => {
  const browser = findBrowser()
  if (!browser) {
    console.log("SKIP: no Chromium browser found on this host")
    return
  }
  // autoLoginMs 远大于 timeout：页面只种 CSRF，永远不登录
  const server = await startMockPerch({ autoLoginMs: 600_000 })
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const started = Date.now()
    await assert.rejects(
      openPerchBrowserLogin({ browser, loginUrl: `${base}/`, verify: verifyAgainst(base), timeoutMs: 6000 }),
      /还没完成登录|登录已取消|窗口被关闭/,
    )
    const elapsed = Date.now() - started
    // 修复前会秒退（把 CSRF 当会话）；修复后必须等满超时才报错
    assert.ok(elapsed >= 5000, `returned/failed too early (${elapsed}ms) — premature success regression`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})