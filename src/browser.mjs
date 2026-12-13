// 受控浏览器登录 Perch —— 起一个隔离 Chromium，用户在里面登录 chat.perchai.app，
// 插件从 CDP 持续读 cookie，直到「强会话 cookie 存在 + 已认证 API 200 出现过 + 插件侧 API 校验通过」。
//
// 成功判定铁律（实测教训）：
//   页面**登录前**就会请求 /api/perchai/account（401）并种下 __Host- CSRF cookie，
//   所以「看到过 account 请求」和「有 __Host- cookie」都不能当成功信号。
//   三条同时满足才算成功：/api/perchai/* 出过 200 + 有强会话 cookie + verify() 实测通过。
//
// 收尾铁律（0.1.0 缺陷 A9 实测）：
//   0.1.0 先 ws.close() 再尝试 Browser.close，而守卫是 `ws.readyState === 1`，
//   关闭后 readyState 已是 2 → Browser.close 从不发送；child.kill() 只杀启动器，
//   于是浏览器进程活着、临时 profile 删不掉（实测残留 8 个进程 + 47MB 目录）。
//   正确顺序：**先关浏览器**（页面 ws → 浏览器陪 ws → 等端口死 → taskkill /T 兜底），
//   再关 ws，最后带重试删 profile。
//
// 其余约定：钩子在 Page.navigate 之前装好、一次性 profile、不依赖第三方包、日志走 console。

import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"

const WIN_EXES = [
  "chrome.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "QQBrowser.exe",
  "Brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "msedge.exe",
]

export const LOGIN_URL = "https://chat.perchai.app/"
export const APP_HOST = "chat.perchai.app"
/** cookie 归属判定：host 本身或父域（.perchai.app 也算） */
export const PERCH_DOMAIN_RE = /(^|\.)perchai\.app$/i
/** 强会话 cookie：能证明「登录过」的名字特征 */
export const SESSION_COOKIE_RE = /(^sb-|auth-token|auth\.token|session-token|_session)/i
/** 明确**不是**会话的名字（登录前就存在） */
const NON_SESSION_RE = /(csrf|perch_lang|locale|theme|^__host-)/i

export const COMPLETE_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录完成</title>
<style>
  html,body{margin:0;height:100%;background:#FFF8F0;color:#161411;
    font:16px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .wrap{height:100%;display:flex;align-items:center;justify-content:center}
  .card{background:#fff;border:1px solid #e6e8eb;border-radius:14px;padding:36px 44px;
    box-shadow:0 12px 32px rgba(0,0,0,.06);text-align:center;max-width:420px}
  .tick{font-size:44px;line-height:1}
  h1{font-size:20px;margin:14px 0 8px;font-weight:600}
  p{margin:6px 0;color:#4b5563;font-size:14px}
  .muted{color:#9aa2ae;font-size:13px;margin-top:18px}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="tick">✓</div>
      <h1>登录完成</h1>
      <p>已读取并验证 Perch AI 登录态。</p>
      <p class="muted">这个窗口会自动关闭，请回到 magpie 查看结果。</p>
    </div>
  </div>
</body>
</html>`

/** Windows 注册表 App Paths 查浏览器 */
export function registryAppPath(exe) {
  if (process.platform !== "win32") return ""
  for (const root of ["HKCU", "HKLM"]) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync("reg", ["query", `${root}\\${tail}`, "/ve"], {
          encoding: "utf8",
          timeout: 5000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        })
        const line = out.split("\n").find((l) => /REG_SZ/i.test(l))
        const path = line?.split("REG_SZ")[1]?.trim()
        if (path && existsSync(path)) return path
      } catch { /* 没有这个键 */ }
    }
  }
  return ""
}

/** 候选浏览器（Windows 优先 Chrome 与国产 Chromium，Edge 最后） */
export function browserCandidates({ platform = process.platform, env = process.env, lookup = registryAppPath } = {}) {
  const h = env.HOME || env.USERPROFILE || ""
  const local = env.LOCALAPPDATA || ""
  const pf = env.PROGRAMFILES || ""
  const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || ""
  const add = (list, name, path) => { if (path) list.push({ name, path }) }
  if (platform === "win32") {
    const list = []
    for (const exe of WIN_EXES) {
      const fromRegistry = lookup(exe)
      if (fromRegistry) add(list, exe.replace(/\.exe$/i, ""), fromRegistry)
    }
    add(list, "Chrome", join(pf, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chrome", join(pf86, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chrome", join(local, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chromium", join(local, "Chromium", "Application", "chrome.exe"))
    add(list, "360极速浏览器X", join(local, "360ChromeX", "Chrome", "Application", "360ChromeX.exe"))
    add(list, "360浏览器", join(local, "360Chrome", "Chrome", "Application", "360chrome.exe"))
    add(list, "QQ浏览器", join(local, "Tencent", "QQBrowser", "Application", "QQBrowser.exe"))
    add(list, "Brave", join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
    add(list, "Brave", join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
    add(list, "Vivaldi", join(local, "Vivaldi", "Application", "vivaldi.exe"))
    add(list, "Opera", join(local, "Programs", "Opera", "opera.exe"))
    add(list, "Edge", join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"))
    add(list, "Edge", join(pf, "Microsoft", "Edge", "Application", "msedge.exe"))
    return dedupe(list)
  }
  if (platform === "darwin") {
    return [
      ["Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
      ["Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
      ["Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
      ["Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
    ].map(([name, path]) => ({ name, path }))
  }
  return [
    ["Chrome", join(h, ".config/google-chrome/chrome")],
    ["Chromium", join(h, ".config/chromium/chrome")],
    ["Edge", join(h, ".config/microsoft-edge/msedge")],
  ].map(([name, path]) => ({ name, path }))
}

function dedupe(list) {
  const seen = new Set()
  return list.filter((x) => {
    const key = String(x.path).toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

let browserCache = null
let browserCached = false

export function findBrowser({ platform = process.platform, env = process.env, exists = existsSync, lookup = registryAppPath } = {}) {
  if (browserCached) return browserCache
  browserCache = browserCandidates({ platform, env, lookup }).find((b) => exists(b.path)) ?? null
  browserCached = true
  return browserCache
}

export function resetBrowserCache() {
  browserCache = null
  browserCached = false
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

/** CDP cookie 数组 → Cookie 请求头值（路径长的在前） */
export function cookieHeaderFrom(cdpCookies) {
  const list = [...(cdpCookies ?? [])].filter((c) => c && typeof c.name === "string" && c.name && typeof c.value === "string")
  list.sort((a, b) => String(b.path ?? "/").length - String(a.path ?? "/").length)
  return list.map((c) => `${c.name}=${c.value}`).join("; ")
}

export function isPerchCookie(c, hostname = APP_HOST) {
  const d = String(c?.domain ?? "").replace(/^\./, "").toLowerCase()
  const h = String(hostname).toLowerCase()
  if (!d || !h) return false
  return d === h || h.endsWith(`.${d}`)
}

export function hasStrongSessionCookie(cdpCookies, hostname = APP_HOST) {
  return (cdpCookies ?? []).some(
    (c) => isPerchCookie(c, hostname) && SESSION_COOKIE_RE.test(String(c.name ?? "")) && !NON_SESSION_RE.test(String(c.name ?? "")),
  )
}

/** 会话 cookie 里最早的到期时间（ms）—— 用于可选的提前续登 */
export function sessionExpiryOf(cdpCookies, hostname = APP_HOST) {
  let min = Infinity
  for (const c of cdpCookies ?? []) {
    if (!isPerchCookie(c, hostname)) continue
    if (!SESSION_COOKIE_RE.test(String(c.name ?? "")) || NON_SESSION_RE.test(String(c.name ?? ""))) continue
    const exp = Number(c?.expires)
    if (!Number.isFinite(exp) || exp <= 0) continue // 会话 cookie（无 expires）不参与
    const ms = exp < 1e11 ? exp * 1000 : exp
    if (ms > Date.now() && ms < min) min = ms
  }
  return Number.isFinite(min) ? min : undefined
}

async function getJson(url, timeoutMs = 3000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  } finally {
    clearTimeout(timer)
  }
}

function abortError(message = "登录已取消") {
  const e = new Error(message)
  e.name = "AbortError"
  return e
}

/** 端口还活着？（DevToolsActivePort 里记的端口能连上即认为浏览器还在） */
async function portAlive(profile) {
  try {
    const f = join(profile, "DevToolsActivePort")
    if (!existsSync(f)) return false
    const port = readFileSync(f, "utf8").split("\n")[0]?.trim()
    if (!port) return false
    await getJson(`http://127.0.0.1:${port}/json/version`, 800)
    return true
  } catch {
    return false
  }
}

/** 强杀整个进程树（Chrome 的启动器会立刻退出，真正浏览器是它的子进程） */
function killTree(pid) {
  if (!Number.isFinite(pid)) return
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 10_000, windowsHide: true, stdio: "ignore" })
    } else {
      try { process.kill(pid, "SIGKILL") } catch {}
    }
  } catch { /* 已经死了 */ }
}

/** 删临时 profile：Chrome 退出后句柄可能还没释放，重试几次 */
function removeProfile(profile, attempts = 8) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      rmSync(profile, { recursive: true, force: true })
      if (!existsSync(profile)) return true
    } catch { /* 下一轮 */ }
  }
  return !existsSync(profile)
}

/**
 * 打开受控浏览器，等用户完成登录，返回**经过 API 校验**的完整 Cookie 串。
 *
 * @param {object} o
 * @param {{name:string,path:string}} o.browser
 * @param {(cookie:string)=>Promise<{ok:boolean,status:number,error?:string,email?:string,plan?:string}>} o.verify
 * @param {number} [o.timeoutMs] 默认 10 分钟
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{cookie:string, browser:string, cookies:number, email?:string, plan?:string, expiresAt?:number}>}
 */
export async function openPerchBrowserLogin({ browser, verify, loginUrl = LOGIN_URL, timeoutMs = 10 * 60_000, signal } = {}) {
  if (!browser?.path) throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）")
  if (typeof verify !== "function") throw new Error("internal: verify() is required")
  if (signal?.aborted) throw abortError()

  const origin = new URL(loginUrl).origin
  const hostname = new URL(loginUrl).hostname
  const apiPrefix = `${origin}/api/perchai/`
  console.log(`[perchai] browser login: using ${browser.name}, loginUrl=${loginUrl}`)

  const profile = mkdtempSync(join(tmpdir(), "magpie-perchai-login-"))
  const port = await freePort()
  const child = spawn(
    browser.path,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--exclude-switches=enable-automation",
      "--lang=zh-CN",
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: false },
  )

  // Chrome 的启动器进程会立刻退出（exitCode=0），真正的浏览器带着调试端口继续活着。
  // 所以关窗判定只认 CDP 连接关闭，绝不能拿「直接子进程退出」当用户关窗。
  let pageWs = null
  let browserWsUrl = ""
  let nextId = 0
  let wsClosed = false
  let lastCookies = []
  let closedByUs = false
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const deadline = Date.now() + timeoutMs

  const cleanup = async () => {
    if (closedByUs) return
    closedByUs = true
    // ① 先真正关掉浏览器：页面 ws → 浏览器陪 ws → 等端口死 → taskkill /T 兜底
    try {
      if (pageWs && pageWs.readyState === 1) {
        try { pageWs.send(JSON.stringify({ id: ++nextId, method: "Browser.close" })) } catch {}
      }
    } catch {}
    if (await portAlive(profile)) {
      try {
        const ws = new WebSocket(browserWsUrl)
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("ws timeout")), 2000)
          ws.addEventListener("open", () => { clearTimeout(t); resolve() }, { once: true })
          ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("ws error")) }, { once: true })
        })
        ws.send(JSON.stringify({ id: 1, method: "Browser.close" }))
        await sleep(300)
      } catch { /* 端口可能已经死了 */ }
    }
    for (let i = 0; i < 12 && await portAlive(profile); i += 1) await sleep(200)
    if (await portAlive(profile)) killTree(child.pid)
    for (let i = 0; i < 10 && await portAlive(profile); i += 1) await sleep(200)
    // ② 再关 CDP socket（顺序反了会让 Browser.close 永远发不出去）
    try { pageWs?.close() } catch {}
    // ③ 最后删 profile（Chrome 句柄释放有延迟，带重试）
    if (!removeProfile(profile)) {
      try { killTree(child.pid) } catch {}
      if (!removeProfile(profile, 10)) console.log("[perchai] warning: 临时 profile 未能删除（Chrome 仍占用）")
    }
    try { child.kill() } catch {}
  }

  try {
    // 等调试端口就绪
    let pageWsUrl = ""
    while (Date.now() < deadline) {
      if (signal?.aborted) throw abortError()
      try {
        const version = await getJson(`http://127.0.0.1:${port}/json/version`, 1000)
        browserWsUrl = version?.webSocketDebuggerUrl ?? ""
        const pages = await getJson(`http://127.0.0.1:${port}/json/list`, 1000)
        pageWsUrl = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
        if (pageWsUrl) break
      } catch { /* 还没起来 */ }
      await sleep(300)
    }
    if (!pageWsUrl) throw new Error("受控浏览器没有打开调试端口（可能被安全软件拦截），请换一个 Chromium 内核浏览器再试。")

    pageWs = new WebSocket(pageWsUrl)
    await new Promise((resolve, reject) => {
      pageWs.addEventListener("open", resolve, { once: true })
      pageWs.addEventListener("error", () => reject(new Error("CDP WebSocket 连不上")), { once: true })
    })

    const pending = new Map()
    const send = (method, params = {}, cmdTimeout = 10_000) =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, cmdTimeout)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          pageWs.send(JSON.stringify({ id, method, params }))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err)
        }
      })

    /** 已认证 API 响应（HTTP 200 的 /api/perchai/*）—— 登录前只有 401，不会误触发 */
    let sawApi200 = false
    const onMessage = (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.id !== undefined) {
        const waiting = pending.get(msg.id)
        if (!waiting) return
        pending.delete(msg.id)
        clearTimeout(waiting.timer)
        if (msg.error) waiting.reject(new Error(msg.error.message || "CDP error"))
        else waiting.resolve(msg.result)
        return
      }
      if (msg.method === "Network.responseReceived") {
        const res = msg.params?.response ?? {}
        const u = String(res.url ?? "")
        const status = Number(res.status ?? 0)
        if (u.startsWith(apiPrefix) && status === 200) sawApi200 = true
      }
    }
    const failPending = () => {
      wsClosed = true
      for (const [, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error("CDP 连接已关闭"))
      }
      pending.clear()
    }

    pageWs.addEventListener("message", onMessage)
    pageWs.addEventListener("close", failPending)

    const grabCookies = async () => {
      try {
        const r = await send("Storage.getCookies", { urls: [loginUrl] }, 8000)
        return (r?.cookies ?? []).filter((c) => isPerchCookie(c, hostname))
      } catch {
        return []
      }
    }

    await send("Network.enable").catch(() => {})
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
    }).catch(() => {})
    await send("Page.navigate", { url: loginUrl }).catch(() => {})

    console.log("[perchai] login window opened, waiting for sign-in + verified API 200 ...")

    let strongSince = 0
    let reloaded = false
    let lastVerifyErr = ""
    let verifyTries = 0
    const SETTLE_MS = 1200

    while (Date.now() < deadline) {
      if (signal?.aborted) throw abortError()

      // CDP 连接关闭 = 浏览器真的没了（用户关窗 / 崩溃）。最后一搏：用上次抓到的 cookie 直接校验
      if (wsClosed) {
        if (lastCookies.length) {
          const cookie = cookieHeaderFrom(lastCookies)
          const v = await verify(cookie).catch((err) => ({ ok: false, status: 0, error: String(err?.message ?? err) }))
          if (v.ok) {
            console.log("[perchai] browser closed; last captured cookies verified ok")
            return {
              cookie, browser: browser.name, cookies: lastCookies.length,
              email: v.email, plan: v.plan, expiresAt: sessionExpiryOf(lastCookies, hostname),
            }
          }
        }
        throw new Error("浏览器窗口被关闭了，还没有拿到通过校验的 Perch AI 登录态。请重新点一次登录并完成登录。")
      }

      const cookies = await grabCookies()
      lastCookies = cookies
      const strong = hasStrongSessionCookie(cookies, hostname)
      if (strong && !strongSince) {
        strongSince = Date.now()
        const names = cookies.filter((c) => SESSION_COOKIE_RE.test(c.name) && !NON_SESSION_RE.test(c.name)).map((c) => c.name).slice(0, 6).join(",")
        console.log(`[perchai] strong session cookie seen (${names}); waiting for a 200 from /api/perchai/*`)
      }

      if (strong && (sawApi200 || (Date.now() - strongSince > 15_000 && !reloaded))) {
        if (!sawApi200) {
          console.log("[perchai] no 200 yet; reloading once to trigger /api/perchai/account")
          reloaded = true
          await send("Page.navigate", { url: loginUrl }).catch(() => {})
          await sleep(SETTLE_MS)
          continue
        }
        await sleep(Math.min(SETTLE_MS, 1500))
        const fresh = await grabCookies()
        const cookie = cookieHeaderFrom(fresh.length ? fresh : cookies)
        const v = await verify(cookie).catch((err) => ({ ok: false, status: 0, error: String(err?.message ?? err) }))
        if (v.ok) {
          console.log(`[perchai] login verified (ok, ${fresh.length} cookies, plan=${v.plan ?? "?"})`)
          return {
            cookie, browser: browser.name, cookies: fresh.length,
            email: v.email, plan: v.plan,
            expiresAt: sessionExpiryOf(fresh.length ? fresh : cookies, hostname),
          }
        }
        verifyTries += 1
        lastVerifyErr = v.error ?? `HTTP ${v.status}`
        console.log(`[perchai] verify attempt ${verifyTries} failed: ${lastVerifyErr}; keep polling`)
        if (verifyTries % 3 === 0 && !reloaded) {
          reloaded = true
          await send("Page.navigate", { url: loginUrl }).catch(() => {})
        }
      }

      await sleep(1000)
    }

    throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒还没完成登录。${lastVerifyErr ? `最后一次校验错误：${lastVerifyErr}。` : ""}可以重新点一次登录。`)
  } finally {
    try { pageWs?.removeEventListener?.("close", () => {}) } catch {}
    await cleanup()
  }
}

export const _internal = { freePort, abortError, portAlive, killTree, removeProfile, sessionExpiryOf }
