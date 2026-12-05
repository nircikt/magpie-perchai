// 新登录链路的测试：浏览器 cookie 组装、v10 解密、DPAPI、内存/配置解析、profile 读取
// ⚠ bun:sqlite 在 Node 环境不可用 —— 这里测的是 node:sqlite 兜底路径；
//   magpie 宿主（Bun）走 bun:sqlite，SQL 完全一致。
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { webcrypto as crypto } from "node:crypto"
import { _internal as browser } from "./src/browser.mjs"
import { _internal as imp, _setCryptKeyResolverForTest, _readForTest } from "./src/import.mjs"

const { cookieHeaderFrom, hasSessionCookie } = browser
const { parsePerchAuthText, cookieHeaderFromCookies, decryptCookieV10, dpapiUnprotectBase64 } = imp

test("cookie header assembly orders by path length", () => {
  const header = cookieHeaderFrom([
    { name: "a", value: "1", path: "/" },
    { name: "b", value: "2", path: "/api/deep/nest" },
    { name: "c", value: "3", path: "/api" },
  ])
  assert.equal(header, "b=2; c=3; a=1")
})

test("session cookie detection", () => {
  assert.equal(hasSessionCookie([{ name: "__Host-next-auth.csrf-token", value: "x" }]), true)
  assert.equal(hasSessionCookie([{ name: "sb-abc-auth-token", value: "x" }]), true)
  assert.equal(hasSessionCookie([{ name: "perch_lang", value: "zh-cn" }]), true)
  assert.equal(hasSessionCookie([{ name: "random_ad", value: "x" }]), false)
})

test("v10 cookie decryption roundtrip", () => {
  const key = crypto.getRandomValues(new Uint8Array(32))
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const plain = new TextEncoder().encode("secret-session-value-123")
  const { createCipheriv } = _require("node:crypto")
  const c = createCipheriv("aes-256-gcm", key, nonce)
  const enc = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
  const blob = Buffer.concat([Buffer.from("v10"), nonce, enc])
  assert.equal(decryptCookieV10(blob, Buffer.from(key)), "secret-session-value-123")
})

// node:test 不支持顶层 await；用一个小工厂拿 node:crypto 的同步 API
import { createRequire } from "node:module"
const _require = createRequire(import.meta.url)

test("parsePerchAuthText: bearer / json token / cookie header", () => {
  const b = parsePerchAuthText('Authorization: Bearer eyJhbGciOi.abc.def-123_ok')
  assert.equal(b.authMode, "bearer")
  assert.match(b.secret, /^eyJ/)

  const j = parsePerchAuthText('{"access_token":"tok-1234567890abcdefABCDEF","refresh_token":"r"}')
  assert.equal(j.authMode, "bearer")
  assert.equal(j.secret, "tok-1234567890abcdefABCDEF")

  const c = parsePerchAuthText('Cookie: sb-u1-auth-token=abc; __Host-x=1; perch_lang=zh-cn')
  assert.equal(c.authMode, "cookie")
  assert.match(c.secret, /^sb-u1-auth-token=abc/)

  assert.equal(parsePerchAuthText("nothing useful here"), null)
})

test("DPAPI roundtrip through the ASCII ps1 path", () => {
  const secret = "perchai-dpapi-test-payload"
  // 用 PS 在本用户上下文里 Protect 一段数据，再走插件的 Unprotect 路径
  const dir = mkdtempSync(join(tmpdir(), "perchai-dpapi-test-"))
  try {
    const ps1 = join(dir, "protect.ps1")
    writeFileSync(ps1, [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Security",
      "$b = [System.Text.Encoding]::UTF8.GetBytes($args[0])",
      "$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
      "[Console]::Out.Write([Convert]::ToBase64String($p))",
      "",
    ].join("\r\n"), "utf8")
    const b64 = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1, secret], {
      encoding: "utf8", windowsHide: true, timeout: 30_000,
    }).trim()
    const blob = Buffer.concat([Buffer.from("DPAPI"), Buffer.from(b64, "base64")])
    const round = dpapiUnprotectBase64(blob.subarray(5).toString("base64"))
    assert.equal(Buffer.from(round, "base64").toString("utf8"), secret)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test("readPerchCookiesFromProfile reads plaintext cookies from a fake profile", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const userDir = mkdtempSync(join(tmpdir(), "perchai-fake-user-"))
  const profileDir = join(userDir, "Default")
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(join(profileDir, "Network"), { recursive: true })
  try {
    // 浏览器 profile 的判据：存在 Preferences 或 Cookies/Network 目录
    writeFileSync(join(profileDir, "Preferences"), "{}", "utf8")
    const db = new DatabaseSync(join(profileDir, "Network", "Cookies"))
    db.exec(`CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, path TEXT)`)
    db.prepare("INSERT INTO cookies VALUES (?,?,?,?,?)").run("perch_lang", "zh-cn", null, "chat.perchai.app", "/")
    db.prepare("INSERT INTO cookies VALUES (?,?,?,?,?)").run("sb-ws-auth-token", "tok123", null, "chat.perchai.app", "/api")
    db.prepare("INSERT INTO cookies VALUES (?,?,?,?,?)").run("unrelated", "x", null, "example.com", "/")
    db.close()

    const cookies = await _readForTest(profileDir)
    assert.equal(cookies.length, 2)
    const header = cookieHeaderFromCookies(cookies)
    assert.equal(header, "sb-ws-auth-token=tok123; perch_lang=zh-cn")
  } finally {
    try { rmSync(userDir, { recursive: true, force: true }) } catch {}
  }
})

test("readPerchCookiesFromProfile decrypts v10 cookies with injected key", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { createCipheriv, randomBytes } = _require("node:crypto")
  const userDir = mkdtempSync(join(tmpdir(), "perchai-fake-user2-"))
  const profileDir = join(userDir, "Default")
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(join(profileDir, "Network"), { recursive: true })
  try {
    writeFileSync(join(profileDir, "Preferences"), "{}", "utf8")
    const key = randomBytes(32)
    _setCryptKeyResolverForTest(() => key)
    const nonce = randomBytes(12)
    const c = createCipheriv("aes-256-gcm", key, nonce)
    const enc = Buffer.concat([c.update(Buffer.from("v10-session")), c.final(), c.getAuthTag()])
    const blob = Buffer.concat([Buffer.from("v10"), nonce, enc])

    const db = new DatabaseSync(join(profileDir, "Network", "Cookies"))
    db.exec(`CREATE TABLE cookies (name TEXT, value TEXT, encrypted_value BLOB, host_key TEXT, path TEXT)`)
    db.prepare("INSERT INTO cookies VALUES (?,?,?,?,?)").run("sb-enc", "", blob, ".perchai.app", "/")
    db.close()

    const cookies = await _readForTest(profileDir)
    assert.deepEqual(cookies, [{ name: "sb-enc", value: "v10-session", path: "/" }])
  } finally {
    _setCryptKeyResolverForTest(null)
    try { rmSync(userDir, { recursive: true, force: true }) } catch {}
  }
})
