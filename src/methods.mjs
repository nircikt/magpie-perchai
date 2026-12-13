// Perch AI 登录方式 —— 四条路（前三条不用手粘凭据）
//
//   1. 浏览器登录（默认推荐）：起隔离 Chromium，用户在窗口里登录 chat.perchai.app，
//      插件从 CDP 抓 cookie 并用 /api/perchai/account 实测校验
//   2. 从本机浏览器导入：日常浏览器已登录 → 直接解 cookie 库（DPAPI + AES-256-GCM）
//   3. 从 Perch 软件导入：桌面客户端 / CLI 已登录 → 进程内存 + 配置目录
//   4. 手动粘贴 Cookie / Bearer：远程 / 无浏览器环境的兜底
//
// ⚠ 两条宿主角色的铁律（宿主 0.1.5560 内嵌契约实测）：
//   · authorize() 必须立刻返回，真正等用户的动作放 callback()（否则登录 UI 死锁）
//   · callback 的签名是 callback(code, { signal })，**signal 在第二个参数对象里**；
//     0.1.0 写成 callback(_url, _input, signal) 永远拿到 undefined，取消根本传不进来
//   · 成功项顶层给 key/access，metadata 存会话维度；type:"success" 最后写

import { openPerchBrowserLogin, findBrowser } from "./browser.mjs"
import { importFromBrowser, importFromPerchApp } from "./import.mjs"
import { cleanSecret, resolveFetch, verifyCredential } from "./http.mjs"

/** 登录成功时给宿主的账号对象 */
export function authOf(secret, { authMode = "cookie", email, plan, source, label, expiresAt, autoRelogin = false } = {}) {
  const record = {
    key: secret,
    metadata: {
      authMode,
      ...(email ? { accountId: email, email } : {}),
      ...(plan ? { plan } : {}),
      ...(source ? { source } : {}),
      ...(label ? { label } : {}),
      importedAt: Date.now(),
    },
  }
  // expires 只在用户显式开启「自动续登」时声明：否则宿主会按到期时间调度 refresh，
  // 而 Perch 没有公开 refresh 端点，声明了反倒是给自己挖坑。
  if (autoRelogin && Number.isFinite(expiresAt) && expiresAt > Date.now()) record.expires = expiresAt
  // type 最后写，防 recordOf 覆盖（BUG #3）
  record.type = "success"
  return record
}

function describeVerifyFailure(v) {
  if (!v) return "校验没有返回结果"
  if (v.status === 401 || v.status === 403) return "Perch AI 拒绝了这个凭据（未登录或已失效）"
  if (v.status === 0) return v.error ?? "连不上 Perch AI（网络或代理）"
  return `${v.error ?? "未知原因"}（HTTP ${v.status ?? "?"}）`
}

export function methods(input, options = {}) {
  const fetchImpl = resolveFetch(options?.fetch)
  const verify = (secret, authMode) => verifyCredential(secret, authMode, options, fetchImpl)
  const autoRelogin = options?.autoRelogin === true
  const list = []

  // ① 浏览器登录（隔离窗口，推荐）
  list.push({
    type: "oauth",
    label: "浏览器登录（打开独立窗口）",
    async authorize() {
      return {
        // url 交给 callback 里的受控浏览器导航；opened 防宿主再开系统浏览器
        url: "",
        opened: true,
        method: "auto",
        instructions:
          "1) 会打开一个独立的浏览器窗口（不碰你日常浏览器的登录态）\n" +
          "2) 在窗口里登录 chat.perchai.app（邮箱验证码或第三方登录都行）\n" +
          "3) 登录成功并通过校验后窗口自动关闭，回到 magpie 即可",
        async callback(_code, ctx = {}) {
          const signal = ctx?.signal ?? null
          const browser = findBrowser()
          if (!browser) {
            throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。请装一个，或改用「从本机浏览器导入」。")
          }
          const out = await openPerchBrowserLogin({
            browser,
            verify: (cookie) => verify(cookie, "cookie"),
            signal,
          })
          return authOf(out.cookie, {
            authMode: "cookie",
            email: out.email,
            plan: out.plan,
            source: `${out.browser} 隔离窗口（${out.cookies} 条 cookie）`,
            expiresAt: out.expiresAt,
            autoRelogin,
          })
        },
      }
    },
  })

  // ② 从本机浏览器导入
  list.push({
    type: "oauth",
    label: "从本机浏览器导入（Chrome / Edge 已登录过）",
    async authorize() {
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: "正在扫描本机 Chrome / Edge 的登录态，已登录 chat.perchai.app 的 profile 会被直接读取…",
        async callback(_code, ctx = {}) {
          const signal = ctx?.signal ?? null
          if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { name: "AbortError" })
          const found = await importFromBrowser(verify, { signal })
          const v = await verify(found.cookie, "cookie")
          if (!v.ok) throw new Error(`读取到的 cookie 未通过校验：${describeVerifyFailure(v)}`)
          return authOf(found.cookie, {
            authMode: "cookie",
            email: v.email ?? found.email,
            plan: v.plan ?? found.plan,
            source: `${found.label}（${found.cookies} 条 cookie）`,
            expiresAt: Number.isFinite(found.expiresAt) ? found.expiresAt : v.expiresAt,
            autoRelogin,
          })
        },
      }
    },
  })

  // ③ 从 Perch 软件导入
  list.push({
    type: "oauth",
    label: "从 Perch 软件导入（客户端 / CLI 已登录）",
    async authorize() {
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: "正在读取本机 Perch 客户端 / CLI 的登录态（进程内存与配置目录）…",
        async callback(_code, ctx = {}) {
          const signal = ctx?.signal ?? null
          if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { name: "AbortError" })
          const found = await importFromPerchApp(verify, { signal })
          const v = await verify(found.secret, found.authMode)
          if (!v.ok) throw new Error(`读取到的凭据未通过校验：${describeVerifyFailure(v)}`)
          return authOf(found.secret, {
            // ⚠ 必须跟着实际校验方式走：Bearer 凭据写成 cookie 会让后续请求全 401
            authMode: found.authMode,
            email: v.email,
            plan: v.plan,
            source: `${found.source}（${found.authMode}）`,
            expiresAt: v.expiresAt,
            autoRelogin,
          })
        },
      }
    },
  })

  // ④ 手动粘贴（兜底：远程 / 无浏览器环境）
  list.push({
    type: "api",
    label: "手动粘贴 Cookie / Token（兜底）",
    prompts: [
      {
        type: "select",
        key: "mode",
        message: "认证方式",
        options: [
          { label: "网页登录态 Cookie", value: "cookie", hint: "chat.perchai.app" },
          { label: "CLI Bearer Token", value: "bearer", hint: "Perch Terminal" },
        ],
      },
      {
        type: "password",
        key: "secret",
        message: "Cookie 请求头或 Bearer Token",
        placeholder: "粘贴完整 Cookie 或 token",
      },
    ],
    async authorize(inputs) {
      const mode = inputs?.mode === "cookie" ? "cookie" : "bearer"
      const secret = cleanSecret(inputs?.secret)
      if (!secret) return { type: "failed", error: "请先填写 Cookie 或 token。" }
      const v = await verify(secret, mode)
      if (!v.ok) return { type: "failed", error: `${describeVerifyFailure(v)}。请确认已登录 chat.perchai.app 后重新复制。` }
      return authOf(secret, {
        authMode: mode,
        email: v.email,
        plan: v.plan,
        source: "手动粘贴",
        expiresAt: v.expiresAt,
        autoRelogin,
      })
    },
  })

  return list
}

export const _internal = { authOf, describeVerifyFailure }
