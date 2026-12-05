// 调试：手动 spawn 隔离浏览器，观察它为什么秒退
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"

const exe = process.argv[2] ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
const profile = mkdtempSync(join(tmpdir(), "perch-spawn-dbg-"))
const port = await new Promise((resolve) => {
  const srv = createServer()
  srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)) })
})
console.log("exe:", exe)
console.log("profile:", profile)
console.log("port:", port)

const child = spawn(exe, [
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-sync",
  "--exclude-switches=enable-automation",
  "--lang=zh-CN",
  "about:blank",
], { stdio: ["ignore", "pipe", "pipe"], windowsHide: false })

child.stdout.on("data", (d) => console.log("[stdout]", String(d).trim().slice(0, 300)))
child.stderr.on("data", (d) => console.log("[stderr]", String(d).trim().slice(0, 300)))
child.on("exit", (code, sig) => console.log("[exit]", code, sig))

for (let i = 1; i <= 8; i += 1) {
  await new Promise((r) => setTimeout(r, 1000))
  let list = ""
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
    const pages = await res.json()
    list = pages.map((p) => `${p.type}:${p.url}`).join(" | ").slice(0, 200)
  } catch (e) {
    list = "ERR " + e.message
  }
  console.log(`t=${i}s exitCode=${child.exitCode} signal=${child.signalCode} pages=[${list}]`)
  if (child.exitCode !== null) break
}
try { child.kill() } catch {}