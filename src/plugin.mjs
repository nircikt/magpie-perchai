// Perch AI provider hooks —— 装配层（协议细节在 protocol / errors / catalog / models）
//
// 修复清单对应 perchai-audit/AUDIT.md：
//   A1/A2 额度 used 百分比 + 缺失值不填 0        A3 200+JSON 错误信封与合法 JSON 分路
//   A4 CRLF/多行 data/EOF 尾块                  A5 空答案闸（不再 200 content:null）
//   A6 流式 usage 帧                            A7 生成 POST 不自动重发
//   A8 静态/动态模型形态分离 + id 归一           A12 超时与空闲看门狗
//   A13 取消穿透（cancel → abort + iterator.return） A14 握手前判错误，错误不伪装成功
//   A15 429 恒带 retry-after                     A16 GET /models 与无 body 请求
//   A17 工具 index 修正                          A21 options.fetch 注入点
// 另加：动态模型目录、额度缓存/单飞、卡片动作、同包只读工具、可选本地浏览器自动续登。

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { createCatalog } from "./catalog.mjs"
import {
  classifyUpstreamError, errorBody, errorResponse, isAuthCode, isCreditCode, isModelCode, isRateCode,
  localErrorClassification, stripHtml,
} from "./errors.mjs"
import {
  authHeaders, baseUrlOf, cleanSecret, fetchAccount, jsonResponse, linkAbort, readBounded, resolveFetch,
  verifyCredential,
} from "./http.mjs"
import { methods as loginMethods } from "./methods.mjs"
import { importFromBrowser, importFromPerchApp } from "./import.mjs"
import {
  ACCOUNT_PATH, DEFAULT_BASE, MODEL_CALL_PATH, PROVIDER, SDK,
  dynamicModels, resolveModel, staticModels,
} from "./models.mjs"
import {
  completionFromJson, createTranslator, isTerminalEvent, looksLikeSseText, readSse, reasoningTextOf,
} from "./protocol.mjs"

const DEFAULT_IDLE_MS = 90_000
const MAX_TOOL_RESULT = 8 * 1024
const SUCCESS_BODY_LIMIT = 32 * 1024 * 1024
const ACCOUNT_OK_TTL = 60_000
const ACCOUNT_FAIL_TTL = 5_000

// ═══ 小工具（HTTP 原语在 http.mjs，这里只剩本模块特有的） ═════════

function upstreamError(status, message) {
  return jsonResponse(errorBody({ type: "invalid_request", message }), status)
}

/** 业务码 → 语义状态（复用 errors.mjs 同一张码表，不另写一套正则） */
export function specFromBusiness({ message, code, modelId = "" }) {
  // Perch 有时把码只放在 error 字段里（{"ok":false,"error":"plan_model_blocked"}），
  // 没有 errorCode。snake_case 的短 token 就是码，不能当文案吞掉 —— 否则模型级/额度级错误
  // 全会退化成 502 upstream_error，宿主就无法按语义 fail-fast 或只搁置该模型。
  const rawCode = String(code ?? "").trim()
  const m = String(message ?? "").trim()
  const derived = rawCode || (/^[a-z][a-z0-9_]{3,48}$/.test(m) ? m : "")
  const c = derived
  const status = isAuthCode(c) ? 401
    : isModelCode(c) ? 403
      : isCreditCode(c) || isRateCode(c) ? 429
        : 502
  if (status === 502) {
    return { status: 502, signIn: "kept", type: "upstream_error", code: c,
      message: stripHtml(message) || "Perch AI 上游调用失败。" }
  }
  return classifyUpstreamError({ status, raw: JSON.stringify({ ok: false, error: message ?? "", errorCode: c }), modelId })
}

// ═══ 上游请求体 ═══════════════════════════════════════════════════

export function upstreamBody(body, options = {}) {
  const resolved = resolveModel(body?.model, baseUrlOf(options))
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (!messages.length) {
    const e = new Error("messages 不能为空（Perch AI 需要至少一条消息）")
    e.code = "BAD_REQUEST"
    throw e
  }
  for (const m of messages) {
    if (!m || typeof m !== "object" || typeof m.role !== "string") {
      const e = new Error("messages 里有不合法的条目（缺 role）")
      e.code = "BAD_REQUEST"
      throw e
    }
  }

  const request = {
    model: resolved.optionId,
    messages,
    ...(Array.isArray(body.tools) && body.tools.length ? { tools: body.tools } : {}),
    ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
    ...(body.response_format !== undefined ? { response_format: body.response_format } : {}),
    ...(typeof body.stream === "boolean" ? { stream: body.stream } : {}),
    ...(Number.isFinite(body.temperature) ? { temperature: body.temperature } : {}),
    ...(Number.isFinite(body.top_p) ? { top_p: body.top_p } : {}),
    ...(Number.isFinite(body.max_tokens) ? { max_tokens: body.max_tokens }
      : Number.isFinite(body.max_completion_tokens) ? { max_completion_tokens: body.max_completion_tokens } : {}),
  }

  return {
    request,
    lane: typeof options?.lane === "string" && options.lane ? options.lane : "chat",
    clientSurface: options?.clientSurface ?? "cli",
    // auto 走 Roost 自动路由，不能带 manualModelOptionId
    ...(resolved.isAuto ? {} : { manualModelOptionId: resolved.optionId }),
    ...(typeof body.reasoning_effort === "string" && body.reasoning_effort ? { effort: body.reasoning_effort } : {}),
    ...(options?.extraBody && typeof options.extraBody === "object" ? options.extraBody : {}),
  }
}

// ═══ 传输 ═════════════════════════════════════════════════════════

function sseHeaders() {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  }
}

export function completionToSse(completion, model) {
  const enc = []
  const choice = completion.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const push = (delta, finish = null) => enc.push(`data: ${JSON.stringify({
    id: completion.id,
    object: "chat.completion.chunk",
    created: completion.created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`)
  push({ role: "assistant" })
  if (message.content) push({ content: message.content })
  if (typeof message.reasoning_content === "string" && message.reasoning_content) {
    push({ reasoning_content: message.reasoning_content })
  }
  if (Array.isArray(message.tool_calls)) {
    message.tool_calls.forEach((tc, i) => push({ tool_calls: [{ index: i, ...tc }] }))
  }
  push({}, choice.finish_reason ?? "stop")
  if (completion.usage) {
    enc.push(`data: ${JSON.stringify({
      id: completion.id, object: "chat.completion.chunk", created: completion.created, model,
      choices: [], usage: completion.usage,
    })}\n\n`)
  }
  enc.push("data: [DONE]\n\n")
  return enc.join("")
}

const EMPTY_ANSWER = {
  status: 502,
  signIn: "kept",
  type: "empty_answer",
  message: "Perch AI 返回了空回答（上游没有产出正文、思考或工具调用）。",
}

/**
 * 一次模型调用。**生成请求只发一次**（A7）：网络/5xx 一律不自动重发，
 * 重发等于让用户为同一轮对话付两次钱。
 */
export async function callModel({ body, auth, options = {}, streaming, fetchImpl }) {
  const base = baseUrlOf(options)
  const model = resolveModel(body?.model, base).optionId
  const idleMs = Number.isFinite(options.idleMs) && options.idleMs > 0 ? options.idleMs : DEFAULT_IDLE_MS
  const doFetch = resolveFetch(fetchImpl)

  let payload
  try {
    payload = upstreamBody(body, options)
  } catch (err) {
    return upstreamError(400, err?.message ?? "请求参数不合法")
  }

  const ac = new AbortController()
  linkAbort(ac, body?.signal)

  let res
  try {
    res = await doFetch(`${base}${MODEL_CALL_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: streaming ? "text/event-stream" : "application/json",
        ...authHeaders(auth, options),
      },
      body: JSON.stringify(payload),
      signal: ac.signal,
    })
  } catch (err) {
    return errorResponse(localErrorClassification(err))
  }

  if (!res.ok) {
    const raw = await readBounded(res, { idleMs: 15_000 }).catch(() => "")
    // 只有 403/402 才值得读一次账号快照（套餐/额度态）；5xx 网络抖动时不多打一次站点
    const hint = res.status === 403 || res.status === 402
      ? await tierHintOf({ auth, options, fetchImpl })
      : null
    return errorResponse(classifyUpstreamError({
      status: res.status,
      raw,
      retryAfterHeader: res.headers.get("retry-after"),
      modelId: model,
      hint,
    }))
  }

  const contentType = String(res.headers.get("content-type") ?? "").toLowerCase()
  const headerSaysSse = contentType.includes("text/event-stream")

  // ── content-type 不可信：先读一次成功正文，按首行再判 SSE（AG3）
  if (!headerSaysSse) {
    let raw
    try {
      raw = await readBounded(res, { idleMs, limit: SUCCESS_BODY_LIMIT })
    } catch (err) {
      return errorResponse(localErrorClassification(err))
    }
    if (looksLikeSseText(raw)) {
      const replay = new Response(raw, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
      return handleSse({ res: replay, streaming, model, ac, idleMs })
    }
    // 上游回 JSON（含 200 业务错误信封）：按正文形状分路，绝不按请求标志
    let json = null
    try { json = raw ? JSON.parse(raw) : null } catch { json = null }
    const { errorEnvelope, completion } = completionFromJson(json, model)
    if (errorEnvelope) {
      return errorResponse(specFromBusiness({ message: errorEnvelope.error, code: errorEnvelope.errorCode, modelId: model }))
    }
    if (!completion) {
      return errorResponse({
        status: 502, signIn: "kept", type: "upstream_protocol",
        message: `Perch AI 返回了无法识别的响应（content-type=${contentType || "?"}）：${stripHtml(raw, 160) || "空正文"}`,
      })
    }
    const msg = completion.choices?.[0]?.message ?? {}
    const reasoning = reasoningTextOf(msg)
    if (!msg.content && !reasoning && !(Array.isArray(msg.tool_calls) && msg.tool_calls.length)) {
      return errorResponse(EMPTY_ANSWER)
    }
    if (!streaming) return jsonResponse(completion)
    return new Response(completionToSse(completion, model), { status: 200, headers: sseHeaders() })
  }

  return handleSse({ res, streaming, model, ac, idleMs })
}

/** SSE 出口：先握手判错误/空答案，再把同一迭代器交给响应流 */
async function handleSse({ res, streaming, model, ac, idleMs }) {
  // ── 非流式请求：把 SSE 折叠成一个 chat.completion
  if (!streaming) {
    const tr = createTranslator({ streaming: false, model })
    try {
      for await (const ev of readSse(res, { idleMs, signal: ac.signal })) {
        tr.push(ev)
        if (tr.error) break
      }
    } catch (err) {
      return errorResponse(localErrorClassification(err))
    }
    if (tr.error) return errorResponse(specFromBusiness({ message: tr.error, code: tr.errorCode, modelId: model }))
    if (!tr.produced) return errorResponse(EMPTY_ANSWER)
    return jsonResponse(tr.result())
  }

  // ── 流式：**先握手再交 Response**（A14）。错误与空回答在返回前判掉，
  //    这样 provider test / 网关拿到的是真实状态码，不会出现「200 + 空答案」假成功。
  const frames = []
  const tr = createTranslator({ streaming: true, model, enqueue: (t) => { frames.push(t) } })
  const it = readSse(res, { idleMs, signal: ac.signal })
  let head = null
  try {
    for (;;) {
      const step = await it.next()
      if (step.done) { head = { kind: tr.produced ? "stream" : "empty" }; break }
      tr.push(step.value)
      if (tr.error) { head = { kind: "error" }; break }
      if (frames.length) { head = { kind: "stream" }; break }
      if (isTerminalEvent(step.value) || tr.sawTerminal) {
        head = { kind: tr.produced ? "stream" : "empty" }
        break
      }
    }
  } catch (err) {
    try { await it.return?.() } catch {}
    return errorResponse(localErrorClassification(err))
  }

  if (head.kind === "error") {
    try { await it.return?.() } catch {}
    return errorResponse(specFromBusiness({ message: tr.error, code: tr.errorCode, modelId: model }))
  }
  if (head.kind === "empty") {
    try { await it.return?.() } catch {}
    return errorResponse(EMPTY_ANSWER)
  }

  const enc = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false
      const flush = () => {
        if (closed) return
        while (frames.length) {
          const t = frames.shift()
          try { controller.enqueue(enc.encode(t)) } catch { closed = true }
        }
      }
      const close = () => { if (!closed) { closed = true; try { controller.close() } catch {} } }
      flush()
      try {
        for (;;) {
          const step = await it.next()
          if (step.done) break
          tr.push(step.value)
          if (tr.error) {
            // 已开始输出：发显式错误帧并结束，**绝不**再补 stop/[DONE] 冒充成功
            tr.fail(tr.error)
            flush()
            close()
            return
          }
          flush()
          if (tr.sawTerminal) {
            tr.finish()
            flush()
            close()
            return
          }
        }
        if (tr.produced) {
          tr.finish()
          flush()
        } else {
          tr.fail("Perch AI 流在产出任何内容前结束")
          flush()
        }
        close()
      } catch (err) {
        const spec = localErrorClassification(err)
        try { tr.fail(spec.message) } catch {}
        flush()
        close()
      }
    },
    cancel() {
      // 下游弃读：中止上游 fetch 并结束解析器，别让上游继续跑
      try { ac.abort() } catch {}
      void it.return?.().catch?.(() => {})
    },
  })

  return new Response(stream, { status: 200, headers: sseHeaders() })
}

// ═══ 账号与额度 ═══════════════════════════════════════════════════

const asNum = (...vals) => {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v
    if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
  }
  return undefined
}

/** 0–100 百分比；两侧都有限才给（A1）。给不出就返回 undefined —— 绝不填 0 */
export function percentOf(amount, cap) {
  if (!Number.isFinite(amount) || !Number.isFinite(cap) || cap <= 0) return undefined
  return Math.max(0, Math.min(100, Math.round((amount / cap) * 10000) / 100))
}

function resetOf(...vals) {
  for (const v of vals) {
    // 秒级 epoch（<1e11）转毫秒，避免宿主把秒当毫秒落到 1970 年
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v
    if (typeof v === "string" && v.trim()) {
      const t = Date.parse(v)
      if (Number.isFinite(t)) return v
    }
  }
  return undefined
}

/**
 * 额度卡片。铁律（宿主契约 + §P4.3）：
 *   · used 是百分比，给了就必须是百分比；给不出就省略（宿主转 null = 没说，不参与路由）
 *   · 绝不填 0（0 = 一点没用，会把耗尽账号排到队首）
 *   · 单位跟厂商字段一致：*Usd → USD，*Pt → PT
 */
export function buildUsage(account, options = {}) {
  const session = account?.session ?? {}
  const meter = account?.usageMeter ?? {}
  const tierPending = account?.tierSelectionRequired === true
    || session.tierSelectionRequired === true
    || session.planCode === null
  const planBase = session.planName || session.planCode || "Perch AI"
  const plan = tierPending ? `${planBase}（未选套餐）` : planBase
  const windows = []

  for (const [key, label] of [["roostRolling", "Roost"], ["manualRolling", "Manual"]]) {
    const r = meter?.[key]
    if (!r || typeof r !== "object" || r.enabled === false) continue
    // 厂商可能报美元（*Usd）或积分（*Pt），也可能直接给百分比（usedPct）。
    // 三种来源都要支持，单位跟字段走，绝不填 0。
    const variants = [
      {
        unit: "USD",
        amount: { "5h": ["window5hUsd", "window_5h_usd"], "7d": ["window7dUsd", "window_7d_usd"] },
        cap: { "5h": ["window5hCapUsd", "window_5h_cap_usd"], "7d": ["window7dCapUsd", "window_7d_cap_usd"] },
        used: { "5h": ["window5hUsedPct", "window_5h_used_pct", "window5hUsagePercent", "window_5h_usage_percent"], "7d": ["window7dUsedPct", "window_7d_used_pct", "window7dUsagePercent", "window_7d_usage_percent"] },
      },
      {
        unit: "PT",
        amount: { "5h": ["window5hPt", "window_5h_pt"], "7d": ["window7dPt", "window_7d_pt"] },
        cap: { "5h": ["window5hCapPt", "window_5h_cap_pt"], "7d": ["window7dCapPt", "window_7d_cap_pt"] },
        used: { "5h": ["window5hUsedPctPt", "window_5h_used_pct_pt", "window5hPercentPt", "window_5h_percent_pt"], "7d": ["window7dUsedPctPt", "window_7d_used_pct_pt", "window7dPercentPt", "window_7d_percent_pt"] },
      },
    ]
    for (const tag of ["5h", "7d"]) {
      const span = tag === "5h" ? 18000 : 604800
      const resetKeys = tag === "5h"
        ? ["window5hNextFreedAt", "window_5h_next_freed_at"]
        : ["window7dNextFreedAt", "window_7d_next_freed_at"]
      const chosen = variants.find((v) => {
        const amount = asNum(...v.amount[tag].map((k) => r[k]))
        const cap = asNum(...v.cap[tag].map((k) => r[k]))
        const used = asNum(...v.used[tag].map((k) => r[k]))
        // 按完整度择优：直接百分比 > amount+cap 成对 > 单边；避免残留 USD cap 盖掉真实 PT 用量
        if (Number.isFinite(used)) return true
        return Number.isFinite(amount) && Number.isFinite(cap)
      })
      const partial = !chosen ? variants.find((v) => {
        const amount = asNum(...v.amount[tag].map((k) => r[k]))
        const cap = asNum(...v.cap[tag].map((k) => r[k]))
        return Number.isFinite(amount) || Number.isFinite(cap)
      }) : null
      const active = chosen ?? partial
      if (!active) continue
      const amount = asNum(...active.amount[tag].map((k) => r[k]))
      const cap = asNum(...active.cap[tag].map((k) => r[k]))
      const directPct = asNum(...active.used[tag].map((k) => r[k]))
      const used = directPct !== undefined
        ? Math.max(0, Math.min(100, Math.round(directPct * 100) / 100))
        : percentOf(amount, cap)
      const reset = resetOf(...resetKeys.map((k) => r[k]))
      windows.push({
        name: `${label} · ${tag}`,
        ...(used !== undefined ? { used } : { display: "额度未知" }),
        ...(Number.isFinite(amount) ? { amount } : {}),
        ...(Number.isFinite(cap) ? { limit: cap } : {}),
        unit: active.unit,
        span,
        ...(reset !== undefined ? { resetsAt: reset } : {}),
        ...(used === undefined ? { aside: true } : {}),
      })
    }
  }

  const manualUsed = asNum(meter.monthlyManualPt, meter.monthly_manual_pt)
  const manualPct = asNum(meter.monthlyManualUsedPct, meter.monthly_manual_used_pct)
  if (Number.isFinite(manualUsed) || Number.isFinite(manualPct)) {
    const cap = asNum(
      meter.monthlyManualCapPt, meter.monthly_manual_cap_pt, meter.manualMonthlyCapPt,
      options?.manualMonthlyPt,
    )
    const directPct = manualPct
    const hasAmount = Number.isFinite(manualUsed)
    const used = directPct !== undefined
      ? Math.max(0, Math.min(100, Math.round(directPct * 100) / 100))
      : percentOf(manualUsed, cap)
    windows.push({
      name: "Manual · month",
      ...(used !== undefined ? { used } : { display: hasAmount ? `${Math.round(manualUsed)} PT（上限未知）` : "额度未知" }),
      ...(hasAmount ? { amount: Math.max(0, Math.round(manualUsed)) } : {}),
      ...(Number.isFinite(cap) && cap > 0 ? { limit: Math.round(cap) } : {}),
      unit: "PT",
      span: 2592000,
      ...(used === undefined ? { aside: true } : {}),
    })
  }

  const credits = asNum(account?.creditBalancePt, account?.credit_balance_pt)
  const out = { plan, windows }
  const email = typeof account?.profile?.email === "string" && account.profile.email
    ? account.profile.email
    : typeof session.email === "string" && session.email ? session.email : ""
  if (email) out.user = email
  if (Number.isFinite(credits) && credits > 0) out.balance = `${Math.round(credits)} PT`
  return out
}

// 账号缓存按实例隔离（不同注入 fetch / extraHeaders 不互相命中）；
// 实例内多 hook 共享，resetUsageCache() 清理当前实例（skill V5/V6）。
const accountCache = new Map()
const accountInflight = new Map()

/**
 * 只读账号快照：用于把 403 not_authorized 翻译成"没选套餐"。
 * 走的是 60s 的账号缓存（同一轮里多次失败不会重复打站点）；错误路径上多这一次 GET
 * 换来的是能直接指出该点哪个按钮，而不是让用户去猜"权限/模型/代理"。
 */
async function tierHintOf({ auth, options, fetchImpl }) {
  try {
    const acc = await accountOf({ auth, options, fetchImpl })
    const data = acc?.data ?? null
    if (!data) return null
    return {
      tierSelectionRequired: data?.session?.tierSelectionRequired === true,
      planCode: data?.session?.planCode ?? null,
      entitlements: Array.isArray(data?.session?.entitlements) ? data.session.entitlements.length : null,
    }
  } catch {
    return null
  }
}

function accountKeyOf(auth, options) {
  const mode = auth?.metadata?.authMode === "cookie" ? "cookie" : "bearer"
  const raw = `${baseUrlOf(options)}|${mode}|${String(auth?.key ?? auth?.access ?? "")}`
  // 缓存键用哈希：两个同长度、首尾相似的凭据不会串号
  return createHash("sha256").update(raw).digest("hex")
}

export function accountOf({ auth, options = {}, fetchImpl, force = false }) {
  const key = accountKeyOf(auth, options)
  const hit = accountCache.get(key)
  const now = Date.now()
  if (!force && hit && now - hit.at < (hit.ok ? ACCOUNT_OK_TTL : ACCOUNT_FAIL_TTL)) {
    return Promise.resolve({ ...hit.value, cached: true })
  }
  if (!force && accountInflight.has(key)) return accountInflight.get(key).catch(() => ({ ok: false, status: 0, data: null }))
  const job = (async () => {
    let value
    try {
      value = await fetchAccount({ auth, options, fetchImpl })
    } catch (err) {
      value = { ok: false, status: 0, data: null, error: localErrorClassification(err) }
    }
    accountCache.set(key, { at: Date.now(), ok: value.ok === true, value })
    return value
  })()
  accountInflight.set(key, job)
  return job.finally(() => { if (accountInflight.get(key) === job) accountInflight.delete(key) })
}

export function resetUsageCache() {
  accountCache.clear()
  accountInflight.clear()
}

// ═══ 工具（同包只读工具，不另建包） ═══════════════════════════════

/** 从宿主给的目录读本插件自己的登录态（plugin-auth.json），绝不打印内容 */
export function readAuthRecords(directory) {
  if (!directory || typeof directory !== "string") return []
  for (const name of ["plugin-auth.json"]) {
    try {
      const json = JSON.parse(readFileSync(`${directory}/${name}`, "utf8"))
      const scoped = json?.[PROVIDER] ?? json?.providers?.[PROVIDER] ?? json?.auth?.[PROVIDER]
      if (Array.isArray(scoped)) return scoped.filter((x) => x && typeof x === "object")
      if (scoped && typeof scoped === "object") return [scoped]
      if (Array.isArray(json)) return json.filter((x) => (x?.provider ?? x?.providerId) === PROVIDER)
      if (json && typeof json === "object" && (json.key || json.access)) return [json]
      return []
    } catch { /* 下一候选 */ }
  }
  return []
}

export function pickRecord(records, wanted) {
  if (!Array.isArray(records) || !records.length) return null
  if (!wanted) return records[0]
  const w = String(wanted).trim().toLowerCase()
  return records.find((r) => {
    const id = String(r?.accountId ?? r?.metadata?.accountId ?? r?.email ?? r?.metadata?.email ?? "").toLowerCase()
    return id && (id === w || id.includes(w))
  }) ?? null
}

function recordAuth(rec) {
  const metadata = rec?.metadata && typeof rec.metadata === "object" ? { ...rec.metadata } : {}
  const key = rec?.key ?? rec?.access
  if (key) metadata.authMode ??= rec?.authMode ?? "cookie"
  return { key, access: rec?.access, metadata }
}

function toolResult(obj) {
  const json = JSON.stringify(obj)
  if (json.length <= MAX_TOOL_RESULT) return obj
  return { ...obj, truncated: true, note: "结果过大已截断，请缩小查询范围" }
}

const ACCOUNT_TOOL_ARGS = {
  type: "object",
  properties: {
    account: { type: "string", description: "账号标识（邮箱或 accountId 片段）；留空用第一个账号" },
  },
  additionalProperties: false,
}

const MODELS_TOOL_ARGS = {
  type: "object",
  properties: {
    freeOnly: { type: "boolean", description: "只看免费档（Starter 可用）模型" },
    live: { type: "boolean", description: "是否同时拉取站点动态目录（默认 true）" },
  },
  additionalProperties: false,
}

// ═══ 插件工厂 ═════════════════════════════════════════════════════

export const PerchAIAuthPlugin = async (input = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : (...args) => globalThis.fetch(...args)
  const catalog = createCatalog({
    fetchImpl,
    baseUrlOf: () => baseUrlOf(options),
    headersOf: (auth) => authHeaders(auth, options),
    ttlMs: Number.isFinite(options?.catalogTtlMs) && options.catalogTtlMs > 0 ? options.catalogTtlMs : undefined,
    logger: (msg) => console.log(msg),
  })
  const cardActions = input?.magpie?.cardActions === true

  const auth = {
    provider: PROVIDER,
    methods: [...loginMethods(input, options)],
    maxConcurrency: Number.isFinite(options?.maxConcurrency)
      ? Math.max(1, Math.min(1000, Math.round(options.maxConcurrency)))
      : 1,

    async loader(getAuth) {
      const cred = await getAuth()
      const baseUrl = baseUrlOf(options)

      const handleRequest = async (requestInput, init = {}) => {
        const url = typeof requestInput === "string" ? requestInput : String(requestInput?.url ?? "")
        const path = (() => { try { return new URL(url).pathname } catch { return "" } })()
        const method = String(init?.method ?? (requestInput?.method ?? "POST")).toUpperCase()

        // 宿主偶尔会问目录：给静态+动态合并结果，别 400
        if (method === "GET" && /\/models\/?$/.test(path)) {
          const base = dynamicModels({ baseUrl })
          let live = null
          try { live = await catalog.load(cred) } catch { live = null }
          return jsonResponse({ object: "list", data: Object.entries(catalog.merge(base, live?.models, { baseUrl })).map(([id, m]) => ({
            id,
            object: "model",
            created: 0,
            owned_by: PROVIDER,
            name: m?.name ?? id,
            api: m?.api ?? { id },
          })) })
        }
        if (!/\/chat\/completions\/?$/.test(path)) {
          return upstreamError(404, `Perch AI 插件只实现了 /chat/completions（收到 ${method} ${path || url}）`)
        }

        let body
        if (typeof init?.body === "string" && init.body) {
          try { body = JSON.parse(init.body) } catch { return upstreamError(400, "请求体不是合法 JSON") }
        } else if (init?.body && (init.body instanceof Uint8Array || ArrayBuffer.isView(init.body))) {
          try { body = JSON.parse(new TextDecoder().decode(init.body)) } catch { return upstreamError(400, "请求体不是合法 JSON") }
        } else {
          return upstreamError(400, "请求体为空")
        }

        // OpenAI 语义：stream 缺省是 false，不能按「非 false 即 true」处理
        const streaming = body?.stream === true || body?.stream === "true" || body?.stream === 1
        if (init?.signal) body.signal = init.signal
        return callModel({ body, auth: cred, options, streaming, fetchImpl })
      }

      return {
        baseURL: `${baseUrl}/v1`,
        headers: authHeaders(cred, options),
        async fetch(requestInput, init = {}) {
          // AU1/AU2：上游 RST、读取 body 异常都是 promise 拒绝，不是 Response；
          // 最外层必须兜住，否则冒到宿主会让 Bun 的 plugin host 直接退出。
          try {
            return await handleRequest(requestInput, init)
          } catch (err) {
            return errorResponse(localErrorClassification(err))
          }
        },
      }
    },

    async usage(getAuth, _provider, ctx = {}) {
      const cred = await getAuth()
      const force = ctx?.asked === true || ctx?.printOnly === true
      const account = await accountOf({ auth: cred, options, fetchImpl, force })
      if (!account.ok) {
        if (account.status === 401) {
          return { error: "Perch AI 会话已失效，请在 magpie 里重新登录。", windows: [], signIn: "expired" }
        }
        if (account.status === 403 || account.status === 404) {
          return { error: "Perch AI 拒绝读取账号信息（套餐或权限限制）。", windows: [], signIn: "kept" }
        }
        const msg = account.error?.message ?? `Perch AI answered ${account.status}`
        return { error: stripHtml(msg), windows: [], signIn: "kept" }
      }
      const data = account.data
      if (!data || typeof data !== "object" || data.ok === false) {
        return { error: `Perch AI 账号接口返回异常：${stripHtml(data?.error ?? "空载荷")}`, windows: [], signIn: "kept" }
      }
      return buildUsage(data, options)
    },

    /**
     * 会话续期：Perch 的网页会话没有公开的 refresh 端点（/auth/v1/token 在本站 404），
     * 所以**不伪造** refresh 协议。这里只做「从本机已登录的浏览器/客户端重新导入」，
     * 且仅在 options.autoRelogin === true 时启用（默认关闭，行为与手动重登一致）。
     */
    async refresh(current) {
      if (options?.autoRelogin !== true) return undefined
      if (current?.metadata?.authMode !== "cookie") return undefined
      const verify = (secret, authMode) => verifyCredential(secret, authMode, options, fetchImpl)
      let found = null
      try { found = await importFromBrowser(verify) } catch { found = null }
      if (!found) {
        try { found = await importFromPerchApp(verify) } catch { found = null }
      }
      if (!found?.cookie) {
        // 非终局：保留旧凭据，让宿主下次再试（30s 后），绝不标 expired
        throw new Error("本机没有可复用的 Perch 登录态，等待手动重新登录")
      }
      return {
        key: found.cookie,
        metadata: { authMode: "cookie", email: found.email, plan: found.plan, importedAt: Date.now(), source: found.label ?? found.source },
      }
    },

    ...(cardActions ? {
      actions: [
        { id: "recheck", label: "重新读取账号状态" },
        { id: "models", label: "刷新模型目录" },
      ],
      async action(getAuth, _provider, { id } = {}) {
        const cred = await getAuth()
        if (id === "recheck") {
          accountCache.clear()
          const account = await accountOf({ auth: cred, options, fetchImpl, force: true })
          if (!account.ok) return { message: `读取失败：HTTP ${account.status || "网络异常"}` }
          const u = buildUsage(account.data ?? {}, options)
          const parts = [`套餐 ${u.plan}`]
          for (const w of u.windows ?? []) {
            if (Number.isFinite(w.used)) parts.push(`${w.name} ${w.used}%`)
            else if (w.amount !== undefined) parts.push(`${w.name} 已用 ${w.amount}${w.unit ?? ""}`)
          }
          if (u.balance) parts.push(`余额 ${u.balance}`)
          return { message: parts.join(" · ") }
        }
        if (id === "models") {
          catalog.invalidate(cred)
          const live = await catalog.load(cred, { force: true })
          if (!live?.models) return { message: "站点目录这次没读到，已回退静态表（稍后自动重试）" }
          return { message: `已刷新：站点目录 ${Object.keys(live.models).length} 个模型` }
        }
        return { message: "未知操作" }
      },
    } : {}),
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "Perch AI",
        npm: SDK,
        api: `${baseUrlOf(options)}/v1`,
        models: staticModels(),
      }
    },

    auth,

    provider: {
      id: PROVIDER,
      async models(provider, { auth: cred } = {}) {
        const base = dynamicModels({ baseUrl: baseUrlOf(options) })
        const configModels = provider?.models && typeof provider.models === "object" ? provider.models : {}
        if (!cred?.key && !cred?.access) return { ...configModels, ...base }
        try {
          const live = await catalog.load(cred)
          const merged = catalog.merge(base, live?.models, { baseUrl: baseUrlOf(options) })
          const out = { ...configModels, ...merged }
          if (live?.fellBack) out[Symbol.for("magpie.fellBack")] = true
          return out
        } catch {
          const out = { ...configModels, ...base }
          out[Symbol.for("magpie.fellBack")] = true
          return out
        }
      },
    },

    tool: {
      perchai_account: {
        name: "Perch 账号与额度",
        description: "读取 Perch AI 账号的套餐、滚动额度百分比、手工额度与积分余额（只读）。",
        args: ACCOUNT_TOOL_ARGS,
        async execute(toolArgs = {}, ctx = {}) {
          const records = readAuthRecords(ctx.directory)
          const rec = pickRecord(records, toolArgs.account)
          if (!rec) return toolResult({ ok: false, error: "没有找到已保存的 Perch 登录态，请先在 magpie 里登录 perchai。" })
          const cred = recordAuth(rec)
          const account = await accountOf({ auth: cred, options, fetchImpl, force: true })
          if (!account.ok) {
            return toolResult({ ok: false, status: account.status, error: account.status === 401 ? "会话已失效，需要重新登录" : "账号接口读取失败" })
          }
          const u = buildUsage(account.data ?? {}, options)
          return toolResult({
            ok: true,
            plan: u.plan,
            user: u.user,
            balance: u.balance,
            windows: (u.windows ?? []).map((w) => ({
              name: w.name,
              usedPercent: Number.isFinite(w.used) ? w.used : null,
              amount: w.amount ?? null,
              limit: w.limit ?? null,
              unit: w.unit ?? null,
              resetsAt: w.resetsAt ?? null,
            })),
            tierSelectionRequired: account.data?.session?.tierSelectionRequired === true
              || account.data?.session?.planCode === null,
          })
        },
      },
      perchai_models: {
        name: "Perch 模型目录",
        description: "列出可用的 Perch 模型（静态表 ∪ 站点动态目录），标出免费档与上游 optionId。",
        args: MODELS_TOOL_ARGS,
        async execute(toolArgs = {}, ctx = {}) {
          const records = readAuthRecords(ctx.directory)
          const rec = pickRecord(records, toolArgs.account)
          const cred = rec ? recordAuth(rec) : null
          const base = dynamicModels({ baseUrl: baseUrlOf(options) })
          let live = null
          if (toolArgs.live !== false && cred) {
            try { live = await catalog.load(cred) } catch { live = null }
          }
          const merged = catalog.merge(base, live?.models, { baseUrl: baseUrlOf(options) })
          const list = Object.entries(merged)
            .map(([key, m]) => ({
              key,
              upstreamId: m?.api?.id ?? key,
              name: m?.name ?? key,
              free: m?.free === true,
              tools: m?.toolcall === true,
              context: m?.limit?.context ?? null,
            }))
            .filter((m) => (toolArgs.freeOnly === true ? m.free : true))
          return toolResult({ ok: true, live: !!live?.models, count: list.length, models: list })
        },
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  DEFAULT_BASE,
  MODEL_CALL_PATH,
  ACCOUNT_PATH,
  baseUrlOf,
  authHeaders,
  cleanSecret,
  upstreamBody,
  callModel,
  buildUsage,
  percentOf,
  specFromBusiness,
  jsonResponse,
  readBounded,
  fetchAccount,
  accountOf,
  resetUsageCache,
  readAuthRecords,
  pickRecord,
  completionToSse,
}
