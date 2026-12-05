// Perch AI provider hooks —— 模型表、反代 loader、用量、登录方式装配
// （登录方法在 methods.mjs：隔离浏览器登录 / 本机浏览器导入 / Perch 软件导入 / 手动粘贴）

import { methods as loginMethods } from "./methods.mjs"
const PROVIDER = "perchai"
const DEFAULT_BASE = "https://chat.perchai.app"
const MODEL_CALL_PATH = "/api/perch-terminal/model-call"
const ACCOUNT_PATH = "/api/perchai/account"

// 模型表: [key, 上游 manualModelOptionId, 显示名, context, output, tool_call, free]
// free=true 的条目 = 免费 Starter 账户可用(证据:前端 bundle 模块 515949 的
// FREE_MANUAL_MODEL_NAME_TO_OPTION_ID + 模块 895505 的 starter_model_blocked 白名单:
//   deepseek-flash-starter→openrouter-deepseek-deepseek-v4-1-flash-crusoe
//   glm-5.3-flash-starter  →openrouter-z-ai-glm-5-3-flash-crusoe
//   ernie-5.5-flash-starter→qianfan-ernie-5-5-flash-preview
//   白名单另含 wandb-qwen3-6-35b-a3b / bedrock-mantle-moonshotai-kimi-k2-5 /
//   bedrock-mantle-minimax-minimax-m2;auto 走 Roost Standard 额度)
const MODEL_SPECS = [
  ["auto", "auto", "Perch Auto (Roost) [free]", 200000, 32000, false, true],
  ["deepseek-v4.1-flash", "openrouter-deepseek-deepseek-v4-1-flash-crusoe", "DeepSeek V4.1 Flash [free]", 200000, 32000, true, true],
  ["glm-5.3-flash", "openrouter-z-ai-glm-5-3-flash-crusoe", "GLM-5.3 Flash [free]", 200000, 32000, true, true],
  ["ernie-5.5-flash", "qianfan-ernie-5-5-flash-preview", "ERNIE 5.5 Flash [free]", 128000, 8192, true, true],
  ["qwen3.8-flash", "wandb-qwen3-6-35b-a3b", "Qwen 3.8 Flash [free]", 128000, 8192, true, true],
  ["kimi-k2.5", "bedrock-mantle-moonshotai-kimi-k2-5", "Kimi K2.5 [free]", 200000, 32000, true, true],
  ["minimax-m2", "bedrock-mantle-minimax-minimax-m2", "MiniMax M2 [free]", 200000, 32000, true, true],
  ["gpt-5.5", "codex-oauth-gpt-5-5", "GPT-5.5 (Perch)", 200000, 32000, true, false],
  ["gpt-5.4", "codex-oauth-gpt-5-4", "GPT-5.4 (Perch)", 200000, 32000, true, false],
  ["gpt-5.4-mini", "codex-oauth-gpt-5-4-mini", "GPT-5.4 mini (Perch)", 200000, 32000, true, false],
  ["claude-sonnet-5.5", "anthropic-claude-sonnet-5-5", "Claude Sonnet 5.5 (Perch)", 200000, 32000, true, false],
  ["claude-opus-5.5", "anthropic-claude-opus-5-5", "Claude Opus 5.5 (Perch)", 200000, 32000, true, false],
  ["claude-haiku-5.5", "anthropic-claude-haiku-5-5", "Claude Haiku 5.5 (Perch)", 200000, 32000, true, false],
  ["gemini-4-argon", "gemini-gemini-4-argon", "Gemini 4 Argon (Perch)", 1000000, 32000, true, false],
  ["gemini-4-carbon", "gemini-gemini-4-carbon", "Gemini 4 Carbon (Perch)", 1000000, 32000, true, false],
  ["gemini-4-hydrogen", "gemini-gemini-4-hydrogen", "Gemini 4 Hydrogen (Perch)", 1000000, 32000, true, false],
  ["gemini-4-neon", "gemini-gemini-4-neon", "Gemini 4 Neon (Perch)", 1000000, 32000, true, false],
  ["gemini-3.8-flash", "gemini-gemini-3-8-flash", "Gemini 3.8 Flash (Perch)", 1000000, 32000, true, false],
  ["deepseek-v4.1-flash-1017", "openrouter-deepseek-deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash 1017 (Perch)", 200000, 32000, true, false],
  ["glm-5.3", "openrouter-z-ai-glm-5-3", "GLM-5.3 (Perch)", 200000, 32000, true, false],
  ["kimi-k3", "openrouter-moonshotai-kimi-k3", "Kimi K3 (Perch)", 200000, 32000, true, false],
  ["grok-4.6", "grok-oauth-grok-4-6", "Grok 4.6 (Perch)", 200000, 32000, true, false],
  ["promo-deepseek", "promo-deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash (Perch promo)", 131072, 8192, true, false],
]

function baseUrlOf(options) {
  const raw = options?.baseUrl ?? DEFAULT_BASE
  const value = String(raw).trim().replace(/\/+$/, "")
  return value || DEFAULT_BASE
}

function cleanSecret(value) {
  return String(value ?? "").trim().replace(/^(Cookie|Authorization)\s*:\s*/i, "").replace(/^Bearer\s+/i, "").trim()
}

function authHeaders(auth, options) {
  const mode = auth?.metadata?.authMode === "cookie" ? "cookie" : "bearer"
  const secret = cleanSecret(auth?.key ?? auth?.access)
  if (!secret) return {}
  const headers = mode === "cookie"
    ? { cookie: secret }
    : { authorization: `Bearer ${secret}` }
  if (options?.locale) headers["x-perch-locale"] = String(options.locale)
  for (const [k, v] of Object.entries(options?.extraHeaders ?? {})) {
    if (typeof v === "string" && v.trim()) headers[k.toLowerCase()] = v.trim()
  }
  return headers
}

function buildModels() {
  const models = {}
  for (const [key, id, name, context, output, tools, free] of MODEL_SPECS) {
    models[key] = {
      id,
      name,
      free: !!free, // magpie:套餐免费提供,不占额度
      limit: { context, output },
      tool_call: tools,
      capabilities: {
        reasoning: tools,
        toolcall: tools,
        attachment: false,
        input: { text: true, image: false },
      },
    }
  }
  return models
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  })
}

function signInHeader(status) {
  if (status === 401) return "expired"
  if (status === 403) return "kept"
  return undefined
}

async function fetchWithRetry(url, init, attempts = 3) {
  let last
  const total = Math.max(1, Number.isFinite(attempts) ? Math.floor(attempts) : 3)
  for (let i = 0; i < total; i += 1) {
    let res
    try {
      res = await fetch(url, init)
    } catch (err) {
      last = err
      if (i === total - 1 || init?.signal?.aborted) throw err
      await new Promise((resolve) => setTimeout(resolve, 600 * (i + 1)))
      continue
    }
    if (!(res.status === 502 || res.status === 503 || res.status === 504) || i === total - 1) return res
    try { await res.body?.cancel() } catch {}
    if (init?.signal?.aborted) return res
    await new Promise((resolve) => setTimeout(resolve, 700 * (i + 1)))
  }
  throw last instanceof Error ? last : new Error("Perch AI model call failed")
}

function upstreamBody(body, options) {
  const model = typeof body?.model === "string" && body.model ? body.model : "auto"
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (!messages.length) throw new Error("Missing messages.")

  const request = {
    model,
    messages,
    ...(Array.isArray(body.tools) && body.tools.length ? { tools: body.tools } : {}),
    ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
    ...(body.response_format !== undefined ? { response_format: body.response_format } : {}),
    ...(Number.isFinite(body.temperature) ? { temperature: body.temperature } : {}),
    ...(Number.isFinite(body.top_p) ? { top_p: body.top_p } : {}),
    ...(Number.isFinite(body.max_tokens) ? { max_tokens: body.max_tokens }
      : Number.isFinite(body.max_completion_tokens) ? { max_completion_tokens: body.max_completion_tokens } : {}),
  }

  return {
    request,
    lane: typeof options?.lane === "string" && options.lane ? options.lane : "chat",
    clientSurface: options?.clientSurface ?? "cli",
    ...(model !== "auto" ? { manualModelOptionId: model } : {}),
    ...(typeof body.reasoning_effort === "string" ? { effort: body.reasoning_effort } : {}),
    ...(Object.keys(options?.extraBody ?? {}).length ? options.extraBody : {}),
  }
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return undefined
  const prompt = Number(raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.inputTokens)
  const completion = Number(raw.completion_tokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.outputTokens)
  const total = Number(raw.total_tokens ?? raw.totalTokens)
  if (![prompt, completion, total].some((n) => Number.isFinite(n))) return undefined
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(total) ? total : (Number.isFinite(prompt) && Number.isFinite(completion) ? prompt + completion : 0),
  }
}

function toolCallFromRecord(rec) {
  return {
    id: rec.id,
    type: "function",
    function: { name: rec.name || "tool", arguments: rec.text || "{}" },
  }
}

function createTranslator({ streaming, model, enqueue }) {
  const id = `chatcmpl-perch-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)
  const tools = new Map()
  let roleSent = false
  let content = ""
  let reasoning = ""
  let usage
  let finishReason = null
  let error = null

  const chunk = (delta, finish = null, index = 0) => {
    if (!streaming) return
    enqueue(`data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index, delta, finish_reason: finish }],
    })}\n\n`)
  }

  const handleTools = (list) => {
    if (!Array.isArray(list)) return
    for (const tc of list) {
      if (!tc || typeof tc !== "object") continue
      const callId = typeof tc.id === "string" && tc.id ? tc.id : `call_${tools.size + 1}`
      let rec = tools.get(callId)
      if (!rec) {
        rec = { id: callId, index: tools.size, name: "", text: "", nameSent: false }
        tools.set(callId, rec)
      }
      const name = typeof tc.name === "string" ? tc.name : tc.function?.name
      const raw = typeof tc.rawArgumentsText === "string"
        ? tc.rawArgumentsText
        : typeof tc.arguments === "string"
          ? tc.arguments
          : tc.arguments !== undefined ? JSON.stringify(tc.arguments) : ""

      const delta = {}
      if (!rec.nameSent && name) {
        delta.id = callId
        delta.type = "function"
        delta.function = { name, arguments: "" }
        rec.name = name
        rec.nameSent = true
      }
      if (typeof raw === "string" && raw.length > rec.text.length) {
        delta.function ??= {}
        delta.function.arguments = raw.slice(rec.text.length)
        rec.text = raw
      }
      if (Object.keys(delta).length) {
        content ||= ""
        chunk({ tool_calls: [{ index: rec.index, ...delta }] }, null, rec.index)
      }
    }
  }

  return {
    push(ev) {
      if (!ev || typeof ev !== "object") return
      const type = ev.type
      if (type === "answer_delta" && typeof ev.text === "string") {
        content += ev.text
        if (!roleSent) { chunk({ role: "assistant" }); roleSent = true }
        chunk({ content: ev.text })
      } else if (type === "reasoning_delta" && typeof ev.text === "string") {
        reasoning += ev.text
        if (!roleSent) { chunk({ role: "assistant" }); roleSent = true }
        chunk({ reasoning_content: ev.text })
      } else if (type === "tool_call_delta" || type === "tool_use_end") {
        if (!roleSent) { chunk({ role: "assistant" }); roleSent = true }
        handleTools(ev.toolCalls)
      } else if (type === "done") {
        usage = normalizeUsage(ev.usage)
        if (ev.ok === false) {
          error = String(ev.error ?? "Perch AI model call failed")
          return
        }
        if (typeof ev.text === "string" && ev.text && !content) {
          content = ev.text
          if (!roleSent) { chunk({ role: "assistant" }); roleSent = true }
          chunk({ content: ev.text })
        }
        if (Array.isArray(ev.toolCalls)) handleTools(ev.toolCalls)
        finishReason = tools.size ? "tool_calls" : "stop"
      } else if (type === "error") {
        error = String(ev.message ?? "Perch AI stream error")
      }
    },
    finish() {
      if (!streaming) return
      chunk({}, finishReason ?? "stop")
      enqueue("data: [DONE]\n\n")
    },
    result() {
      const message = {
        role: "assistant",
        content: content || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(tools.size ? { tool_calls: [...tools.values()].map(toolCallFromRecord) } : {}),
      }
      return {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message, finish_reason: finishReason ?? (tools.size ? "tool_calls" : "stop") }],
        ...(usage ? { usage } : {}),
        ...(error ? { error } : {}),
      }
    },
    get error() { return error },
    get usage() { return usage },
  }
}

async function* parseSse(res) {
  const reader = res.body?.getReader?.()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let cut
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        const line = raw.split("\n").find((l) => l.startsWith("data:"))
        if (!line) continue
        const text = line.slice(5).trim()
        if (!text || text === "[DONE]") continue
        try {
          const ev = JSON.parse(text)
          if (ev && typeof ev === "object") yield ev
        } catch {}
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
    try { reader.releaseLock?.() } catch {}
  }
}

async function callModel({ body, auth, options, streaming }) {
  const base = baseUrlOf(options)
  const payload = upstreamBody(body, options)
  const headers = {
    "content-type": "application/json",
    accept: streaming ? "text/event-stream" : "application/json",
    ...authHeaders(auth, options),
  }
  const res = await fetchWithRetry(`${base}${MODEL_CALL_PATH}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: body?.signal,
  }, options?.retries ?? 3)

  if (!res.ok) {
    const text = await res.text().catch(() => "")
    const signIn = signInHeader(res.status)
    return jsonResponse(
      { error: text || `Perch AI answered ${res.status}`, status: res.status },
      res.status,
      signIn ? { "x-magpie-sign-in": signIn } : {},
    )
  }

  const model = typeof body?.model === "string" && body.model ? body.model : "auto"
  if (!streaming) {
    const translator = createTranslator({ streaming: false, model, enqueue: () => {} })
    for await (const ev of parseSse(res)) translator.push(ev)
    const result = translator.result()
    if (translator.error) return jsonResponse({ error: translator.error }, 502)
    return jsonResponse(result)
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      const enqueue = (text) => controller.enqueue(encoder.encode(text))
      const translator = createTranslator({ streaming: true, model, enqueue })
      try {
        for await (const ev of parseSse(res)) translator.push(ev)
        if (translator.error) enqueue(`data: ${JSON.stringify({ error: translator.error })}\n\n`)
        translator.finish()
      } catch (err) {
        enqueue(`data: ${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n\n`)
        translator.finish()
      } finally {
        try { controller.close() } catch {}
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  })
}

async function fetchAccount(auth, options) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await fetch(`${baseUrlOf(options)}${ACCOUNT_PATH}`, {
      method: "GET",
      headers: { accept: "application/json", ...authHeaders(auth, options) },
      signal: controller.signal,
    })
    const text = await res.text().catch(() => "")
    let data = {}
    try { data = text ? JSON.parse(text) : {} } catch {}
    return { ok: res.ok, status: res.status, data }
  } finally {
    clearTimeout(timer)
  }
}

function pt(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.round(n * 1000)) : undefined
}

function buildUsage(account, options) {
  const session = account?.session ?? {}
  const meter = account?.usageMeter ?? {}
  const plan = session.planName || session.planCode || "Perch AI"
  const windows = []
  const rolling = (key, name, span) => {
    const r = meter[key]
    if (!r || r.enabled === false) return
    const used = pt(r.window5hUsd ?? r.window_5h_usd)
    const limit = pt(r.window5hCapUsd ?? r.window_5h_cap_usd)
    if (used !== undefined || limit !== undefined) {
      windows.push({
        name: `${name} · 5h`,
        used: used ?? 0,
        limit: limit ?? 0,
        unit: "PT",
        resetsAt: r.window5hNextFreedAt ?? r.window_5h_next_freed_at ?? undefined,
        span: 18000,
      })
    }
    const used7 = pt(r.window7dUsd ?? r.window_7d_usd)
    const limit7 = pt(r.window7dCapUsd ?? r.window_7d_cap_usd)
    if (used7 !== undefined || limit7 !== undefined) {
      windows.push({
        name: `${name} · 7d`,
        used: used7 ?? 0,
        limit: limit7 ?? 0,
        unit: "PT",
        resetsAt: r.window7dNextFreedAt ?? r.window_7d_next_freed_at ?? undefined,
        span: 604800,
      })
    }
  }
  rolling("roostRolling", "Roost", 0)
  rolling("manualRolling", "Manual", 0)

  const manualUsed = Number(meter.monthlyManualPt)
  if (Number.isFinite(manualUsed)) {
    const fallback = session.planCode === "ultra" ? 225000 : 75000
    const limit = Number(options?.manualMonthlyPt ?? fallback)
    windows.push({
      name: "Manual · month",
      used: Math.max(0, Math.round(manualUsed)),
      limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      unit: "PT",
      span: 2592000,
    })
  }

  const credits = Number(account?.creditBalancePt)
  return {
    plan,
    user: account?.profile?.email ?? session.email ?? undefined,
    balance: Number.isFinite(credits) && credits > 0 ? `${Math.round(credits)} PT` : undefined,
    windows,
  }
}

export const PerchAIAuthPlugin = async (_input, options) => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: "Perch AI",
      npm: "@ai-sdk/openai-compatible",
      api: `${baseUrlOf(options)}/v1`,
      models: buildModels(),
    }
  },

  auth: {
    provider: PROVIDER,
    // 登录方式：浏览器登录 / 本机浏览器导入 / Perch 软件导入 / 手动粘贴 Cookie-Token
    methods: [...loginMethods(_input, options), {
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
          const check = await fetchAccount({
            key: secret,
            metadata: { authMode: mode },
          }, options).catch((err) => ({ ok: false, status: 0, data: { error: err?.message ?? String(err) } }))
          if (check.status === 401 || check.status === 403) {
            return { type: "failed", error: "Perch AI 拒绝了这次登录，请重新复制登录态或 token。" }
          }
          if (!check.ok) {
            return { type: "failed", error: `无法连接 Perch AI：${check.data?.error ?? `HTTP ${check.status}`}` }
          }
          const session = check.data?.session ?? {}
          const profile = check.data?.profile ?? {}
          return {
            type: "success",
            key: secret,
            metadata: {
              authMode: mode,
              accountId: profile.email ?? session.email ?? session.userId ?? undefined,
              email: profile.email ?? session.email ?? undefined,
              plan: session.planCode ?? undefined,
            },
          }
        },
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth()
      return {
        baseURL: `${baseUrlOf(options)}/v1`,
        headers: authHeaders(auth, options),
        async fetch(input, init) {
          let body = {}
          try {
            body = typeof init?.body === "string" ? JSON.parse(init.body) : JSON.parse(new TextDecoder().decode(init.body))
          } catch {
            return jsonResponse({ error: "Invalid JSON body" }, 400)
          }
          const streaming = body.stream !== false
          const signal = init?.signal
          if (signal) body.signal = signal
          return callModel({ body, auth, options, streaming })
        },
      }
    },
    async usage(getAuth) {
      const auth = await getAuth()
      const account = await fetchAccount(auth, options)
      if (!account.ok) {
        return {
          error: account.status === 401 ? "登录态已过期，请重新登录。" : `Perch AI answered ${account.status}`,
          windows: [],
          ...(account.status === 401 ? { signIn: "expired" } : {}),
        }
      }
      return buildUsage(account.data, options)
    },
  },

  provider: {
    id: PROVIDER,
    async models(provider) {
      return { ...provider.models, ...buildModels() }
    },
  },
})

// 测试与脚本引用（⚠ 入口只导出一个插件函数，内部对象单独导出）
export const _internal = {
  PROVIDER,
  DEFAULT_BASE,
  MODEL_CALL_PATH,
  ACCOUNT_PATH,
  MODEL_SPECS,
  baseUrlOf,
  authHeaders,
  cleanSecret,
  buildModels,
  upstreamBody,
  createTranslator,
  callModel,
  buildUsage,
  jsonResponse,
}
