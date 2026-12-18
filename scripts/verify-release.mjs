#!/usr/bin/env node
// verify-release.mjs - one-command proof that a magpie-perchai release is real.
//
//   node scripts/verify-release.mjs <repoDir> <tag>
//   node scripts/verify-release.mjs --offline [repoDir]
//
// Full mode: clean tree -> tag==HEAD -> version==tag -> GitHub Release -> remote
// tag commit -> magpie registers the spec, version and provider switch.
// Offline mode: entry shape + hooks + tools only (CI without network).

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const argv = process.argv.slice(2)
const fails = []
const ok = (m) => console.log("  ok   " + m)
const bad = (m) => { fails.push(m); console.log("  FAIL " + m) }
const check = (cond, m) => (cond ? ok(m) : bad(m))

let repoDir = process.cwd()
if (argv[0] === "--offline") repoDir = argv[1] || repoDir
else if (argv[0]) repoDir = argv[0]

const read = (rel) => readFileSync(join(repoDir, rel), "utf8")
const pkg = JSON.parse(read("package.json"))
const entryRel = pkg.exports && typeof pkg.exports === "string" ? pkg.exports : pkg.main
const MOD = await import(pathToFileURL(join(repoDir, entryRel)).href)
const factory = Object.values(MOD).find((v) => typeof v === "function")

async function shapeChecks() {
  const hooks = await factory({}, { fetch: async () => new Response("{}", { status: 500 }) })
  check(typeof hooks.config === "function", "hooks: config()")
  check(typeof hooks.auth?.loader === "function", "hooks: auth.loader()")
  check(typeof hooks.auth?.usage === "function", "hooks: auth.usage()")
  check(Array.isArray(hooks.auth?.methods) && hooks.auth.methods.length >= 3, "hooks: 登录方式齐全")
  check(hooks.auth?.maxConcurrency >= 1 && hooks.auth.maxConcurrency <= 1000, "hooks: maxConcurrency 合法")
  check(typeof hooks.provider?.models === "function", "hooks: provider.models()")
  const tool = hooks.tool ?? {}
  const names = Object.keys(tool)
  check(names.length >= 1 && names.length <= 8, `hooks: 工具数量合法（${names.length}）`)
  for (const name of names) {
    check(/^[A-Za-z0-9_-]{1,48}$/.test(name), `hooks: 工具名合法 ${name}`)
    const t = tool[name]
    check(!!t?.description && !!t?.args && typeof t?.execute === "function", `hooks: ${name} schema 完整`)
  }
  const cfg = { provider: {} }
  await hooks.config(cfg)
  const provider = cfg.provider[pkg.magpie?.providers?.perchai?.id ?? "perchai"]
  check(!!provider && Object.keys(provider.models).length >= 20, "hooks: config 写入静态模型表")
  const modelList = await hooks.provider.models(provider, {})
  check(Object.keys(modelList).length >= 20, "hooks: 无凭据也给模型目录")
  const list = await hooks.auth.loader(async () => ({ key: "probe", metadata: { authMode: "bearer" } }))
  const models = await list.fetch("https://chat.perchai.app/v1/models", { method: "GET" })
  check(models.status === 200, "hooks: GET /models 形状可用")
}

if (argv[0] === "--offline") {
  console.log("== offline shape gate ==")
  check(/^\d+\.\d+\.\d+$/.test(pkg.version), `version 合法: ${pkg.version}`)
  await shapeChecks()
  console.log("")
  console.log(`RESULT: ${fails.length} fail`)
  process.exit(fails.length ? 1 : 0)
}

const [dir, tag] = argv
if (!dir || !tag) {
  console.error("usage: node scripts/verify-release.mjs <repoDir> <tag>")
  console.error("       node scripts/verify-release.mjs --offline [repoDir]")
  process.exit(2)
}
repoDir = dir
const read2 = (rel) => readFileSync(join(repoDir, rel), "utf8")
const pkg2 = JSON.parse(read2("package.json"))
const git = (...a) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8" }).trim()
const sh = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "" } }).trim()

console.log("== 1. working tree ==")
check(git("status", "--porcelain") === "", "clean working tree")

console.log("== 2/3. tag / version ==")
const head = git("rev-parse", "HEAD")
let tagSha = ""
try { tagSha = git("rev-list", "-n1", tag) } catch { bad("tag missing locally: " + tag) }
check(tagSha === head, `tag ${tag} == HEAD ${head.slice(0, 7)}`)
check(pkg2.version === tag.replace(/^v/, ""), `package.json ${pkg2.version} == ${tag}`)

console.log("== 4. entry shape ==")
await shapeChecks()

console.log("== 5. GitHub Release ==")
let slug = ""
try {
  const remote = git("config", "--get", "remote.origin.url")
  slug = (remote.match(/github\.com[:/]([^/]+\/[^/.]+)/) || [])[1]
} catch { bad("remote.origin missing") }
if (slug) {
  let rel = null
  try {
    rel = JSON.parse(sh("gh", ["release", "view", tag, "--repo", slug, "--json", "tagName,isDraft,url"]))
  } catch (e) { bad("gh release view failed: " + String(e.message).split("\n")[0]) }
  if (rel) {
    check(rel.isDraft === false, "release published (not draft): " + rel.url)
    try {
      const ref = JSON.parse(sh("gh", ["api", `repos/${slug}/git/ref/tags/${tag}`]))
      let remoteSha = ref.object.sha
      if (ref.object.type === "tag") {
        remoteSha = JSON.parse(sh("gh", ["api", `repos/${slug}/git/tags/${remoteSha}`])).object.sha
      }
      check(remoteSha === head, `remote tag commit ${remoteSha.slice(0, 7)} == local HEAD`)
    } catch (e) { bad("remote tag lookup failed: " + String(e.message).split("\n")[0]) }
  }
}

console.log("== 6/7. magpie install ==")
try {
  const list = sh("magpie", ["plugin", "list"])
  const lines = list.split(/\r?\n/)
  const idx = lines.findIndex((l) => l.includes("perchai") && !l.includes("keepalive"))
  if (idx < 0) bad("plugin not registered: perchai")
  else {
    const line = lines[idx].trim()
    check(/\bon\b/.test(line), "registered and on: " + line)
    const shown = (line.match(/(\d+\.\d+\.\d+)/) || [])[1]
    if (shown) check(shown === pkg2.version, `magpie version ${shown} == ${pkg2.version}`)
    const spec = line.match(/^(.*?)(?:\s+\(([^)]*)\))?\s+(on|off)\s*$/)?.[1]?.trim() ?? line
    if (/^[A-Za-z]:[\\/]/.test(spec)) {
      const installed = JSON.parse(readFileSync(join(spec, "package.json"), "utf8"))
      check(installed.version === pkg2.version, `installed package version ${installed.version}`)
    } else {
      const sha = (spec.match(/#([0-9a-f]{7,40})/) || [])[1]
      check(!!sha && head.startsWith(sha), `github spec sha ${sha} matches HEAD`)
    }
    // 宿主只在登录后把插件 provider 注册进网关目录；无账号时「not signed in」
    // 是合法装机态（插件行已列出 provider 与模型数），不算发布失败。
    const pluginRow = lines.slice(idx, idx + 4).join("\n")
    if (/not signed in/.test(pluginRow)) {
      ok("provider perchai registered, awaiting login (no account on this machine)")
    } else {
      const providers = sh("magpie", ["providers"])
      const pl = providers.split(/\r?\n/).find((l) => new RegExp(`\\sperchai\\s`).test(l))
      check(!!pl && !/switched off/.test(pl), "provider perchai switched on")
    }
  }
} catch (e) { bad("magpie install check failed: " + String(e.message).split("\n")[0]) }

console.log("")
console.log(`RESULT: ${fails.length} fail`)
process.exit(fails.length ? 1 : 0)
