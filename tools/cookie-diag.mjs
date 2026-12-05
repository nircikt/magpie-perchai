// 诊断：本机浏览器里 perchai.app 的真实 cookie 状态
// 输出每个 cookie 的 name / host_key / 加密前缀 / 是否能解密 —— 不打印完整值
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import { mkdtempSync, copyFileSync, existsSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createDecipheriv } from "node:crypto"
import { browserProfileDirs } from "../src/import.mjs"

const _require = createRequire(import.meta.url)

function dpapi(b64) {
  const dir = mkdtempSync(join(tmpdir(), "perch-diag-"))
  try {
    const ps1 = join(dir, "u.ps1")
    // ASCII only (PS 5.1 reads ANSI)
    const lines = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Security",
      "$b = [Convert]::FromBase64String($args[0])",
      "$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
      "[Console]::Out.Write([Convert]::ToBase64String($p))",
      "",
    ]
    writeFileSync(ps1, lines.join("\r\n"), "latin1")
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1, b64],
      { encoding: "utf8", windowsHide: true, timeout: 20000 },
    ).trim()
    return Buffer.from(out, "base64")
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

function keyFor(userDir) {
  try {
    const ls = JSON.parse(readFileSync(join(userDir, "Local State"), "utf8"))
    const enc = ls?.os_crypt?.encrypted_key
    if (!enc) return null
    const blob = Buffer.from(enc, "base64")
    if (blob.toString("ascii", 0, 5) !== "DPAPI") return null
    return dpapi(blob.subarray(5).toString("base64"))
  } catch (e) {
    console.log("key error:", e.message)
    return null
  }
}

const profiles = browserProfileDirs()
console.log("profiles found:", profiles.map((p) => p.label).join(", ") || "NONE")

for (const p of profiles) {
  const dbPath = existsSync(join(p.profileDir, "Network", "Cookies"))
    ? join(p.profileDir, "Network", "Cookies")
    : join(p.profileDir, "Cookies")
  if (!existsSync(dbPath)) { console.log(p.label, ": no cookie db"); continue }
  const dir = mkdtempSync(join(tmpdir(), "perch-diag-db-"))
  try {
    const copy = join(dir, "Cookies")
    copyFileSync(dbPath, copy)
    for (const sfx of ["-wal", "-shm"]) {
      const side = dbPath + sfx
      if (existsSync(side)) { try { copyFileSync(side, copy + sfx) } catch {} }
    }
    const db = new DatabaseSync(copy, { readOnly: true })
    const rows = db.prepare("SELECT name, value, encrypted_value, host_key, path, expires_utc FROM cookies WHERE host_key LIKE '%perchai%'").all()
    db.close()
    console.log(`\n=== ${p.label}: ${rows.length} perchai cookie(s) ===`)
    const key = keyFor(p.userDir)
    for (const r of rows) {
      const enc = r.encrypted_value
      const buf = enc ? (Buffer.isBuffer(enc) ? enc : Buffer.from(enc)) : Buffer.alloc(0)
      const prefix = buf.length >= 3 ? buf.toString("ascii", 0, 3) : "(plain)"
      let ok = "n/a"
      if (prefix === "v10" || prefix === "v11") {
        try {
          if (!key) { ok = "no-key" } else {
            const nonce = buf.subarray(3, 15)
            const tag = buf.subarray(buf.length - 16)
            const data = buf.subarray(15, buf.length - 16)
            const d = createDecipheriv("aes-256-gcm", key, nonce)
            d.setAuthTag(tag)
            const plain = Buffer.concat([d.update(data), d.final()]).toString("utf8")
            ok = `DECRYPTED len=${plain.length}`
          }
        } catch (e) { ok = "decrypt-fail: " + e.message }
      } else if (prefix === "v20") { ok = "APP-BOUND (v20) - undecryptable by design" } else if (r.value) { ok = `plaintext len=${String(r.value).length}` }
      console.log(`  ${r.name}  host=${r.host_key}  prefix=${prefix}  -> ${ok}`)
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}
