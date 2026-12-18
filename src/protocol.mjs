// SSE 读取与 Chat Completions 翻译 —— 纯逻辑，无 I/O 副作用，测试直接 import。
//
// 0.1.0 实测缺陷（perchai-audit/AUDIT.md A 章）与本文档的对应修复点：
//   A4  只认 "\n\n" → 增量 CR/LF 状态机，兼容 LF / CRLF / 裸 CR，跨 chunk 不拆 CRLF
//   A4  只看块内第一行 data: → 多行 data 按 SSE 规范用 \n 拼接
//   A4  JSON.parse 失败静默丢帧 → 保留 raw，交 eventErrorOf 判错误，绝不静默当无事件
//   —   无空闲看门狗 → idleMs（默认 90s）超时取消 reader 并给可分类错误
//   —   交回调用方后不 cancel → signal 触发即 cancel，readSse finally 必定 cancel+releaseLock
//   A5  空流算成功 → 暴露 produced（正文/思考/工具任一），由调用方做空答案闸
//   A6  流式不产出 usage → finish() 在 [DONE] 前补 {choices:[],usage} 帧
//   A17 工具 index 错用槽位 → choices[].index 恒 0，tool_calls[].index 才是工具序号
//   —   1 MiB 未终止事件护栏放循环顶部（任何 continue 之前），防上游超长单行无限膨胀

const CARRY_LIMIT = 1 << 20
export const DEFAULT_IDLE_MS = 90_000

export function abortError(message = "Perch AI 请求已取消") {
  const e = new Error(message)
  e.name = "AbortError"
  e.code = "ABORT"
  return e
}

/** 解析一个 SSE 事件块；坏 JSON 保留 raw 但不伪造 data */
export function parseEventBlock(block) {
  const dataLines = []
  let eventName = ""
  for (const line of String(block).split("\n")) {
    if (!line || line.startsWith(":")) continue
    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "data") dataLines.push(value)
    else if (field === "event") eventName = value.trim()
  }
  const raw = dataLines.join("\n")
  if (!raw || raw === "[DONE]") return { event: eventName, data: undefined, raw }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return { event: eventName, data: undefined, raw }
    return { event: eventName, data: parsed, raw }
  } catch {
    return { event: eventName, data: undefined, raw }
  }
}

/**
 * content-type 不可信时按正文首行判 SSE（skill AG3）：
 * 上游把事件流标成 text/plain / application/json 时仍要走 SSE 解析。
 */
export function looksLikeSseText(text) {
  const s = String(text ?? "").replace(/^\uFEFF/, "")
  for (const line of s.split(/\r\n|\r|\n/).slice(0, 24)) {
    const t = line.trim()
    if (!t) continue
    return /^(?:data|event|id|retry):/.test(t) || t.startsWith(":")
  }
  return false
}

/**
 * Response.body → 事件对象异步生成器。
 * @param {Response} res
 * @param {{idleMs?:number, signal?:AbortSignal|null}} [opt]
 */
export async function* readSse(res, { idleMs = DEFAULT_IDLE_MS, signal = null } = {}) {
  const reader = res.body?.getReader?.()
  if (!reader) return
  const decoder = new TextDecoder("utf-8")
  let raw = ""
  const idle = Number.isFinite(idleMs) && idleMs > 0

  const onAbort = () => { void reader.cancel().catch?.(() => {}) }
  if (signal) {
    if (signal.aborted) {
      try { await reader.cancel() } catch {}
      throw abortError()
    }
    signal.addEventListener("abort", onAbort, { once: true })
  }

  const readOnce = async () => {
    if (!idle) return reader.read()
    let settled = false
    let timer = null
    const timeout = new Promise((resolve) => {
      // 看门狗计时器不能 unref：Node 22 下事件循环空转会让等待中的测试被判死
      // （skill V17）；raced 结束后必须 clearTimeout，防泄漏。
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        void reader.cancel().catch?.(() => {}) // 先取消上游，再让调用方看到超时
        resolve({ __idle: true })
      }, idleMs)
    })
    try {
      const raced = await Promise.race([reader.read().then((v) => { settled = true; return { v } }), timeout])
      if (raced.__idle) {
        const e = new Error(`Perch AI 流式响应超时（${Math.round(idleMs / 1000)}s 无数据）`)
        e.code = "IDLE_TIMEOUT"
        throw e
      }
      return raced.v
    } finally {
      settled = true
      if (timer) clearTimeout(timer)
    }
  }

  try {
    for (;;) {
      if (signal?.aborted) throw abortError()
      const { done, value } = await readOnce()
      if (done) break
      raw += decoder.decode(value, { stream: true })
      for (;;) {
        // 尾部单个 \r 可能是跨 chunk 的 CRLF 前半，先扣住
        const work = raw.endsWith("\r") ? raw.slice(0, -1) : raw
        const norm = work.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
        const cut = norm.indexOf("\n\n")
        if (cut < 0) {
          if (norm.length > CARRY_LIMIT) {
            const e = new Error("Perch AI 流式响应出现未终止的超大事件块")
            e.code = "SSE_OVERFLOW"
            throw e
          }
          raw = norm
          break
        }
        const block = norm.slice(0, cut)
        raw = norm.slice(cut + 2)
        const ev = parseEventBlock(block)
        if (ev.data !== undefined) yield withEventName(ev)
      }
    }
    // EOF 冲刷未终止尾块（上游省略结尾空行是常见实现差异）
    const tail = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
    if (tail) {
      const ev = parseEventBlock(/^(data|event|:)/.test(tail) ? tail : `data: ${tail}`)
      if (ev.data !== undefined) yield withEventName(ev)
    }
  } finally {
    if (signal) signal.removeEventListener?.("abort", onAbort)
    try { await reader.cancel() } catch {}
    try { reader.releaseLock?.() } catch {}
  }
}

/** SSE 的 event: 名也是类型来源；payload 自己没 type 时补上，绝不丢事件 */
function withEventName(ev) {
  const name = String(ev.event ?? "").trim()
  if (!name || name === "message") return ev.data
  if (ev.data && typeof ev.data === "object" && !ev.data.type) return { ...ev.data, type: name }
  return ev.data
}

const TERMINAL_TYPES = new Set(["done", "end", "message_end", "model_call_failed"])

export function isTerminalEvent(ev) {
  return !!ev && typeof ev === "object" && TERMINAL_TYPES.has(String(ev.type ?? ""))
}

/** error-first：先判错误帧，再判正文（choices:[] 这类 truthy 空壳不得给错误帧豁免） */
export function eventErrorOf(ev) {
  if (!ev || typeof ev !== "object") return null
  const type = String(ev.type ?? "")
  const code = typeof ev.errorCode === "string" ? ev.errorCode
    : typeof ev.error_code === "string" ? ev.error_code
      : typeof ev.code === "string" ? ev.code : ""
  const msgOf = () => {
    if (typeof ev.error === "string" && ev.error) return ev.error
    if (typeof ev.message === "string" && ev.message) return ev.message
    if (typeof ev.errorMsg === "string" && ev.errorMsg) return ev.errorMsg
    if (ev.error && typeof ev.error === "object" && typeof ev.error.message === "string") return ev.error.message
    return ""
  }
  if (type === "error" || type === "model_call_failed" || ev.ok === false) {
    return { message: msgOf() || `Perch AI ${type || "stream"} 失败`, code }
  }
  if (isAuthCodeLocal(code)) return { message: msgOf() || "Perch AI 会话被拒绝", code }
  return null
}

function isAuthCodeLocal(code) {
  const lc = String(code || "").trim().toLowerCase()
  return ["not_authenticated", "unauthorized", "invalid_token", "invalid_grant", "session_expired", "token_expired", "authentication_required"].includes(lc)
}

/** usage 归一：只认有限 number 或非空白数字串，绝不把 null/bool/[]/空白编造成 0 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return undefined
  const pick = (...keys) => {
    for (const k of keys) {
      const v = raw[k]
      if (typeof v === "number" && Number.isFinite(v)) return v
      if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
    }
    return null
  }
  const prompt = pick("prompt_tokens", "input_tokens", "promptTokens", "inputTokens")
  const completion = pick("completion_tokens", "output_tokens", "completionTokens", "outputTokens")
  const total = pick("total_tokens", "totalTokens")
  if (prompt === null && completion === null && total === null) return undefined
  // 缺失侧省略，不编造 0（skill O4/AF2）：只有 total 时只报 total。
  const out = {}
  if (prompt !== null) out.prompt_tokens = Math.max(0, prompt)
  if (completion !== null) out.completion_tokens = Math.max(0, completion)
  if (total !== null) out.total_tokens = Math.max(0, total)
  else if (prompt !== null && completion !== null) out.total_tokens = Math.max(0, prompt + completion)
  if (!Object.keys(out).length) return undefined
  const cached = pick("cached_tokens", "cachedTokens") ?? pick2(raw, "prompt_tokens_details", "details", "cached_tokens")
  if (cached !== null && cached !== undefined) out.prompt_tokens_details = { cached_tokens: Math.max(0, cached) }
  const reasoningTokens = pick2(raw, "completion_tokens_details", "details", "reasoning_tokens")
  if (reasoningTokens !== null && reasoningTokens !== undefined) out.completion_tokens_details = { reasoning_tokens: Math.max(0, reasoningTokens) }
  return out
}

/** 思考内容可能出现在 reasoning_content / reasoning / reasoning_details 数组里 */
export function reasoningTextOf(message) {
  if (!message || typeof message !== "object") return ""
  for (const key of ["reasoning_content", "reasoning", "reasoningContent"]) {
    const v = message[key]
    if (typeof v === "string" && v) return v
  }
  const details = message.reasoning_details
  if (Array.isArray(details)) {
    const parts = []
    for (const d of details) {
      if (typeof d === "string" && d) parts.push(d)
      else if (d && typeof d === "object") {
        for (const key of ["text", "content", "summary"]) {
          if (typeof d[key] === "string" && d[key]) { parts.push(d[key]); break }
        }
      }
    }
    return parts.join("")
  }
  return ""
}

function pick2(obj, nested, altNested, key) {
  for (const holder of [obj?.[nested], obj?.[altNested]]) {
    const v = holder?.[key]
    if (typeof v === "number" && Number.isFinite(v)) return v
    if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
  }
  return null
}

/**
 * Chat Completions 翻译器。
 * 流式顺序：role → content / reasoning_content / tool_calls → finish_reason → usage → [DONE]
 */
export function createTranslator({ streaming, model, enqueue = () => {}, now = Date.now } = {}) {
  const id = `chatcmpl-perch-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const created = Math.floor(now() / 1000)
  const tools = new Map()
  let roleSent = false
  let content = ""
  let reasoning = ""
  let usage
  let finishReason = null
  let error = null
  let errCode = ""
  let sawEvent = false
  let sawTerminal = false
  let finished = false

  const chunk = (delta, finish = null) => {
    if (!streaming) return
    enqueue(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`)
  }

  const ensureRole = () => { if (!roleSent) { chunk({ role: "assistant" }); roleSent = true } }

  const pushTool = (rec, delta) => {
    // choices[].index 恒 0；工具槽位只在 tool_calls[].index
    chunk({ tool_calls: [{ index: rec.index, ...delta }] })
  }

  const handleTools = (list) => {
    if (!Array.isArray(list)) return
    for (const tc of list) {
      if (!tc || typeof tc !== "object") continue
      const name = typeof tc.name === "string" ? tc.name
        : typeof tc.function?.name === "string" ? tc.function.name
          : typeof tc.toolName === "string" ? tc.toolName : ""
      const rawArgs = typeof tc.rawArgumentsText === "string" ? tc.rawArgumentsText
        : typeof tc.arguments === "string" ? tc.arguments
          : typeof tc.function?.arguments === "string" ? tc.function.arguments
          : typeof tc.input === "string" ? tc.input
            : tc.arguments !== undefined && tc.arguments !== null ? safeJson(tc.arguments) : ""
      const idOf = typeof tc.id === "string" && tc.id ? tc.id : `call_${tools.size + 1}`
      // 无 name 无参数的空壳（null / {} / {function:5}）不算工具调用，绝不伪造成功
      if (!name && !rawArgs) continue
      let rec = tools.get(idOf)
      if (!rec) {
        rec = { id: idOf, index: tools.size, name: "", text: "", nameSent: false }
        tools.set(idOf, rec)
      }
      const delta = {}
      if (!rec.nameSent && name) {
        delta.id = rec.id
        delta.type = "function"
        delta.function = { name, arguments: "" }
        rec.name = name
        rec.nameSent = true
      }
      const openAiDelta = typeof tc.function?.arguments === "string"
      if (rawArgs && (tc.delta === true || typeof tc.delta === "string" || typeof tc.deltaText === "string" || openAiDelta)) {
        // 明确的增量帧：直接追加，不套累计前缀判断
        const piece = typeof tc.delta === "string" ? tc.delta
          : typeof tc.deltaText === "string" ? tc.deltaText : rawArgs
        if (piece) {
          delta.function ??= {}
          delta.function.arguments = piece
          rec.text += piece
        }
      } else if (rawArgs && rawArgs.startsWith(rec.text)) {
        if (rawArgs.length > rec.text.length) {
          delta.function ??= {}
          delta.function.arguments = rawArgs.slice(rec.text.length)
          rec.text = rawArgs
        }
      } else if (rawArgs && !rec.text) {
        delta.function ??= {}
        delta.function.arguments = rawArgs
        rec.text = rawArgs
      }
      if (Object.keys(delta).length) pushTool(rec, delta)
      if (name && !delta.id) { /* 已有名字帧，增量参数已在上方发送 */ }
    }
  }

  const api = {
    push(ev) {
      if (!ev || typeof ev !== "object") return
      sawEvent = true
      const err = eventErrorOf(ev)
      if (err) { error = err.message; errCode = err.code; return }
      const type = String(ev.type ?? "")
      if (type === "answer_delta" && typeof ev.text === "string" && ev.text) {
        content += ev.text
        ensureRole()
        chunk({ content: ev.text })
        return
      }
      if (type === "reasoning_delta" && typeof ev.text === "string" && ev.text) {
        reasoning += ev.text
        ensureRole()
        chunk({ reasoning_content: ev.text })
        return
      }
      if ((type === "tool_call_delta" || type === "tool_use_end")) {
        ensureRole()
        handleTools(Array.isArray(ev.toolCalls) ? ev.toolCalls : ev.toolCall ? [ev.toolCall] : undefined)
        return
      }
      if (type === "stream_restart" || type === "continuation_seam" || type === "retrying") {
        // 上游重试/续接标记：正文不会重发，忽略即可（不再把重复文本折叠进答案）
        return
      }
      if (TERMINAL_TYPES.has(type)) {
        sawTerminal = true
        usage = normalizeUsage(ev.usage ?? ev.tokenUsage ?? ev.tokens) ?? usage
        if (typeof ev.text === "string" && ev.text && !content) {
          content = ev.text
          ensureRole()
          chunk({ content: ev.text })
        }
        if (Array.isArray(ev.toolCalls)) handleTools(ev.toolCalls)
        finishReason = tools.size ? "tool_calls"
          : typeof ev.finishReason === "string" && ev.finishReason ? ev.finishReason
            : typeof ev.finish_reason === "string" && ev.finish_reason ? ev.finish_reason : "stop"
        return
      }
      // 无 type 的兜底正文（形态漂移时不把产出判成 0）
      if (typeof ev.content === "string" && ev.content && !type) {
        content += ev.content
        ensureRole()
        chunk({ content: ev.content })
      }
    },
    /** 结束：补 finish_reason → usage 帧 → [DONE]；错误态由调用方决定是否调用 */
    finish({ usageFrame = true } = {}) {
      if (!streaming || finished) return
      finished = true
      if (finishReason === null) finishReason = tools.size ? "tool_calls" : "stop"
      chunk({}, finishReason)
      if (usageFrame && usage) {
        enqueue(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`)
      }
      enqueue("data: [DONE]\n\n")
    },
    /** 已开始流式输出后上游出错：发显式错误帧，绝不再补 stop/[DONE] 假成功 */
    fail(message) {
      if (!streaming || finished) return
      finished = true
      enqueue(`data: ${JSON.stringify({ error: { message: String(message), type: "upstream_error" } })}\n\n`)
    },
    result() {
      const message = {
        role: "assistant",
        content: content || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(tools.size ? {
          tool_calls: [...tools.values()].map((rec) => ({
            id: rec.id,
            type: "function",
            function: { name: rec.name || "tool", arguments: rec.text || "{}" },
          })),
        } : {}),
      }
      return {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message, finish_reason: finishReason ?? (tools.size ? "tool_calls" : "stop") }],
        ...(usage ? { usage } : {}),
      }
    },
    get error() { return error },
    get errorCode() { return errCode },
    get usage() { return usage },
    get sawEvent() { return sawEvent },
    get sawTerminal() { return sawTerminal },
    get produced() { return content.length > 0 || reasoning.length > 0 || tools.size > 0 },
    get contentLength() { return content.length },
    get toolCount() { return tools.size },
  }
  return api
}

/** 非 SSE 的 JSON 响应 → {completion} 或 {errorEnvelope} */
export function completionFromJson(json, model) {
  if (!json || typeof json !== "object") return { errorEnvelope: null, completion: null }
  const errorish = json.error !== undefined || json.ok === false || (json.success === false)
  const choices = Array.isArray(json.choices) ? json.choices : null
  if (choices && choices.length) {
    const first = choices[0] ?? {}
    const message = first.message && typeof first.message === "object" ? first.message : null
    const content = message ? message.content : (typeof first.text === "string" ? first.text : null)
    const reasoning = reasoningTextOf(message)
    return {
      errorEnvelope: message && (message.content || reasoning || message.tool_calls) ? null : errorish ? json : null,
      completion: {
        id: typeof json.id === "string" && json.id ? json.id : `chatcmpl-perch-${Math.random().toString(36).slice(2, 10)}`,
        object: "chat.completion",
        created: Number.isFinite(json.created) ? json.created : Math.floor(Date.now() / 1000),
        model: typeof json.model === "string" && json.model ? json.model : model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: content ?? null,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(Array.isArray(message?.tool_calls) ? { tool_calls: message.tool_calls } : {}),
          },
          finish_reason: typeof first.finish_reason === "string" && first.finish_reason ? first.finish_reason
            : Array.isArray(message?.tool_calls) && message.tool_calls.length ? "tool_calls" : "stop",
        }],
        ...(normalizeUsage(json.usage) ? { usage: normalizeUsage(json.usage) } : {}),
      },
    }
  }
  if (errorish) {
    const text = typeof json.error === "string" ? json.error
      : json.error && typeof json.error === "object" ? (json.error.message ?? "")
        : typeof json.message === "string" ? json.message : ""
    const code = json.errorCode ?? json.error_code ?? json.code ?? json.error?.code ?? ""
    return { errorEnvelope: { ...json, error: text || "Perch AI 返回了错误信封", errorCode: code }, completion: null }
  }
  return { errorEnvelope: null, completion: null }
}

function safeJson(v) {
  try { return JSON.stringify(v) } catch { return "" }
}

export const _internal = { parseEventBlock, isTerminalEvent, completionFromJson }
