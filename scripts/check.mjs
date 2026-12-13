#!/usr/bin/env node
// 自检门（交付前必跑）：manifest / 契约形状 / 编码纪律 / 模型表一致性
// 用法：node scripts/check.mjs       退出码 0 = 全过

import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
let pass = 0
const fails = []
const ok = (name) => { pass += 1 }
const bad = (name, detail) => { fails.push(`${name}: ${detail}`) }
const expect = (cond, name, detail = "") => (cond ? ok(name) : bad(name, detail || "断言失败"))

const read = (p) => readFileSync(join(root, p), "utf8")
const pkg = JSON.parse(read("package.json"))

// ── 1. manifest ────────────────────────────────────────────────
expect(pkg.name === "magpie-perchai", "manifest: package name")
expect(/^\d+\.\d+\.\d+$/.test(pkg.version), "manifest: semver version", pkg.version)
expect(pkg.type === "module", "manifest: type=module")
expect(pkg.main === "./index.mjs", "manifest: main")
expect(pkg.engines?.node, "manifest: engines.node")
expect(typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0 && pkg.magpie.name.length <= 80, "manifest: magpie.name")
expect(Buffer.byteLength(pkg.magpie?.name ?? "") <= 80, "manifest: magpie.name ≤80 bytes")
expect(/^data:image\//.test(pkg.magpie?.icon ?? ""), "manifest: magpie.icon 是 data:image/")
expect((pkg.magpie?.icon ?? "").length <= (3 << 19), "manifest: icon ≤ 1.5MB")
for (const lang of ["en", "zh"]) {
  const v = pkg.magpie?.summary?.[lang]
  expect(typeof v === "string" && v.length > 0, `manifest: summary.${lang}`)
  expect(Buffer.byteLength(v ?? "") <= 300, `manifest: summary.${lang} ≤300 bytes`, `${Buffer.byteLength(v ?? "")}`)
}
expect(pkg.magpie?.providers?.perchai?.id === "perchai", "manifest: providers.perchai.id")
const mc = pkg.magpie?.maxConcurrency
expect(Number.isInteger(mc) && mc >= 1 && mc <= 1000, "manifest: maxConcurrency 1..1000", String(mc))

// ── 2. 入口导出面 ──────────────────────────────────────────────
const entry = read("index.mjs")
const exportedFns = [...entry.matchAll(/^export\s+(?:async\s+)?(?:const|function)\s+([A-Za-z0-9_$]+)/gm)].map((m) => m[1])
expect(exportedFns.includes("PerchAIAuthPlugin"), "entry: 导出 PerchAIAuthPlugin")
expect(exportedFns.includes("_internal"), "entry: 导出 _internal")
const functions = exportedFns.filter((n) => n !== "_internal")
expect(functions.length === 1, "entry: 只导出一个插件工厂", functions.join(","))

// ── 3. 源码编码纪律 ────────────────────────────────────────────
const files = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === "node_modules" || name === ".git") continue
      walk(p)
    } else if (/\.(mjs|js|cjs|json|md)$/.test(name)) files.push(p)
  }
}
walk(root)
const scanned = files.filter((p) => !p.includes(`${join(root, "scripts")}`) || p.endsWith("check.mjs"))
for (const p of scanned) {
  const text = readFileSync(p, "utf8")
  const rel = relative(root, p)
  expect(!/\uFFFD/.test(text), `encoding: ${rel} 无 U+FFFD`)
  expect(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text), `encoding: ${rel} 无裸控制字符`)
  expect(!/[A-Za-z]:\\\\(?:DSH|Users|Program)/.test(text), `encoding: ${rel} 无本机绝对路径`)
  expect(!/[A-Za-z]:\\Users\\[^\\]+/.test(text), `encoding: ${rel} 无用户目录路径`)
}
const srcText = ["index.mjs", ...readdirSync(join(root, "src")).map((f) => `src/${f}`)]
  .map((p) => read(p)).join("\n")
expect(!/console\.log\([^\n]*(key|token|cookie|secret)\s*[,)]/i.test(srcText), "encoding: 不打印凭据")
expect(!/[\uFFFD]/.test(srcText), "encoding: src 无 U+FFFD")

// ── 4. 模型表 ──────────────────────────────────────────────────
const { MODEL_SPECS, staticModels, dynamicModels, resolveModel, PROVIDER, SDK } = await import("../src/models.mjs")
expect(MODEL_SPECS.length >= 20, "models: 条目数 ≥20", String(MODEL_SPECS.length))
const keys = new Set()
const opts = new Set()
for (const row of MODEL_SPECS) {
  expect(Array.isArray(row) && row.length === 7, "models: 每条 7 字段", JSON.stringify(row))
  const [key, optionId, name, context, output, tools, free] = row
  expect(typeof key === "string" && key && !keys.has(key), `models: key 唯一 ${key}`)
  keys.add(key)
  expect(typeof optionId === "string" && optionId && !opts.has(optionId), `models: optionId 唯一 ${optionId}`)
  opts.add(optionId)
  expect(typeof name === "string" && name.length > 0, `models: ${key} 有名称`)
  expect(Number.isInteger(context) && context > 0, `models: ${key} context 为正整数`)
  expect(Number.isInteger(output) && output > 0, `models: ${key} output 为正整数`)
  expect(typeof tools === "boolean" && typeof free === "boolean", `models: ${key} 布尔位`)
}
const statics = staticModels()
const dyn = dynamicModels()
const MODALITIES = ["text", "image", "audio", "video", "pdf"]
for (const key of keys) {
  const s = statics[key]
  const d = dyn[key]
  expect(!!s && !!d, `models: ${key} 两种形态都存在`)
  expect(Array.isArray(s.modalities?.input) && s.modalities.input.length > 0, `models: ${key} config 有 modalities.input`)
  expect(Array.isArray(s.modalities?.output) && s.modalities.output.length > 0, `models: ${key} config 有 modalities.output`)
  expect(typeof s.tool_call === "boolean", `models: ${key} config 用 tool_call`)
  expect(s.toolcall === undefined, `models: ${key} config 不写 toolcall（拼写按位置）`)
  expect(typeof s.id === "string" && s.id === d.api.id, `models: ${key} config.id 与 dynamic.api.id 一致`)
  expect(typeof d.toolcall === "boolean" && d.tool_call === undefined, `models: ${key} dynamic 用 toolcall`)
  for (const side of ["input", "output"]) {
    const caps = d.capabilities?.[side]
    expect(!!caps && MODALITIES.every((m) => typeof caps[m] === "boolean"), `models: ${key} dynamic capabilities.${side} 五类布尔`)
  }
  expect(d.capabilities?.input?.image === false, `models: ${key} 显式声明不能收图`)
  expect(typeof d.capabilities?.reasoning === "boolean", `models: ${key} reasoning 布尔`)
  expect(d.api?.npm === SDK, `models: ${key} api.npm`)
  // id 归一：key 与上游 id 都必须解析回同一个上游 id
  const r1 = resolveModel(key)
  const r2 = resolveModel(d.api.id)
  const r3 = resolveModel(`${PROVIDER}/${key}`)
  expect(r1.optionId === d.api.id, `models: ${key} resolve(key) → 上游 id`, r1.optionId)
  expect(r2.optionId === d.api.id, `models: ${key} resolve(上游 id) 幂等`, r2.optionId)
  expect(r3.optionId === d.api.id, `models: ${key} resolve(perchai/key) 去前缀`, r3.optionId)
}
expect(resolveModel("auto").isAuto === true, "models: auto 不带 manualModelOptionId")

// ── 5. 契约形状（工具 / 方法 / 钩子） ──────────────────────────
const hooks = await (await import("../index.mjs")).PerchAIAuthPlugin({}, {})
const cfg = { provider: {} }
await hooks.config(cfg)
expect(cfg.provider.perchai?.name === "Perch AI", "hooks: config 写 provider")
expect(Object.keys(cfg.provider.perchai.models).length === keys.size, "hooks: config 静态模型齐全")
expect(hooks.auth?.provider === PROVIDER, "hooks: auth.provider")
const methods = hooks.auth?.methods
expect(Array.isArray(methods) && methods.length >= 3, "hooks: 登录方式 ≥3")
const types = methods.map((m) => m.type)
expect(types.includes("oauth") && types.includes("api"), "hooks: 同时有 oauth 与 api 方式")
for (const m of methods) {
  expect(typeof m.label === "string" && m.label.length > 0, "hooks: 每个方式有 label")
  if (m.type === "api") {
    expect(Array.isArray(m.prompts) && m.prompts.some((p) => p.type === "password"), "hooks: api 方式带 password prompt")
    expect(typeof m.authorize === "function", "hooks: api 方式有 authorize")
  } else {
    expect(typeof m.authorize === "function", "hooks: oauth 方式有 authorize")
    const out = await m.authorize()
    expect(out && typeof out === "object" && typeof out.callback === "function", "hooks: authorize 立刻返回 callback")
    expect(out.opened === true, "hooks: oauth 标记 opened（防宿主再开浏览器）")
    expect(out.url === "", "hooks: oauth 不依赖系统浏览器 URL")
  }
}
const tool = hooks.tool ?? {}
const toolNames = Object.keys(tool)
expect(toolNames.length >= 1 && toolNames.length <= 8, "hooks: 工具数量 1..8", String(toolNames.length))
for (const name of toolNames) {
  expect(/^[A-Za-z0-9_-]{1,48}$/.test(name), `hooks: 工具名合法 ${name}`)
  const t = tool[name]
  expect(typeof t.description === "string" && t.description.length > 0, `hooks: ${name} 有 description`)
  expect(t.args?.type === "object" && t.args?.properties, `hooks: ${name} args 是 JSON Schema`)
  expect(typeof t.execute === "function", `hooks: ${name} 有 execute`)
}
expect(typeof hooks.provider?.models === "function", "hooks: provider.models 存在")
const dynOut = await hooks.provider.models(cfg.provider.perchai, {})
expect(Object.keys(dynOut).length >= keys.size, "hooks: 无凭据时 provider.models 也给静态表")
expect(hooks.auth?.usage !== undefined, "hooks: usage 存在")
expect(hooks.auth?.maxConcurrency >= 1, "hooks: maxConcurrency")

console.log(`check: ${pass} pass, ${fails.length} fail`)
for (const f of fails) console.log(`  FAIL ${f}`)
process.exit(fails.length ? 1 : 0)
