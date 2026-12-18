// 模型表 —— 单一真源。静态（config）与动态（provider.models）两种形态必须分开生成：
//   config 静态：宿主只读 modalities / tool_call，且 <key>.id 就是上游 id
//   provider.models：宿主会把顶层 id 覆盖成 map 键，上游 id 必须放 api.id；
//                    能力位读 capabilities 五类布尔 + 顶层 toolcall（无下划线）
// 两者混用 = 上游收到展示名（0.1.0 缺陷 A8），所以这里各给一个 builder。

export const PROVIDER = "perchai"
export const DEFAULT_BASE = "https://chat.perchai.app"
export const MODEL_CALL_PATH = "/api/perch-terminal/model-call"
export const ACCOUNT_PATH = "/api/perchai/account"
export const CATALOG_PATH = "/api/perchai/models"
export const SDK = "@ai-sdk/openai-compatible"

const TEXT_ONLY = Object.freeze({ text: true, image: false, audio: false, video: false, pdf: false })

// [key, 上游 optionId, 显示名, context, output, tools, free]
// 证据来源：站点前端 bundle 模块 515949（FREE_MANUAL_MODEL_NAME_TO_OPTION_ID）
// + 模块 895505（starter_model_blocked 白名单）+ 模块 805526（optionId 字面量）。
// 2026-12-13 复核：3 条同名档位的上游 optionId 已漂移，此处已按当前 bundle 修正；
// 付费档是否仍可用需登录后逐 id 最小 chat 实测（动态目录会覆盖静态表）。
export const MODEL_SPECS = Object.freeze([
  ["auto", "auto", "Perch Auto (Roost) [free]", 200000, 32000, false, true],
  ["deepseek-v4.1-flash", "openrouter-deepseek-deepseek-v4-1-flash-crusoe", "DeepSeek V4.1 Flash [free]", 200000, 32000, true, true],
  ["glm-5.3-flash", "openrouter-z-ai-glm-5-3-flash-crusoe", "GLM-5.3 Flash [free]", 200000, 32000, true, true],
  ["ernie-5.5-flash", "qianfan-ernie-5-5-flash-preview", "ERNIE 5.5 Flash [free]", 128000, 8192, true, true],
  ["qwen3.8-flash", "wandb-qwen3-6-35b-a3b", "Qwen 3.8 Flash [free]", 128000, 8192, true, true],
  ["kimi-k2.5", "bedrock-mantle-moonshotai-kimi-k2-5", "Kimi K2.5 [free]", 200000, 32000, true, true],
  ["minimax-m2", "bedrock-mantle-minimax-minimax-m2", "MiniMax M2 [free]", 200000, 32000, true, true],
  ["gpt-5.5", "codex-oauth-gpt-5-5", "GPT-5.5 (Perch)", 200000, 32000, true, false],
  ["gpt-5.4", "codex-oauth-gpt-5-4", "GPT-5.4 (Perch, 旧档)", 200000, 32000, true, false],
  ["gpt-5.4-mini", "codex-oauth-gpt-5-4-mini", "GPT-5.4 mini (Perch, 旧档)", 200000, 32000, true, false],
  ["claude-sonnet-5.5", "anthropic-claude-sonnet-5-5", "Claude Sonnet 5.5 (Perch)", 200000, 32000, true, false],
  ["claude-opus-5.5", "anthropic-claude-opus-5-5", "Claude Opus 5.5 (Perch)", 200000, 32000, true, false],
  ["claude-haiku-5.5", "anthropic-claude-haiku-5-5", "Claude Haiku 5.5 (Perch)", 200000, 32000, true, false],
  ["gemini-4-argon", "gemini-gemini-4-argon", "Gemini 4 Argon (Perch)", 1000000, 32000, true, false],
  ["gemini-4-carbon", "gemini-gemini-4-carbon", "Gemini 4 Carbon (Perch)", 1000000, 32000, true, false],
  ["gemini-4-hydrogen", "gemini-gemini-4-hydrogen", "Gemini 4 Hydrogen (Perch)", 1000000, 32000, true, false],
  ["gemini-4-neon", "gemini-gemini-4-neon", "Gemini 4 Neon (Perch)", 1000000, 32000, true, false],
  ["gemini-3.8-flash", "gemini-gemini-3-8-flash", "Gemini 3.8 Flash (Perch)", 1000000, 32000, true, false],
  ["deepseek-v4.1-flash-1017", "openrouter-deepseek-deepseek-v4-1-flash-crusoe-pro", "DeepSeek V4.1 Flash 1017 (Perch)", 200000, 32000, true, false],
  ["glm-5.3", "openrouter-z-ai-glm-5-3-crusoe", "GLM-5.3 (Perch)", 200000, 32000, true, false],
  ["kimi-k3", "azure-foundry-fw-kimi-k3", "Kimi K3 (Perch)", 200000, 32000, true, false],
  ["grok-4.6", "grok-oauth-grok-4-6", "Grok 4.6 (Perch)", 200000, 32000, true, false],
  ["promo-deepseek", "promo-deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash (Perch promo)", 131072, 8192, true, false],
])

/** key / 上游 id 双向索引（修复「展示 key 被原样发上游」） */
const BY_KEY = new Map(MODEL_SPECS.map((s) => [s[0], s]))
const BY_OPTION = new Map(MODEL_SPECS.map((s) => [s[1], s]))

// 动态目录学到的 key→optionId 覆盖表：目录是真值，静态表只做 fallback。
// 挂 globalThis（多插件实例共享），按 baseUrl 隔离；resetModelOverrides 供测试清理。
const OVERRIDE_KEY = Symbol.for("magpie.perchai.modelOverrides.v1")
const overrides = globalThis[OVERRIDE_KEY] ?? (globalThis[OVERRIDE_KEY] = new Map())

export function registerModelOverride(key, optionId, baseUrl = DEFAULT_BASE) {
  if (!key || !optionId) return
  overrides.set(`${String(baseUrl).replace(/\/+$/, "")}|${key}`, optionId)
}

export function resetModelOverrides() {
  overrides.clear()
}

export function stripProviderPrefix(raw) {
  const v = String(raw ?? "").trim()
  return v.startsWith(`${PROVIDER}/`) ? v.slice(PROVIDER.length + 1) : v
}

/**
 * 把宿主/用户传来的 model 归一成上游 optionId。
 * 接受：展示 key、上游 optionId、带 `perchai/` 前缀的 key、空值（→ auto）。
 */
export function resolveModel(raw, baseUrl = DEFAULT_BASE) {
  const value = stripProviderPrefix(raw)
  if (!value || value === "auto") return { key: "auto", optionId: "auto", known: true, isAuto: true }
  // 动态目录的覆盖优先：静态 optionId 可能已漂移
  const live = overrides.get(`${String(baseUrl).replace(/\/+$/, "")}|${value}`)
  if (live) {
    const spec = BY_KEY.get(value)
    return { key: spec ? spec[0] : value, optionId: live, known: true, isAuto: false }
  }
  const byKey = BY_KEY.get(value)
  if (byKey) return { key: byKey[0], optionId: byKey[1], known: true, isAuto: byKey[1] === "auto" }
  const byOption = BY_OPTION.get(value)
  if (byOption) return { key: byOption[0], optionId: byOption[1], known: true, isAuto: false }
  // 未知 id：原样透传（动态目录里的模型不在静态表内是正常的），不猜、不改写
  return { key: value, optionId: value, known: false, isAuto: false }
}

function limitOf(context, output) {
  const out = {}
  if (Number.isFinite(context) && context > 0) out.context = context
  if (Number.isFinite(output) && output > 0) out.output = output
  return out
}

/** config.provider[perchai].models —— 宿主只读 modalities/tool_call，id 即上游 id */
export function staticModels() {
  const models = {}
  for (const [key, optionId, name, context, output, tools, free] of MODEL_SPECS) {
    models[key] = {
      id: optionId,
      name,
      free: free === true,
      limit: limitOf(context, output),
      tool_call: tools === true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
    }
  }
  return models
}

/** provider.models 单条 —— 上游 id 放 api.id，能力位读 capabilities 五类布尔 */
export function dynamicEntry({ key, optionId, name, context, output, tools, free, reasoning = false, baseUrl = DEFAULT_BASE }) {
  const caps = { ...TEXT_ONLY }
  const out = { ...TEXT_ONLY }
  const entry = {
    name,
    free: free === true,
    limit: limitOf(context, output),
    toolcall: tools === true,
    attachment: false,
    capabilities: {
      reasoning: reasoning === true,
      toolcall: tools === true,
      attachment: false,
      input: caps,
      output: out,
    },
    api: { id: optionId, npm: SDK, url: `${String(baseUrl).replace(/\/+$/, "")}/v1` },
  }
  if (!Object.keys(entry.limit).length) delete entry.limit
  return entry
}

export function dynamicModels({ baseUrl = DEFAULT_BASE } = {}) {
  const models = {}
  for (const [key, optionId, name, context, output, tools, free] of MODEL_SPECS) {
    models[key] = dynamicEntry({ key, optionId, name, context, output, tools, free, baseUrl })
  }
  return models
}

/** 静态表的兜底查询（动态目录没给出时用） */
export function specFor(key) {
  return BY_KEY.get(stripProviderPrefix(key)) ?? null
}

/** 按上游 optionId 反查静态表（动态目录用 optionId 当键时保持同一个展示 key） */
export function specForOption(optionId) {
  return BY_OPTION.get(String(optionId ?? "").trim()) ?? null
}

export const _internal = { TEXT_ONLY, BY_KEY, BY_OPTION, limitOf }
