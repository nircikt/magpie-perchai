// 共享 HTTP 原语 —— 单一真源（plugin / methods / import 都从这里取，避免同一逻辑各写一套）

import { localErrorClassification } from "./errors.mjs"
import { ACCOUNT_PATH, DEFAULT_BASE } from "./models.mjs"

const MAX_BODY = 64 * 1024

export function baseUrlOf(options) {
  const raw = options?.baseUrl ?? DEFAULT_BASE
  const value = String(raw).trim().replace(/\/+$/, "")
  return value || DEFAULT_BASE
}

/** 去掉一个前缀层：引号 / "Cookie:" / "Authorization:" / "Bearer " */
export function cleanSecret(value) {
  return String(value ?? "")
    .trim()
    .replace(/^["']([\s\S]*)["']$/u, "$1")
    .replace(/^(Cookie|Authorization)\s*:\s*/i, "")
    .replace(/^Bearer\s+/i, "")
    .trim()
}

export function authHeaders(auth, options = {}) {
  const mode = auth?.metadata?.authMode === "cookie" ? "cookie" : "bearer"
  const secret = cleanSecret(auth?.key ?? auth?.access)
  if (!secret) return {}
  const headers = mode === "cookie" ? { cookie: secret } : { authorization: `Bearer ${secret}` }
  if (options?.locale) headers["x-perch-locale"] = String(options.locale)
  for (const [k, v] of Object.entries(options?.extraHeaders ?? {})) {
    if (typeof v === "string" && v.trim()) headers[k.toLowerCase()] = v.trim()
  }
  return headers
}

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  })
}

/** 限时限量读响应体（错误体也走这里，防上游吐 HTML 吐到内存爆） */
export async function readBounded(res, { limit = MAX_BODY, idleMs = 15_000 } = {}) {
  const reader = res.body?.getReader?.()
  if (!reader) return ""
  const decoder = new TextDecoder("utf-8")
  let out = ""
  let size = 0
  const guard = Number.isFinite(idleMs) && idleMs > 0
    ? setTimeout(() => { void reader.cancel().catch?.(() => {}) }, idleMs)
    : null
  guard?.unref?.()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value?.byteLength ?? 0
      out += decoder.decode(value, { stream: true })
      if (size >= limit) break
    }
    return out.slice(0, limit)
  } finally {
    if (guard) clearTimeout(guard)
    try { await reader.cancel() } catch {}
    try { reader.releaseLock?.() } catch {}
  }
}

/** 把外层 signal 链到内层 controller（任一触发即 abort） */
export function linkAbort(inner, outer) {
  if (!outer) return inner
  if (outer.aborted) inner.abort()
  else outer.addEventListener("abort", () => inner.abort(), { once: true })
  return inner
}

export function resolveFetch(fetchImpl) {
  return typeof fetchImpl === "function" ? fetchImpl : (...args) => globalThis.fetch(...args)
}

/** GET /api/perchai/account —— 15s 硬超时 + 限时限量读 */
export async function fetchAccount({ auth, options = {}, fetchImpl, signal }) {
  const doFetch = resolveFetch(fetchImpl)
  const ac = new AbortController()
  linkAbort(ac, signal)
  const timer = setTimeout(() => ac.abort(), 15_000)
  timer.unref?.()
  try {
    const res = await doFetch(`${baseUrlOf(options)}${ACCOUNT_PATH}`, {
      method: "GET",
      headers: { accept: "application/json", ...authHeaders(auth, options) },
      signal: ac.signal,
    })
    const text = await readBounded(res, { idleMs: 15_000 })
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = null }
    return { ok: res.ok, status: res.status, data, raw: text, retryAfter: res.headers.get("retry-after") }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 凭据是否真的能读账号：**同时**要求 HTTP OK、信封 ok、有 session。
 * 只有 HTTP OK 会把 `200 {ok:false}` 或 HTML 页面当成功（0.1.0 缺陷 A18）。
 */
export async function verifyCredential(secret, authMode, options = {}, fetchImpl) {
  try {
    const acc = await fetchAccount({ auth: { key: secret, metadata: { authMode } }, options, fetchImpl })
    if (acc.status === 401 || acc.status === 403) {
      return { ok: false, status: acc.status, error: "Perch AI 拒绝了这个凭据", terminal: true }
    }
    if (!acc.ok) return { ok: false, status: acc.status, error: `HTTP ${acc.status}` }
    if (!acc.data || typeof acc.data !== "object") return { ok: false, status: acc.status, error: "响应不是 JSON" }
    if (acc.data.ok === false) return { ok: false, status: acc.status, error: String(acc.data.error ?? "ok=false") }
    if (!acc.data.session) return { ok: false, status: acc.status, error: "响应里没有 session（可能登录未完成）" }
    return {
      ok: true,
      status: acc.status,
      email: acc.data.profile?.email ?? acc.data.session?.email,
      plan: acc.data.session?.planCode,
      expiresAt: acc.data.session?.expiresAt ?? acc.data.session?.expires_at,
      tierSelectionRequired: acc.data.tierSelectionRequired === true,
      data: acc.data,
    }
  } catch (err) {
    const spec = localErrorClassification(err)
    return { ok: false, status: 0, error: spec.message, spec }
  }
}

export const _internal = { MAX_BODY }
