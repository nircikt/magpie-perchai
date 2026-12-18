// 动态模型目录 —— GET /api/perchai/models（2026-12-13 实测该路由存在，未登录 401）
//
// 为什么必须接：静态 23 条只是 bundle 里的一小部分，站点名称表约 61 条且会漂移
// （本轮实测 3 条同名档位的 optionId 已变）。动态目录是唯一能自动跟上的来源。
//
// 纪律（dsh-plugin-dev §P4.1）：
//   · 成功 TTL 10min / 失败 TTL 30s / inflight 单飞（按凭据身份隔离，不是 provider id）
//   · 局部失败不算全局失败；失败**绝不**把自己的空表当成功缓存
//   · 只接受能从上游字段还原出 optionId 的条目，绝不编造 id / 上下文长度 / 能力位
//   · 共享 promise 不挂首个调用方的 signal；搭车方取消只影响自己，不毒化全员

import { createHash } from "node:crypto"
import { readBounded } from "./http.mjs"
import { CATALOG_PATH, dynamicEntry, PROVIDER, registerModelOverride, specFor, specForOption } from "./models.mjs"

const TTL_OK = 10 * 60_000
const TTL_FAIL = 30_000

export function identityOf(auth, base) {
  const mode = auth?.metadata?.authMode === "cookie" ? "cookie" : "bearer"
  const raw = `${PROVIDER}|${base}|${mode}|${String(auth?.key ?? auth?.access ?? "")}`
  return createHash("sha256").update(raw).digest("hex").slice(0, 24)
}

const asNumber = (...vals) => {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v
    if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
  }
  return undefined
}
const asBool = (...vals) => {
  for (const v of vals) {
    if (typeof v === "boolean") return v
    if (v === 1 || v === "1" || v === "true") return true
    if (v === 0 || v === "0" || v === "false") return false
  }
  return undefined
}
const asString = (...vals) => {
  for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim()
  return ""
}

/** key/ID 像不像上游 option id（用启发式，但只在没有显式 optionId 字段时才用） */
function looksLikeOptionId(v) {
  return typeof v === "string" && v.length >= 3 && v.length <= 120 && /[-_]/.test(v) && !/\s/.test(v)
}

/** 从一条上游条目里抽出 {key, optionId, ...}；抽不出 optionId 就返回 null（不编造） */
export function normalizeCatalogEntry(raw) {
  if (!raw || typeof raw !== "object") return null
  const inner = raw.model && typeof raw.model === "object" ? raw.model : raw
  const optionId = asString(
    inner.manualModelOptionId, inner.optionId, inner.option_id, inner.modelOptionId,
    inner.modelId, inner.id, inner.slug,
  )
  const displayKey = asString(inner.key, inner.name, inner.displayName, inner.label, inner.title)
  const explicitOption = asString(inner.manualModelOptionId, inner.optionId, inner.option_id, inner.modelOptionId)
  let resolvedOption = explicitOption
  if (!resolvedOption) {
    // 只有当 id/slug 本身像 option id 时才当上游 id 用；否则宁可跳过
    resolvedOption = [inner.modelId, inner.id, inner.slug].map(asString).find(looksLikeOptionId) ?? ""
  }
  if (!resolvedOption) return null
  // 只有上游显式给了无空格 key 才用它；显示名只进 name，避免与静态 key 撞名套错能力
  const explicitKey = asString(inner.key)
  const key = explicitKey && !/\s/.test(explicitKey) ? explicitKey : resolvedOption
  const context = asNumber(inner.context, inner.contextWindow, inner.maxContext, inner.contextLength, inner.limit?.context, inner.limits?.context)
  const output = asNumber(inner.maxOutput, inner.maxOutputTokens, inner.outputTokens, inner.limit?.output, inner.limits?.output)
  const tier = asString(inner.tier, inner.plan, inner.planCode, inner.requiresTier).toLowerCase()
  // supportsFree 可能是「可免费试用」，不是免费档判据，只认明确字段
  const free = asBool(inner.free, inner.isFree, inner.starter)
    ?? (tier === "free" || tier === "starter" ? true : undefined)
  const tools = asBool(inner.supportsTools, inner.toolcall, inner.tool_call, inner.toolCall, inner.capabilities?.toolcall, inner.capabilities?.tools)
    ?? (Array.isArray(inner.capabilities) ? inner.capabilities.includes("tools") : undefined)
  const reasoning = asBool(inner.supportsReasoning, inner.reasoning, inner.capabilities?.reasoning) ?? undefined
  const name = displayKey || resolvedOption
  return {
    key, optionId: resolvedOption, name,
    context, output, tools, free, reasoning,
  }
}

/** 上游目录载荷 → {models} ；形状漂移容错，拿不到就 null（不是空表） */
export function parseCatalogPayload(json) {
  if (!json || typeof json !== "object") return null
  const container = json.data && typeof json.data === "object" ? json.data : json
  let list = []
  for (const candidate of [container.models, container.modelOptions, container.manualModels, container.items, container.list, container.catalog]) {
    if (Array.isArray(candidate)) { list = candidate; break }
    if (candidate && typeof candidate === "object") {
      list = Object.entries(candidate).map(([k, v]) => (v && typeof v === "object" ? { key: k, ...v } : null)).filter(Boolean)
      break
    }
  }
  if (!list.length && Array.isArray(json)) list = json
  if (!list.length) return null
  const models = {}
  let skipped = 0
  for (const item of list) {
    const entry = normalizeCatalogEntry(item)
    if (!entry) { skipped += 1; continue }
    // 显示名可能重复；冲突时退回唯一的上游 optionId，再冲突才加后缀
    let key = entry.key
    if (models[key]) key = entry.optionId
    if (models[key]) {
      let n = 2
      while (models[`${key}-${n}`]) n += 1
      key = `${key}-${n}`
    }
    models[key] = { ...entry, key }
  }
  return Object.keys(models).length ? { models, skipped } : null
}

export function createCatalog({ fetchImpl, baseUrlOf, headersOf, ttlMs = TTL_OK, failTtlMs = TTL_FAIL, logger = () => {} }) {
  // 缓存/单飞按实例隔离：不同注入 fetch / extraHeaders 的实例不能互相命中
  const cache = new Map()
  const inflight = new Map()

  const fetchCatalog = async (auth) => {
    const base = baseUrlOf()
    const res = await fetchImpl(`${base}${CATALOG_PATH}`, {
      method: "GET",
      headers: { accept: "application/json", ...headersOf(auth) },
      signal: AbortSignal.timeout(20_000),
    })
    const text = await readBounded(res, { limit: 4 * 1024 * 1024, idleMs: 15_000 }).catch(() => "")
    if (!res.ok) {
      const err = new Error(`Perch AI 模型目录 HTTP ${res.status}`)
      err.status = res.status
      throw err
    }
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    const parsed = parseCatalogPayload(json)
    if (!parsed) {
      const err = new Error("Perch AI 模型目录形状未知（未解析出任何模型）")
      err.code = "CATALOG_SHAPE"
      throw err
    }
    if (parsed.skipped > 0) logger(`[perchai] catalog: ${parsed.skipped} 条目因无法还原 optionId 被跳过`)
    return parsed.models
  }

  return {
    /** @returns {Promise<{models: Record<string, object>|null, live: boolean, fellBack: boolean, status?: number}>} */
    async load(auth, { force = false } = {}) {
      const id = identityOf(auth, baseUrlOf())
      const hit = cache.get(id)
      const now = Date.now()
      if (!force && hit && now - hit.at < (hit.ok ? ttlMs : failTtlMs)) {
        return { models: hit.models, live: hit.ok, fellBack: !hit.ok }
      }
      if (!force && inflight.has(id)) {
        // 搭车：不带自己的 signal，取消只影响调用方自己的等待
        try { return await inflight.get(id) } catch { return { models: null, live: false, fellBack: true } }
      }
      const job = (async () => {
        try {
          const models = await fetchCatalog(auth)
          cache.set(id, { at: Date.now(), ok: true, models })
          return { models, live: true, fellBack: false }
        } catch (err) {
          cache.set(id, { at: Date.now(), ok: false, models: null })
          logger(`[perchai] catalog unavailable: ${err?.message ?? err}`)
          return { models: null, live: false, fellBack: true, status: err?.status }
        } finally {
          // 只清理自己的 job：force 期间新旧 job 并存，旧 job 不得删掉新 job
          if (inflight.get(id) === job) inflight.delete(id)
        }
      })()
      inflight.set(id, job)
      return job
    },
    invalidate(auth) {
      cache.delete(identityOf(auth, baseUrlOf()))
    },
    reset() {
      cache.clear()
      inflight.clear()
    },
    /** 静态表 ∪ 动态目录：静态条目保留人工核对的 free 标记与名称，动态补齐/新增 */
    merge(staticMap, liveModels, { baseUrl = undefined } = {}) {
      if (!liveModels) return staticMap
      const base = baseUrl ?? baseUrlOf()
      const out = { ...staticMap }
      for (const [key, entry] of Object.entries(liveModels)) {
        const known = specFor(key) ?? specForOption(entry.optionId)
        if (known) {
          const [k, optionId, name, context, output, tools, free] = known
          const liveOption = entry.optionId || optionId
          if (liveOption !== optionId) registerModelOverride(k, liveOption, base)
          out[k] = dynamicEntry({
            key: k,
            // 动态目录是上游真值：optionId 漂移必须跟随，静态只做 fallback
            optionId: liveOption,
            name,
            context: boundedLimit(entry.context, context),
            output: boundedLimit(entry.output, output),
            tools: entry.tools ?? tools,
            // free 判据是订阅消耗，保留人工核对的白名单；未知条目才用动态声明
            free: free === true,
            reasoning: entry.reasoning ?? false,
            baseUrl,
          })
          continue
        }
        out[key] = dynamicEntry({
          key,
          optionId: entry.optionId,
          name: entry.name,
          context: boundedLimit(entry.context, undefined),
          output: boundedLimit(entry.output, undefined),
          tools: entry.tools === true,
          free: entry.free === true,
          reasoning: entry.reasoning ?? false,
          baseUrl,
        })
      }
      return out
    },
    _cacheSize: () => cache.size,
  }
}

/** 上游给异常小的窗口值（如 100）不覆盖静态/已知值，避免 agent 提前截断上下文 */
function boundedLimit(value, fallback) {
  if (!Number.isFinite(value) || value < 1024 || value > 10_000_000) return fallback
  return value
}

export const _internal = { normalizeCatalogEntry, parseCatalogPayload, looksLikeOptionId }
