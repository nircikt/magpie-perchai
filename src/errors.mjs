// 错误分层与错误体形状 —— 单一真源（所有路径共用，禁止各写一套正则）
//
// 宿主 0.1.5560 实测（见 perchai-audit/AUDIT.md 附录）：桥接层只对 401 做特殊处理
// （staleAccess → kept）；403/404/429 原样交回，随后 Go 侧会拿**响应体文案**匹配
// 账号死亡词表。所以模型级错误的消息必须自己造词，绝不照抄上游原文：
//   禁用词（模型级/风控级消息里不得出现）：invalid key / access denied / expired /
//   unauthorized / 重新登录 / 登录已过期 / invalid_token / api_key / token
// 401 是唯一的例外：那本来就该让宿主标账号。

/** 业务码分类（精确码表；绝不拿 /token|expired/ 这类泛化正则判 401） */
const AUTH_CODES = new Set([
  "not_authenticated", "unauthorized", "invalid_token", "invalid_grant",
  "session_expired", "token_expired", "sign_in_required", "authentication_required",
])
const MODEL_CODES = new Set([
  "plan_model_blocked", "starter_model_blocked", "model_blocked", "model_not_available",
  "model_not_supported", "unsupported_model", "unknown_model", "model_not_found",
  "tier_selection_required", "tierselectionrequired", "no_such_model", "perch_surface_required",
  "context_overflow", "request_restricted",
])
const CREDIT_CODES = new Set([
  "insufficient_credits", "credit_exhausted", "out_of_credits", "usage_limit_reached",
  "billing_required", "payment_required", "credit_balance_low", "promo_overflow_decision",
])
const RATE_CODES = new Set(["rate_limited", "too_many_requests", "turn_rate_limited", "steps_running", "session_limit_reached", "daily_quota"])
const RISK_CODES = new Set(["blocked", "account_disabled", "suspended", "banned", "geo_blocked", "client_update_required"])
const LIMIT_KIND = new Set(["daily", "monthly", "manual_monthly", "starter_five_hour", "starter_weekly", "roost_five_hour", "starter_tier", "starter_model", "steps_running"])

const lc = (v) => String(v ?? "").trim().toLowerCase()
export const isAuthCode = (code) => AUTH_CODES.has(lc(code))
export const isModelCode = (code) => MODEL_CODES.has(lc(code)) || LIMIT_KIND.has(lc(code))
export const isCreditCode = (code) => CREDIT_CODES.has(lc(code))
export const isRateCode = (code) => RATE_CODES.has(lc(code))
export const isRiskCode = (code) => RISK_CODES.has(lc(code))

/** 抠业务码 + 文案；形状漂移容错，绝不编造 */
export function sniffUpstream(raw) {
  const text = typeof raw === "string" ? raw : ""
  let data = null
  const trimmed = text.trim()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { data = JSON.parse(trimmed) } catch { data = null }
  }
  const pickStr = (obj, keys) => {
    for (const k of keys) {
      const v = obj?.[k]
      if (typeof v === "string" && v.trim()) return v.trim()
      if (typeof v === "number" && Number.isFinite(v)) return String(v)
      if (v && typeof v === "object") {
        const inner = pickStr(v, ["message", "error", "error_msg", "errorMsg", "detail", "reason", "msg"])
        if (inner) return inner
      }
    }
    return ""
  }
  const code = pickStr(data, ["errorCode", "error_code", "code", "error", "type", "kind", "limitKind"])
  const message = pickStr(data, ["error", "message", "errorMsg", "error_msg", "errorDescription", "detail", "reason", "msg"])
    || (text ? stripHtml(text) : "")
  const limit = data?.limit && typeof data.limit === "object" ? data.limit : null
  return { data, code: code ? String(code) : "", message: message ? String(message) : "", limit }
}

/** retry-after：头优先（秒或 HTTP-date），其次 body 字段；给不出就给默认值，绝不返回 0 */
export function retryAfterOf({ header = null, data = null, limit = null, fallback = 30 } = {}) {
  const nestedLimit = limit
    ?? (data && typeof data === "object" && data.limit && typeof data.limit === "object" ? data.limit : null)
  const raw = typeof header === "string" ? header.trim() : ""
  const asNum = Number(raw)
  if (raw && Number.isFinite(asNum) && asNum > 0) return clampSecs(asNum)
  if (raw && !Number.isFinite(asNum)) {
    const at = Date.parse(raw)
    if (Number.isFinite(at)) {
      const delta = Math.round((at - Date.now()) / 1000)
      if (delta > 0) return clampSecs(delta)
    }
  }
  for (const holder of [data, nestedLimit, data?.error && typeof data.error === "object" ? data.error : null]) {
    if (!holder || typeof holder !== "object") continue
    for (const k of ["retry_after", "retryAfter", "retry_after_secs", "retryAfterSeconds", "retry_after_seconds", "resetSecs", "reset_seconds", "waitSeconds", "retryAfterMs"]) {
      const v = Number(holder[k])
      if (Number.isFinite(v) && v > 0) return clampSecs(String(k).endsWith("Ms") ? v / 1000 : v)
    }
    const resetAt = holder.resetAt ?? holder.reset_at ?? holder.until
    if (resetAt) {
      const at = typeof resetAt === "number" ? (resetAt < 1e11 ? resetAt * 1000 : resetAt) : Date.parse(String(resetAt))
      if (Number.isFinite(at)) {
        const delta = Math.round((at - Date.now()) / 1000)
        if (delta > 0) return clampSecs(delta)
      }
    }
  }
  return clampSecs(fallback)
}

function clampSecs(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 30
  return Math.max(1, Math.min(3600, Math.round(n)))
}

/**
 * 模型级错误文案不能带宿主会当「账号死亡」的词。
 * 上游 detail 可能恰好含 invalid token / expired / unauthorized，必须洗掉。
 */
const MODEL_BAN_WORDS = /(invalid\s*(?:api\s*)?key|invalid\s*token|access\s+denied|expired|unauthori[sz]ed|invalid[_-]?token|api[_-]?key|\btoken\b|重新登录|登录已过期)/gi
export function scrubModelDetail(text, cap = 300) {
  return stripHtml(text, cap).replace(MODEL_BAN_WORDS, "上游拒绝")
}

/** HTML / 超长 / 疑似凭据一律不进错误体与日志 */
export function stripHtml(text, cap = 300) {
  let s = String(text ?? "")
  if (!s) return ""
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
  s = s.replace(/<[^>]*>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim()
  s = s.replace(/(eyJ[A-Za-z0-9_-]{8,})[A-Za-z0-9_.-]*/g, "$1…")
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]{6,}/gi, "$1***")
  s = s.replace(/([?&](?:key|apikey|token|access_token|refresh_token|api_key)=)[^&\s"']+/gi, "$1***")
  return s.length > cap ? `${s.slice(0, cap)}…` : s
}

/**
 * 上游 HTTP 错误 → 宿主语义。
 * 返回 {status, signIn, type, message, retryAfter?, modelLevel?, code}
 */
export function classifyUpstreamError({ status, raw, retryAfterHeader = null, modelId = "", hint = null }) {
  const { data, code, message, limit } = sniffUpstream(raw)
  const c = lc(code) || lc(limit?.errorCode) || lc(limit?.limitKind)
  const detail = stripHtml(message)
  const base = { code: c, upstreamStatus: status }

  if (status === 401 && (isAuthCode(c) || !c)) {
    return { ...base, status: 401, signIn: "expired", type: "authentication_error",
      message: "Perch AI 会话已失效，请在 magpie 里重新登录。" }
  }
  if (status === 401) {
    // 裸 401 却说的是模型/套餐：模型级，别把账号打死
    return { ...base, status: 404, signIn: "kept", type: "model_unavailable", modelLevel: true, modelId,
      message: `Perch AI 当前不接受这个模型${modelId ? `（${modelId}）` : ""}，请换一个可用模型。` }
  }
  if (status === 403 && (c === "tier_selection_required" || c === "tierselectionrequired")) {
    return { ...base, status: 404, signIn: "kept", type: "model_unavailable", modelLevel: true, modelId,
      message: "Perch 账号还没有选定套餐：先在 chat.perchai.app 上选一次 Starter（免费），再回来用模型。" }
  }
  // 实测（2026-12-13）：会话有效的账号（/api/perchai/account 200、/api/perchai/models 200）
  // 调 model-call 仍会拿到 403 {"error":"Not authorized","errorCode":"not_authorized"}，
  // 此时账号快照为 planCode:null / entitlements:[] / tierSelectionRequired:true / usageMeter:null。
  // 这不是登录失效，也不是"模型权限"，是整个账号的额度还没开通 —— 必须点名套餐，
  // 并带上"额度"措辞让宿主 fail-fast，而不是每轮重试。
  if (status === 403 && /^(not_authori[sz]ed|unauthori[sz]ed|forbidden)$/.test(c)) {
    const tierPending = hint?.tierSelectionRequired === true || hint?.planCode === null
    return {
      ...base,
      status: 429,
      signIn: "kept",
      type: "tier_selection_required",
      retryAfter: retryAfterOf({ header: retryAfterHeader, data, limit, fallback: 600 }),
      message: tierPending
        ? "Perch 账号还没选定套餐（planCode 为空、额度未开通）：先登录 chat.perchai.app 点一次 Starter（免费）套餐，再回来调用模型。"
        : "Perch 会话读得到账号，但模型调用未被授权（额度未开通 / 未选套餐）：先在 chat.perchai.app 完成套餐选择再重试。",
    }
  }
  if (status === 403 && isModelCode(c)) {
    return { ...base, status: 404, signIn: "kept", type: "model_unavailable", modelLevel: true, modelId,
      message: "当前 Perch 套餐不包含该模型，换用带 [free] 标记的模型，或在站点上升级套餐。" }
  }
  if ((status === 403 || status === 402) && (isCreditCode(c) || c === "insufficient_credits")) {
    return { ...base, status: 429, signIn: "kept", type: "insufficient_credits",
      retryAfter: retryAfterOf({ header: retryAfterHeader, data, limit, fallback: 3600 }),
      message: "Perch AI 余额不足（credits exhausted，需要充值），本账号本轮不再排入路由。" }
  }
  if (status === 403 && isRateCode(c)) {
    return { ...base, status: 429, signIn: "kept", type: "rate_limit",
      retryAfter: retryAfterOf({ header: retryAfterHeader, data, limit, fallback: 30 }),
      message: `Perch AI rate limit（${c || "限流"}）：稍后重试即可，不是余额问题。` }
  }
  if (status === 403 && isRiskCode(c)) {
    return { ...base, status: 403, signIn: "kept", type: "account_blocked",
      message: `Perch AI 拒绝了这次访问（${c}），与本机配置无关。` }
  }
  if (status === 403) {
    // 语义未定的 403：短 rest，不要长时间搁置账号
    const safe = scrubModelDetail(detail)
    return { ...base, status: 429, signIn: "kept", type: "upstream_forbidden", modelLevel: true, modelId,
      retryAfter: retryAfterOf({ header: retryAfterHeader, data, limit, fallback: 5 }),
      message: `Perch AI 暂时不接受该模型的请求（403${c ? ` ${c}` : ""}）：${safe || "模型权限或参数不匹配"}` }
  }
  if (status === 402) {
    return { ...base, status: 429, signIn: "kept", type: "insufficient_credits",
      retryAfter: retryAfterOf({ header: retryAfterHeader, data, limit, fallback: 3600 }),
      message: "Perch AI 余额不足（credits exhausted，需要充值）。" }
  }
  if (status === 429) {
    const kind = lc(limit?.limitKind) || c
    const creditish = CREDIT_CODES.has(kind) || /credit|balance|billing/i.test(kind)
    return {
      ...base,
      status: 429,
      signIn: "kept",
      type: creditish ? "insufficient_credits" : "rate_limit",
      retryAfter: retryAfterOf({ header: retryAfterHeader, data, limit, fallback: creditish ? 3600 : 30 }),
      message: creditish
        ? "Perch AI 额度已用尽（credits exhausted / 欠费），等待重置或充值。"
        : `Perch AI rate limit（${kind || "限流"}），稍后重试，不是余额问题。`,
    }
  }
  if (status === 400 || status === 422) {
    return { ...base, status, signIn: "kept", type: "invalid_request",
      message: `Perch AI 拒绝了请求参数：${detail || `HTTP ${status}`}` }
  }
  if (status === 404) {
    return { ...base, status: 404, signIn: "kept", type: "model_unavailable", modelLevel: true, modelId,
      message: `Perch AI 没有这个模型选项${modelId ? `（${modelId}）` : ""}，换一个可用模型。` }
  }
  if (status >= 500) {
    return { ...base, status: 503, signIn: "kept", type: "upstream_unavailable",
      retryAfter: retryAfterOf({ header: retryAfterHeader, data, limit, fallback: 10 }),
      message: `Perch AI 上游暂时不可用（HTTP ${status}）：${detail || "稍后重试"}` }
  }
  return { ...base, status, signIn: "kept", type: "upstream_error",
    message: `Perch AI 返回 HTTP ${status}：${detail || "未知错误"}` }
}

/** 本地/网络错误归一：代理死、TLS 失败、超时都不得说成账号失效 */
export function localErrorClassification(err) {
  const name = String(err?.name ?? "")
  const code = String(err?.code ?? "")
  const msg = String(err?.message ?? err ?? "")
  if (name === "AbortError" || code === "ABORT" || /aborted|\bcancel/i.test(msg)) {
    return { status: 499, signIn: "kept", type: "cancelled", message: "请求已取消。" }
  }
  if (code === "IDLE_TIMEOUT" || /超时|timeout/i.test(msg)) {
    return { status: 504, signIn: "kept", type: "timeout", retryAfter: 5, message: stripHtml(msg) || "Perch AI 响应超时。" }
  }
  if (code === "SSE_OVERFLOW") {
    return { status: 502, signIn: "kept", type: "upstream_protocol", message: "Perch AI 流式响应超出解析上限（可能被中间层改写）。" }
  }
  // 连接已建立、读取中途被重置：不是「连不上」的 503，而是已发出的请求被上游掐断
  if (/ECONNRESET|ECONNABORTED|EPIPE|socket reset|connection reset/i.test(`${name} ${code} ${msg}`)) {
    return { status: 502, signIn: "kept", type: "upstream_reset", retryAfter: 5,
      message: "Perch AI 连接在读取响应时被重置，请重试。" }
  }
  return { status: 503, signIn: "kept", type: "network_error", retryAfter: 5,
    message: `连不上 Perch AI：${stripHtml(msg) || "网络或代理异常"}` }
}

/** OpenAI 形状错误体；retry_after 同时进 body（宿主要读）与响应头（其它消费方要读） */
export function errorBody({ type, message, retryAfter, code = "", modelLevel = false }) {
  const body = { error: { message: String(message ?? "error"), type: type ?? "error", code: String(code ?? ""), param: null } }
  const secs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.round(retryAfter) : 0
  if (secs) { body.error.retry_after = secs; body.retry_after = secs }
  if (modelLevel) body.error.model_level = true
  return body
}

export function errorResponse(spec, headers = {}) {
  const secs = Number.isFinite(spec.retryAfter) && spec.retryAfter > 0 ? Math.round(spec.retryAfter) : 0
  const out = {
    "content-type": "application/json; charset=utf-8",
    ...(secs ? { "retry-after": String(secs) } : {}),
    ...(spec.signIn ? { "x-magpie-sign-in": spec.signIn } : {}),
    ...headers,
  }
  return new Response(JSON.stringify(errorBody(spec)), { status: spec.status, headers: out })
}

export const _internal = {
  AUTH_CODES, MODEL_CODES, CREDIT_CODES, RATE_CODES, RISK_CODES,
  isAuthCode, isModelCode, isCreditCode, isRateCode, isRiskCode,
  sniffUpstream, retryAfterOf, stripHtml, scrubModelDetail, classifyUpstreamError, localErrorClassification, errorBody, errorResponse,
}
