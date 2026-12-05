// 递归打印 JSON 结构:key 树 + 类型 + 字符串截断(不打印长值,防泄漏/防回灌)
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const raw = readFileSync(join(homedir(), "AppData", "Local", "Temp", "perch-account.json"), "utf8")
const j = JSON.parse(raw)

function walk(v, prefix = "", depth = 0) {
  if (depth > 4) return
  if (Array.isArray(v)) {
    console.log(`${prefix} [${v.length} items]`)
    if (v.length) walk(v[0], prefix + "[0]", depth + 1)
    return
  }
  if (v && typeof v === "object") {
    for (const [k, val] of Object.entries(v)) {
      const t = typeof val
      if (val === null) console.log(`${prefix}.${k} = null`)
      else if (t === "string") console.log(`${prefix}.${k} = "${val.length > 40 ? val.slice(0, 40) + "…" : val}"`)
      else if (t === "number" || t === "boolean") console.log(`${prefix}.${k} = ${val}`)
      else walk(val, `${prefix}.${k}`, depth + 1)
    }
    return
  }
  console.log(`${prefix} = ${String(v).slice(0, 40)}`)
}

walk(j)
