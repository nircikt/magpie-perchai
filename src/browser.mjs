// 受控浏览器登录 Perch —— 起一个隔离 Chromium，用户在里面登录 chat.perchai.app，
// 插件从 CDP 持续读 cookie，直到「强会话 cookie 存在 + 已认证 API 请求出现过 + 插件侧 API 校验通过」。
//
// ⚠⚠ 成功判定铁律（实测教训）：
//   页面**登录前**就会请求 /api/perchai/account（401）并种下 __Host- CSRF cookie。
//   所以「看到过 account 请求」和「有 __Host- cookie」都**不能**当成功信号 ——
//   那会让窗口在用户还没登录时就提前返回，抓到的只有 CSRF，校验 401，
//   用户看到的就是「登录了还是读取不到登录状态」。
//   正确条件（三条同时满足）：
//     1. 某个 /api/perchai/* 响应状态码为 **200**（登录前是 401/403）
//     2. 存在强会话 cookie：sb-*（Supabase）/ *auth-token* / *session-token* ——
//        排除 perch_lang（语言偏好）和 __Host-*（CSRF）
//     3. 用抓到的 Cookie 串调 /api/perchai/account 实测 **200**
//   校验不过就一直等，最多 10 分钟；等太久自动 reload 一次页面触发 account 请求。
//
// 其余约定与参考仓库（magpie-ref-1111）一致：
//   · 钩子在 Page.navigate 之前装好（先开 about:blank）
//   · 一次性 profile，不碰日常浏览器；窗口关闭即销毁
//   · 不依赖第三方包（Node 22+ 全局 WebSocket）
//
// 诊断：console.log 会被 magpie 以 `plugin: …` 记进日志 —— 关键节点都留一行。

import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import { execFileSync } from "node:child_process"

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
/** cookie 归属判定：host 本身或 registrable domain（.perchai.app 也算） */
export const PERCH_DOMAIN_RE = /(^|\.)perchai\.app$/i
/** 强会话 cookie：能证明「登录过」的名字特征 */
export const SESSION_COOKIE_RE = /(^sb-|auth-token|auth\.token|session-token|_session|session=|^[a-z-]*session$)/i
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
          stdio: ["ignore", "pipe", "ignore"],
        })
        const line = out.split("\n").find((l) => /REG_SZ/i.test(l))
        const path = line?.split("REG_SZ")[1]?.trim()
        if (path && existsSync(path)) return path
      } catch {
        /* 没有这个键 */
      }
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
  const add = (list, name, path) => {
    if (path) list.push({ name, path })
  }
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
    const key = x.path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

let browserCache = null
let browserCached = false

/** 第一个真实存在的候选；结果进程内缓存（注册表查询同步阻塞） */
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

/** 归属判定：cookie 的 domain 与页面 hostname 相等或为其父域（.perchai.app 也算） */
export function isPerchCookie(c, hostname = APP_HOST) {
  const d = String(c?.domain ?? "").replace(/^\./, "").toLowerCase()
  const h = String(hostname).toLowerCase()
  if (!d || !h) return false
  return d === h || h.endsWith(`.${d}`)
}

/** 强会话判定：存在能证明「已登录」的 cookie（排除 CSRF / 语言偏好） */
export function hasStrongSessionCookie(cdpCookies, hostname = APP_HOST) {
  return (cdpCookies ?? []).some(
    (c) => isPerchCookie(c, hostname) && SESSION_COOKIE_RE.test(String(c.name ?? "")) && !NON_SESSION_RE.test(String(c.name ?? "")),
  )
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

/**
 * 打开受控浏览器，等用户完成登录，返回**经过 API 校验**的完整 Cookie 串。
 *
 * @param {object} o
 * @param {{name:string,path:string}} o.browser
 * @param {(cookie:string)=>Promise<{ok:boolean,status:number,error?:string,email?:string,plan?:string}>} o.verify
 *   插件侧实测校验（GET /api/perchai/account）。校验通过才算登录成功。
 * @param {number} [o.timeoutMs] 默认 10 分钟
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{cookie:string, browser:string, cookies:number, email?:string, plan?:string}>}
 */
export async function openPerchBrowserLogin({ browser, verify, loginUrl = LOGIN_URL, timeoutMs = 10 * 60_000, signal } = {}) {
  if (!browser?.path) {
    throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）")
  }
  if (typeof verify !== "function") throw new Error("internal: verify() is required")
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

  // ⚠ Chrome 的启动器进程会立刻退出（exitCode=0），真正的浏览器进程带着调试端口继续活着 ——
  //   绝不能把「直接子进程退出」当「用户关窗」（实测教训）。关窗判定只认 CDP 连接关闭。
  let ws = null
  let nextId = 0
  let wsClosed = false
  let lastCookies = []

  const cleanup = () => {
    // 用 CDP Browser.close 真正关掉整个浏览器（child.kill 只能杀启动器）
    try {
      if (ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ id: ++nextId, method: "Browser.close" })) } catch {}
      }
    } catch {}
    try { child.kill() } catch {}
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
  }

  const deadline = Date.now() + timeoutMs
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  try {
    // 等调试端口就绪
    let pageWs = ""
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      try {
        const pages = await getJson(`http://127.0.0.1:${port}/json/list`, 1000)
        pageWs = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
        if (pageWs) break
      } catch {}
      await sleep(300)
    }
    if (!pageWs) throw new Error("受控浏览器没有打开调试端口（可能被安全软件拦截），请换一个 Chromium 内核浏览器再试。")

    ws = new WebSocket(pageWs)
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连不上")), { once: true })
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
          ws.send(JSON.stringify({ id, method, params }))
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
        if (u.startsWith(apiPrefix) && status === 200) {
          sawApi200 = true
        }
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

    ws.addEventListener("message", onMessage)
    ws.addEventListener("close", failPending)

    /** 拉一次登录页 origin 的全量 cookie（含父域） */
    const grabCookies = async () => {
      try {
        const r = await send("Storage.getCookies", { urls: [loginUrl] }, 8000)
        return (r?.cookies ?? []).filter((c) => isPerchCookie(c, hostname))
      } catch {
        return []
      }
    }

    try {
      // 钩子在导航前装好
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
        if (signal?.aborted) throw new Error("登录已取消")

        // CDP 连接关闭 = 浏览器真的没了（用户关窗 / 崩溃）。最后一搏：用上次抓到的 cookie 直接校验
        if (wsClosed) {
          if (lastCookies.length) {
            const cookie = cookieHeaderFrom(lastCookies)
            const v = await verify(cookie).catch((err) => ({ ok: false, status: 0, error: String(err?.message ?? err) }))
            if (v.ok) {
              console.log("[perchai] browser closed; last captured cookies verified ok")
              return { cookie, browser: browser.name, cookies: lastCookies.length, email: v.email, plan: v.plan }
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

        // 触发条件：强会话 cookie + （已看到 200，或等了 15 秒还没等到就主动 reload 一次）
        if (strong && (sawApi200 || (Date.now() - strongSince > 15_000 && !reloaded))) {
          if (!sawApi200) {
            console.log("[perchai] no 200 yet; reloading once to trigger /api/perchai/account")
            reloaded = true
            await send("Page.navigate", { url: loginUrl }).catch(() => {})
            await sleep(SETTLE_MS)
            continue
          }
          // 让 cookie 写入与响应收尾稳定一下
          await sleep(Math.min(SETTLE_MS, 1500))
          const fresh = await grabCookies()
          const cookie = cookieHeaderFrom(fresh.length ? fresh : cookies)
          const v = await verify(cookie).catch((err) => ({ ok: false, status: 0, error: String(err?.message ?? err) }))
          if (v.ok) {
            console.log(`[perchai] login verified (ok, ${fresh.length} cookies, plan=${v.plan ?? "?"})`)
            return { cookie, browser: browser.name, cookies: fresh.length, email: v.email, plan: v.plan }
          }
          verifyTries += 1
          lastVerifyErr = v.error ?? `HTTP ${v.status}`
          console.log(`[perchai] verify attempt ${verifyTries} failed: ${lastVerifyErr}; keep polling`)
          // 校验失败但 cookie 还在：8 秒后重试；三次失败后强制 reload 一次
          if (verifyTries % 3 === 0 && !reloaded) {
            reloaded = true
            await send("Page.navigate", { url: loginUrl }).catch(() => {})
          }
        }

        await sleep(1000)
      }

      throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒还没完成登录。${lastVerifyErr ? `最后一次校验错误：${lastVerifyErr}。` : ""}可以重新点一次登录。`)
    } finally {
      ws.removeEventListener("message", onMessage)
      ws.removeEventListener("close", failPending)
      failPending()
      try { ws.close() } catch {}
    }
  } finally {
    cleanup()
  }
}
