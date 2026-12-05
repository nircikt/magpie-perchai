// Perch AI 登录方式 —— 三条路
//
//   1. 浏览器登录（默认推荐）：起隔离 Chromium，用户在窗口里登录 chat.perchai.app，
//      插件从 CDP 抓下完整 cookie。已经登录过的日常浏览器不受影响（隔离 profile）。
//   2. 从本机浏览器导入：日常浏览器已登录 → 直接解它的 cookie 库，免再登。
//   3. 从 Perch 软件导入：桌面客户端 / CLI 已登录 → 读内存 / 配置文件，免再登。
//
// ⚠ 铁律（参考 magpie-ref-1111 的 HOOKS §四·陷阱 1）：authorize() 必须立刻返回，
//   真正等用户的动作放在 callback() 里。findBrowser() 查注册表是同步阻塞的，
//   必须在 callback 里跑。
// ⚠ 浏览器登录必须 opened: true + method: "auto"，否则 magpie 会自己再开一个系统浏览器。

import { openPerchBrowserLogin, findBrowser } from "./browser.mjs"
import { importFromBrowser, importFromPerchApp } from "./import.mjs"

/** 登录成功时给宿主的账号对象 */
function authOf(cookie, info = {}) {
  return {
    type: "success",
    key: cookie,
    metadata: {
      authMode: "cookie",
      accountId: info.email ?? info.accountId ?? undefined,
      email: info.email ?? undefined,
      plan: info.plan ?? undefined,
      ...(info.source ? { source: info.source } : {}),
      ...(info.label ? { label: info.label } : {}),
      importedAt: Date.now(),
    },
  }
}

/** 用 /api/perchai/account 验一段凭据；返回归一化的结果 */
async function verifyAgainstPerch(secret, authMode, options) {
  const base = String(options?.baseUrl ?? "https://chat.perchai.app").trim().replace(/\/+$/, "")
  const headers = authMode === "cookie"
    ? { accept: "application/json", cookie: secret }
    : { accept: "application/json", authorization: `Bearer ${secret}` }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const res = await fetch(`${base}/api/perchai/account`, { method: "GET", headers, signal: controller.signal })
    const text = await res.text().catch(() => "")
    let data = {}
    try { data = text ? JSON.parse(text) : {} } catch {}
    if (!res.ok) return { ok: false, status: res.status, error: data?.error ?? `HTTP ${res.status}` }
    if (!data?.ok || !data?.session) return { ok: false, status: res.status, error: data?.error ?? "session missing" }
    return {
      ok: true,
      status: res.status,
      email: data.profile?.email ?? data.session?.email ?? undefined,
      plan: data.session?.planCode ?? undefined,
    }
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message ?? err) }
  } finally {
    clearTimeout(timer)
  }
}

export function methods(input, options) {
  const list = []

  // ① 浏览器登录（隔离窗口，默认推荐）
  list.push({
    type: "oauth",
    label: "浏览器登录（打开独立窗口）",
    async authorize() {
      return {
        // url 交给 callback 里的受控浏览器去导航；opened 防止 magpie 再开系统浏览器
        url: "",
        opened: true,
        method: "auto",
        instructions:
          "1) 会打开一个独立的浏览器窗口（不碰你日常浏览器的登录态）\n" +
          "2) 在窗口里登录 chat.perchai.app（邮箱验证码或第三方登录都行）\n" +
          "3) 登录成功后窗口自动关闭，回到 magpie 即可",
        async callback(_url, _input, signal) {
          const browser = findBrowser()
          if (!browser) {
            throw new Error(
              "没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。请装一个，或改用「从本机浏览器导入」。",
            )
          }
          const { cookie, browser: name, cookies } = await openPerchBrowserLogin({
            browser,
            timeoutMs: 10 * 60_000,
            signal,
            onProgress: undefined,
          })
          const v = await verifyAgainstPerch(cookie, "cookie", options)
          if (!v.ok) {
            throw new Error(`读到了 ${cookies} 条 cookie，但 Perch 校验未通过：${v.error ?? `HTTP ${v.status}`}。请重新登录一次。`)
          }
          return authOf(cookie, { email: v.email, plan: v.plan, source: `${name} 隔离窗口` })
        },
      }
    },
  })

  // ② 从本机浏览器导入（日常浏览器已登录 → 免再登）
  list.push({
    type: "oauth",
    label: "从本机浏览器导入（Chrome / Edge 已登录过）",
    async authorize() {
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: "正在扫描本机 Chrome / Edge 的登录态，已登录 chat.perchai.app 的 profile 会被直接读取…",
        async callback() {
          const { cookie, label, cookies } = await importFromBrowser(
            (secret) => verifyAgainstPerch(secret, "cookie", options),
          )
          const v = await verifyAgainstPerch(cookie, "cookie", options)
          return authOf(cookie, { email: v.email, plan: v.plan, source: `${label}（${cookies} 条 cookie）` })
        },
      }
    },
  })

  // ③ 从 Perch 软件导入（客户端 / CLI 已登录 → 免再登）
  list.push({
    type: "oauth",
    label: "从 Perch 软件导入（客户端 / CLI 已登录）",
    async authorize() {
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: "正在读取本机 Perch 客户端 / CLI 的登录态（进程内存与配置文件）…",
        async callback() {
          const found = await importFromPerchApp(
            (secret, authMode) => verifyAgainstPerch(secret, authMode, options),
          )
          const v = await verifyAgainstPerch(found.secret, found.authMode, options)
          const cookie = found.authMode === "cookie" ? found.secret : found.secret
          return authOf(cookie, {
            email: v.email,
            plan: v.plan,
            source: `${found.source}（${found.authMode}）`,
          })
        },
      }
    },
  })

  // ④ 手动粘贴（兜底：远程 / 无浏览器环境）
  list.push({
    type: "oauth",
    label: "手动粘贴 Cookie / Token",
    async authorize() {
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions:
          "在弹出的输入流程里粘贴：\n" +
          "· 日常浏览器里 chat.perchai.app 请求的完整 Cookie 头，或\n" +
          "· Perch CLI 的 Bearer token",
        async callback() {
          throw new Error("请使用 magpie 的 API key 登录方式粘贴凭据（选「手动粘贴」的 api 方式）。")
        },
      }
    },
  })

  return list
}

export const _internal = { verifyAgainstPerch, authOf }
