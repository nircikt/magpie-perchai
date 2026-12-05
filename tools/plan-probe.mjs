// 用 plugin-auth.json 里已保存的 perchai cookie 实测账户 plan(只输出摘要,不打印凭据)
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const auth = JSON.parse(readFileSync(join(homedir(), ".config", "magpie", "plugin-auth.json"), "utf8"))
const acct = auth.perchai
if (!acct?.key) { console.log("no perchai account"); process.exit(1) }

const H = { accept: "application/json", cookie: acct.key }
const res = await fetch("https://chat.perchai.app/api/perchai/account", { headers: H })
const text = await res.text()
let data = {}
try { data = JSON.parse(text) } catch {}
console.log("status:", res.status)
console.log("ok:", data?.ok, "plan:", data?.session?.planCode, "planName:", data?.session?.planName)
const meter = data?.usageMeter ?? {}
console.log("usageMeter keys:", Object.keys(meter).join(",") || "-")
console.log("creditBalancePt:", data?.creditBalancePt)
if (data?.session?.entitlements) {
  console.log("entitlements:", JSON.stringify(data.session.entitlements).slice(0, 400))
}
