// 受控浏览器登录 Perch —— 起一个隔离 Chromium，用户在里面登录 chat.perchai.app，
// 插件从 CDP 的 Network 响应里抓下所有 Set-Cookie，拼成完整 Cookie 串。
//
// 与参考仓库（magpie-ref-1111 / Marvis）的差异：
//   Perch 没有带 code 的 OAuth 回调 —— 登录态就是 session cookie。
//   所以不需要 Fetch.requestPaused 拦请求，只需要：
//     1. Network.enable + 常驻监听 responseReceivedExtraInfo
//     2. 用户在窗口里完成登录（邮箱码 / OAuth 都行）
//     3. 轮询页面 URL：出现 /api/perchai/* 请求成功后停在 chat.perchai.app 主界面，
//        且 CDP Storage.getCookies 拿到的 cookie 里包含会话必需的 __Host-/__Secure-/sb- 前缀
//     4. Storage.getCookies 一次性拿全量 cookie（比逐个响应头拼更可靠 ——
//        HttpOnly cookie 不会出现在 JS 里，但 getCooks 能拿到）
//
// ⚠ 所有钩子要在 Page.navigate 之前装好（先开 about:blank），与参考实现一致。
// ⚠ 本模块不依赖第三方包；Node 22+ 的全局 WebSocket 足够。
// ⚠ 只读 cookie，不写、不注入页面逻辑；窗口关闭后临时 profile 删掉。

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

const LOGIN_URL = "https://chat.perchai.app/"
const APP_HOST = "chat.perchai.app"


/** 会话 cookie 的判据：名字带这些前缀的才是登录态（sb- 是 Supabase 会话，__Host- 是 CSRF） */
const SESSION_COOKIE_RE = /(^__host-|^__secure-|^sb-|session|supabase|^perch_lang$)/i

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
      <p>已读取到 Perch AI 登录态。</p>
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
  const roaming = env.APPDATA || ""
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

/**
 * 把 CDP cookie 对象数组拼成 Cookie 请求头值。
 * 按「路径更长的在前」排序，保证请求匹配语义与浏览器一致。
 */
export function cookieHeaderFrom(cdpCookies) {
  const list = [...(cdpCookies ?? [])]
    .filter((c) => c && typeof c.name === "string" && c.name && typeof c.value === "string")
  list.sort((a, b) => String(b.path ?? "/").length - String(a.path ?? "/").length)
  return list.map((c) => `${c.name}=${c.value}`).join("; ")
}

/** 这些 cookie 里有没有登录会话？ */
export function hasSessionCookie(cdpCookies) {
  return (cdpCookies ?? []).some((c) => SESSION_COOKIE_RE.test(String(c.name ?? "")))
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
 * 打开受控浏览器，等用户完成登录，返回 chat.perchai.app 的完整 Cookie 串。
 *
 * @param {object} o
 * @param {{name:string,path:string}} o.browser
 * @param {number} [o.timeoutMs] 默认 10 分钟（邮箱验证码可能要等邮件）
 * @param {(message:string)=>void} [o.onProgress] 阶段提示
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{cookie:string, browser:string, cookies:number}>}
 */
export async function openPerchBrowserLogin({ browser, timeoutMs = 10 * 60_000, onProgress, signal } = {}) {
  if (!browser?.path) {
    throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）")
  }
  onProgress?.(`正在用 ${browser.name} 打开 ${LOGIN_URL} …`)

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

  const cleanup = () => {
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

    const ws = new WebSocket(pageWs)
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连不上")), { once: true })
    })

    let nextId = 0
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

    let sawApiChat = false
    let sawApiAccount = false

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
        const u = String(msg.params?.response?.url ?? "")
        if (u.includes("/api/perchai/chat")) sawApiChat = true
        if (u.includes("/api/perchai/account")) sawApiAccount = true
      }
    }

    const failPending = () => {
      for (const [, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error("CDP 连接已关闭"))
      }
      pending.clear()
    }

    ws.addEventListener("message", onMessage)
    ws.addEventListener("close", failPending)

    try {
      // 钩子在导航前装好
      await send("Network.enable").catch(() => {})
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
      }).catch(() => {})
      await send("Page.navigate", { url: LOGIN_URL }).catch(() => {})

      onProgress?.("请在浏览器窗口里登录 Perch AI（邮箱验证码或第三方登录都行），登录成功后会自动读取登录态…")

      let lastNote = 0
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("登录已取消")

        // 子进程退出 = 用户自己关了窗口
        if (child.exitCode !== null && child.exitCode !== undefined) {
          // 再给一次机会读 cookie（有些人在完成登录后立刻关窗）
          try {
            const r = await send("Storage.getCookies", { browserContextId: undefined }, 5000)
            const cookies = r?.cookies ?? []
            const scoped = cookies.filter((c) => (c.domain ?? "").includes(APP_HOST) || APP_HOST.includes(String(c.domain ?? "").replace(/^\./, "")))
            if (scoped.length && hasSessionCookie(scoped)) {
              return { cookie: cookieHeaderFrom(scoped), browser: browser.name, cookies: scoped.length }
            }
          } catch {}
          throw new Error("浏览器窗口被关闭了，还没有读到 Perch AI 登录态。请重新点一次登录并完成登录。")
        }

        // 周期性检查：既看 cookie，也看有没有已认证的 API 往来
        let cookies = []
        try {
          const r = await send("Storage.getCookies", {}, 5000)
          cookies = (r?.cookies ?? []).filter((c) => String(c.domain ?? "").includes(APP_HOST))
        } catch {}
        const now = Date.now()
        if (cookies.length && now - lastNote > 30_000) {
          lastNote = now
          onProgress?.(`已看到 ${cookies.length} 条 cookie，等待登录会话就绪…`)
        }
        if (cookies.length && hasSessionCookie(cookies) && (sawApiChat || sawApiAccount)) {
          if (settleWait > 0) await sleep(settleWait)
          return { cookie: cookieHeaderFrom(cookies), browser: browser.name, cookies: cookies.length }
        }
        await sleep(1000)
      }

      throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒还没完成登录。可以重新点一次登录。`)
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

export const _internal = {
  LOGIN_URL,
  APP_HOST,
  SESSION_COOKIE_RE,
  COMPLETE_PAGE,
  cookieHeaderFrom,
  hasSessionCookie,
  browserCandidates,
  findBrowser,
  resetBrowserCache,
}
