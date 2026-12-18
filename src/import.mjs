// 从本机读取 Perch AI 登录态 —— 两条「已登录就不用再登」的路
//
//   A. 从本机浏览器导入：Chrome / Edge 的 profile 已经登录过 chat.perchai.app，
//      直接解 cookie 库（DPAPI + AES-256-GCM），拼成完整 Cookie 串。
//      ⚠ Chrome 127+ 对 cookie 启用了 App-Bound Encryption（v20），解不了；
//        Edge 与旧版 Chrome 的 v10 cookie 仍可解。解不出来会给明确提示，
//        让用户改走「隔离浏览器登录」。
//   B. 从 Perch 软件导入：桌面客户端 / CLI 在跑且登录过时，明文凭据就在
//      进程内存 / 配置文件里 —— 读内存（参考 magpie-ref-1111 的实测实现）
//      + 扫配置目录，两条腿都试。
//
// ⚠ PowerShell 侧铁律（KNOWN_ISSUES 陷阱 #1 / #21）：.ps1 内容全 ASCII、走 -File，
//   输出走 base64；C# 走 Add-Type -Path，不带 -Language。
// ⚠ SQLite 读取优先 bun:sqlite（magpie 宿主是 Bun），Node 测试环境退回 node:sqlite。

import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import nodeCrypto from "node:crypto"

import { APP_HOST, SESSION_COOKIE_RE } from "./browser.mjs"

const PERCH_HOST = "perchai.app"

// ═══ DPAPI（PowerShell，全 ASCII） ═══════════════════════════════════

const DPAPI_PS1 = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$b = [Convert]::FromBase64String($args[0])",
  // Optional entropy may arrive as the second arg (base64); pass through or $null.
  "$e = $null",
  "if ($args.Length -gt 1 -and $args[1]) { $e = [Convert]::FromBase64String($args[1]) }",
  "$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $e, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($p))",
  "",
].join("\r\n")

function dpapiUnprotectBase64(b64) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-perchai-dpapi-"))
  try {
    writeFileSync(join(dir, "unprotect.ps1"), DPAPI_PS1, "utf8")
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "unprotect.ps1"), b64],
      { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
    ).trim()
    if (!out) throw new Error("DPAPI returned empty output")
    return out
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

// ═══ SQLite（bun:sqlite 优先，node:sqlite 兜底） ═════════════════════

let sqliteOpen = null
async function openSqlite(file) {
  if (!sqliteOpen) {
    sqliteOpen = (async () => {
      try {
        const mod = await import("bun:sqlite")
        return (f) => new mod.Database(f, "readonly")
      } catch {
        const mod = await import("node:sqlite")
        return (f) => new mod.DatabaseSync(f, { readOnly: true })
      }
    })()
  }
  const open = await sqliteOpen
  return open(file)
}

// ═══ 浏览器 profile 发现 ════════════════════════════════════════════

/**
 * 列出本机 Chrome / Edge 的所有 profile（含 Default 与 Profile N）。
 * @returns {{browser:string, userDir:string, profileDir:string, label:string}[]}
 */
export function browserProfileDirs({ env = process.env, exists = existsSync } = {}) {
  const local = env.LOCALAPPDATA || ""
  const out = []
  const pushBrowser = (browser, userDir) => {
    if (!userDir || !exists(userDir)) return
    for (const name of readdirSync(userDir)) {
      if (!/^(Default|Profile \d+)$/.test(name)) continue
      const profileDir = join(userDir, name)
      if (exists(join(profileDir, "Preferences")) || exists(join(profileDir, "Cookies")) || exists(join(profileDir, "Network"))) {
        out.push({ browser, userDir, profileDir, label: `${browser} · ${name}` })
      }
    }
  }
  pushBrowser("Edge", join(local, "Microsoft", "Edge", "User Data"))
  pushBrowser("Chrome", join(local, "Google", "Chrome", "User Data"))
  return out
}

/** 读浏览器的 AES 主密钥（Local State → DPAPI），按 userDir 缓存 */
const keyCache = new Map()
function browserCryptKey(userDir) {
  const hit = keyCache.get(userDir)
  if (hit !== undefined) return hit
  let key = null
  try {
    const localState = JSON.parse(readFileSync(join(userDir, "Local State"), "utf8"))
    const enc = localState?.os_crypt?.encrypted_key
    if (typeof enc === "string" && enc.length > 10) {
      const blob = Buffer.from(enc, "base64")
      // 前 5 字节是 "DPAPI" 前缀
      if (blob.length > 5 && blob.toString("ascii", 0, 5) === "DPAPI") {
        key = Buffer.from(dpapiUnprotectBase64(blob.subarray(5).toString("base64")), "base64")
      }
    }
  } catch {
    key = null
  }
  keyCache.set(userDir, key)
  return key
}

/** v10 cookie：3 字节前缀 + 12 字节 nonce + 密文 + 16 字节 tag，AES-256-GCM，无 AAD */
function decryptCookieV10(encrypted, key) {
  if (!key || encrypted.length < 3 + 12 + 16) return null
  const prefix = encrypted.toString("ascii", 0, 3)
  if (prefix !== "v10" && prefix !== "v11") return null
  try {
    const nonce = encrypted.subarray(3, 15)
    const tag = encrypted.subarray(encrypted.length - 16)
    const data = encrypted.subarray(15, encrypted.length - 16)
    const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, nonce)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8")
  } catch {
    return null
  }
}

/** 测试钩子：注入假的 key 解密器 */
export function _setCryptKeyResolverForTest(fn) {
  _resolveKey = fn
}
/** 测试钩子：直接暴露 profile 读取器 */
export const _readForTest = readPerchCookiesFromProfile
let _resolveKey = null

/**
 * 从一个 profile 的 cookie 库里抓 perchai.app 的 cookie。
 * @returns {Promise<{name:string,value:string,path:string}[]>}
 */
export async function readPerchCookiesFromProfile(profileDir, { exists = existsSync } = {}) {
  const dbPath = exists(join(profileDir, "Network", "Cookies"))
    ? join(profileDir, "Network", "Cookies")
    : exists(join(profileDir, "Cookies"))
      ? join(profileDir, "Cookies")
      : null
  if (!dbPath) return []

  // SQLite 正被浏览器锁定：先复制到临时目录再读
  const dir = mkdtempSync(join(tmpdir(), "magpie-perchai-cookies-"))
  const copy = join(dir, "Cookies")
  try {
    copyFileSync(dbPath, copy)
    for (const suffix of ["-wal", "-shm"]) {
      const side = dbPath + suffix
      if (exists(side)) { try { copyFileSync(side, copy + suffix) } catch {} }
    }
    const db = await openSqlite(copy)
    const where = "host_key IN (?, ?, ?) OR host_key LIKE ?"
    const args = [PERCH_HOST, `.${PERCH_HOST}`, `chat.${PERCH_HOST}`, `%.${PERCH_HOST}`]
    let rows
    try {
      // host_key 精确匹配 + 父域前缀，**不要**只写 LIKE '%perchai.app'
      // （那会命中 evilperchai.app；SQL 与 isPerchCookie 的口径必须一致）
      try {
        rows = db.prepare(`SELECT name, value, encrypted_value, host_key, path, expires_utc FROM cookies WHERE ${where}`).all(...args)
      } catch {
        // 老/精简 schema 没有 expires_utc（测试夹具就是这种）
        rows = db.prepare(`SELECT name, value, encrypted_value, host_key, path FROM cookies WHERE ${where}`).all(...args)
      }
    } finally {
      try { db.close() } catch {}
    }

    const userDir = profileDir.replace(/[\\/](?:Default|Profile \d+)[\\/]?$/i, "")
    const key = _resolveKey ? _resolveKey(userDir) : browserCryptKey(userDir)

    const out = []
    let encryptedRows = 0
    let v20Rows = 0
    for (const row of rows) {
      const name = String(row.name ?? "")
      if (!name) continue
      if (!isPerchHost(String(row.host_key ?? ""))) continue // SQL 与 JS 同一口径，双保险
      let value = String(row.value ?? "")
      if (!value) {
        const enc = row.encrypted_value
        if (enc) {
          encryptedRows += 1
          const buf = Buffer.isBuffer(enc) ? enc : Buffer.from(enc)
          if (buf.length >= 3 && buf.toString("ascii", 0, 3) === "v20") v20Rows += 1
          const plain = decryptCookieV10(buf, key)
          if (plain) value = plain
        }
      }
      if (value) {
        const expires = chromeExpiryToMs(row.expires_utc)
        out.push({ name, value, path: String(row.path ?? "/"), ...(expires ? { expires } : {}) })
      }
    }
    if (!out.length && encryptedRows > 0) {
      const err = new Error(
        v20Rows > 0
          ? `${v20Rows} 条 cookie 使用 App-Bound Encryption (v20)，Chrome 127+ 默认保护，无法离线解密`
          : "cookie 存在但无法解密（可能是密钥不匹配）",
      )
      err.code = "EBUSY_COOKIES"
      throw err
    }
    return out
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

/** 把 profile cookie 列表拼成 Cookie 头（路径长的在前） */
export function cookieHeaderFromCookies(list) {
  const sorted = [...(list ?? [])].sort((a, b) => String(b.path ?? "/").length - String(a.path ?? "/").length)
  return sorted.map((c) => `${c.name}=${c.value}`).join("; ")
}

/** SQL 与 JS 必须同一口径：host_key 属于 perchai.app 域树才算（排除 evilperchai.app） */
export function isPerchHost(hostKey, hostname = APP_HOST) {
  const d = String(hostKey ?? "").replace(/^\./, "").toLowerCase()
  const h = String(hostname).toLowerCase()
  if (!d || !h) return false
  return d === h || h.endsWith(`.${d}`)
}

/** Chrome 的 expires_utc：1601 起的微秒 → epoch ms；0/无效返回 undefined（会话 cookie） */
export function chromeExpiryToMs(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return undefined
  const ms = Math.round(n / 1000 - 11_644_473_600_000)
  return ms > Date.now() ? ms : undefined
}

/** 会话 cookie 里最早的到期时间（ms），用于可选的提前续登 */
export function cookieExpiryOf(list) {
  let min = Infinity
  for (const c of list ?? []) {
    if (!SESSION_COOKIE_RE.test(String(c?.name ?? ""))) continue
    const e = Number(c?.expires)
    if (!Number.isFinite(e) || e <= 0) continue
    const ms = e < 1e11 ? e * 1000 : e
    if (ms > Date.now() && ms < min) min = ms
  }
  return Number.isFinite(min) ? min : undefined
}

/**
 * 路径 A：扫本机所有浏览器 profile，返回第一个能通过验证的 Cookie 串。
 * @param {(cookie:string)=>Promise<{ok:boolean,status:number,error?:string}>} verify
 * @returns {Promise<{cookie:string, label:string, cookies:number}>}
 */
export async function importFromBrowser(verify, { signal } = {}) {
  if (process.platform !== "win32") throw new Error("「从本机浏览器导入」目前只支持 Windows，请改用浏览器登录。")
  const profiles = browserProfileDirs()
  if (!profiles.length) throw new Error("本机没有找到 Chrome / Edge 的用户数据目录。")

  const failures = []
  for (const p of profiles) {
    if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { name: "AbortError" })
    let cookies = []
    try {
      cookies = await readPerchCookiesFromProfile(p.profileDir)
    } catch (err) {
      if (err?.code === "EBUSY" || err?.code === "EBUSY_COOKIES") {
        // cookie 库被运行中的浏览器锁定，或全部 v20 加密 —— 给出可操作提示
        failures.push(`${p.label}: ${err.code === "EBUSY" ? "cookie 库被锁定，请先完全退出该浏览器" : String(err.message).slice(0, 120)}`)
      } else {
        failures.push(`${p.label}: ${String(err?.message ?? err).slice(0, 120)}`)
      }
      continue
    }
    if (!cookies.length) continue
    const cookie = cookieHeaderFromCookies(cookies)
    if (!cookie) continue
    if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { name: "AbortError" })
    const v = await verify(cookie).catch((err) => ({ ok: false, status: 0, error: String(err?.message ?? err) }))
    if (v.ok) {
      return {
        cookie,
        label: p.label,
        cookies: cookies.length,
        expiresAt: cookieExpiryOf(cookies),
        email: v.email,
        plan: v.plan,
      }
    }
    if (v.status === 401 || v.status === 403) failures.push(`${p.label}: cookie 已过期或不含 Perch 会话`)
    else failures.push(`${p.label}: ${v.error ?? `HTTP ${v.status}`}`)
  }
  throw new Error(
    "本机浏览器里没有可用的 Perch AI 登录态。" +
      "Chrome 127+ 的 cookie 受 App-Bound Encryption 保护时也读不出来。" +
      (failures.length ? `（${failures.join("；")}）` : "") +
      " 请先在日常浏览器里登录 chat.perchai.app，或改用「浏览器登录」。"
  )
}

// ═══ 路径 B：Perch 软件（客户端 / CLI） ══════════════════════════════

const PERCH_PROCESSES = [
  "Perch.exe",
  "perch.exe",
  "PerchAI.exe",
  "Perch.exe-*",
  "PerchTerminal.exe",
  "perch-cli.exe",
  "Perch Desktop.exe",
]

function findPerchPids() {
  const pids = []
  for (const name of PERCH_PROCESSES) {
    try {
      const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
      })
      for (const m of out.matchAll(/"[^"]+","(\d+)"/g)) pids.push(Number(m[1]))
    } catch {
      /* 没装 / 没跑 */
    }
  }
  return [...new Set(pids)]
}

/** C# 内存扫描器 —— 全 ASCII，参考 magpie-ref-1111 的实测实现 */
const CS = `
using System;
using System.Text;
using System.Runtime.InteropServices;

public class PerchMemScan
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(int access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern int VirtualQueryEx(IntPtr h, IntPtr addr, ref MBI mbi, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);

    [StructLayout(LayoutKind.Sequential)]
    public struct MBI
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public uint Pad1;
        public UIntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
        public uint Pad2;
    }

    private static bool Readable(uint p)
    {
        switch (p)
        {
            case 0x02: case 0x04: case 0x06: case 0x08:
            case 0x20: case 0x40: case 0x80:
            case 0x42: case 0x44: case 0x60: case 0x62: case 0x64:
                return true;
            default:
                return false;
        }
    }

    public static string Scan(int pid, string needle)
    {
        IntPtr h = OpenProcess(0x0410, false, pid);
        if (h == IntPtr.Zero) return string.Empty;

        StringBuilder sb = new StringBuilder();
        long addr = 0;
        MBI mbi = new MBI();
        const long MAX_REGION = 64L * 1024 * 1024;
        const long MAX_TOTAL = 256L * 1024 * 1024;
        const int WINDOW = 65536;
        long totalRead = 0;

        while (VirtualQueryEx(h, new IntPtr(addr), ref mbi, Marshal.SizeOf(typeof(MBI))) != 0)
        {
            long size = (long)mbi.RegionSize.ToUInt64();
            if (mbi.State == 0x1000 && size > 0 && size < MAX_REGION && Readable(mbi.Protect))
            {
                byte[] buf = new byte[size];
                IntPtr read;
                if (ReadProcessMemory(h, new IntPtr(addr), buf, (int)size, out read))
                {
                    totalRead += (int)size;
                    string s = Encoding.UTF8.GetString(buf, 0, (int)read);
                    int idx = s.IndexOf(needle, StringComparison.Ordinal);
                    if (idx >= 0)
                    {
                        int start = Math.Max(0, idx - 4096);
                        int len = Math.Min(WINDOW, s.Length - start);
                        if (len > 0) sb.Append(s.Substring(start, len));
                        if (sb.Length > 4 * 1024 * 1024) break;
                    }
                }
            }
            addr += size;
            if (addr > 0x7FFFFFFFFFFFL) break;
            if (totalRead >= MAX_TOTAL) break;
        }
        CloseHandle(h);
        return sb.ToString();
    }
}
`

const SCAN_PS1 = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -Path (Join-Path $PSScriptRoot 'Scan.cs')",
  "$text = [PerchMemScan]::Scan($args[0], $args[1])",
  "$b = [System.Text.Encoding]::UTF8.GetBytes($text)",
  "[Console]::Out.Write([Convert]::ToBase64String($b))",
  "",
].join("\r\n")

function scanProcessFor(pid, needle) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-perchai-scan-"))
  try {
    writeFileSync(join(dir, "Scan.cs"), CS, "utf8")
    writeFileSync(join(dir, "run.ps1"), SCAN_PS1, "utf8")
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "run.ps1"), String(pid), String(needle)],
      { encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    ).trim()
    return out ? Buffer.from(out, "base64").toString("utf8") : ""
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

/** Perch 软件 / CLI 可能放登录态的目录 */
function perchConfigDirs({ env = process.env, exists = existsSync } = {}) {
  const dirs = [
    join(env.APPDATA ?? "", "Perch"),
    join(env.APPDATA ?? "", "perch"),
    join(env.APPDATA ?? "", "PerchAI"),
    join(env.APPDATA ?? "", "Perch Terminal"),
    join(env.LOCALAPPDATA ?? "", "Perch"),
    join(env.LOCALAPPDATA ?? "", "perch"),
    join(env.LOCALAPPDATA ?? "", "PerchAI"),
    join(env.USERPROFILE ?? "", ".perch"),
    join(env.USERPROFILE ?? "", ".perchai"),
    join(env.USERPROFILE ?? "", ".config", "perch"),
  ]
  return dirs.filter((d) => d && exists(d))
}

function jsonFilesUnder(dir, depth = 2) {
  const out = []
  const walk = (d, level) => {
    if (level > depth) return
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isFile() && /\.(json|jsonc|txt)$/i.test(e.name)) out.push(join(d, e.name))
      else if (e.isDirectory() && !/^(Cache|Code Cache|GPUCache|logs|Log)/i.test(e.name)) walk(join(d, e.name), level + 1)
    }
  }
  walk(dir, 0)
  return out.slice(0, 200)
}

/**
 * 从扫到的文本里抠 Perch 登录凭据。
 * @param {string} text
 * @returns {{authMode:"bearer"|"cookie", secret:string, hint:string}|null}
 */
export function parsePerchAuthText(text) {
  if (!text) return null
  // 形态 1：Authorization: Bearer <token>（CLI model-proxy）
  const bearer = /Authorization["']?\s*[:=,]\s*["']?Bearer\s+([A-Za-z0-9._\-]{20,512})["']?/i.exec(text)
    ?? /Bearer\s+(eyJ[A-Za-z0-9._\-]{20,})/.exec(text)
  if (bearer) return { authMode: "bearer", secret: bearer[1], hint: "process-bearer" }

  // 形态 2：结构化 JSON 的 access_token
  const json = /"access[_-]?token"\s*:\s*"([A-Za-z0-9._\-]{20,512})"/i.exec(text)
  if (json) return { authMode: "bearer", secret: json[1], hint: "process-json-token" }

  // 形态 3：整段 Cookie 头（含 Perch 会话特征）
  const cookie = /Cookie\s*:\s*([^\r\n"']{30,4000})/i.exec(text)
  if (cookie && /sb-|__host-|__secure-|perch/i.test(cookie[1])) {
    return { authMode: "cookie", secret: cookie[1].trim(), hint: "process-cookie" }
  }
  return null
}

/**
 * 路径 B：从 Perch 客户端 / CLI 读取登录态（内存 + 配置文件）。
 * @param {(secret:string, authMode:string)=>Promise<{ok:boolean,status:number,error?:string}>} verify
 */
export async function importFromPerchApp(verify, { signal } = {}) {
  if (process.platform !== "win32") throw new Error("「从 Perch 软件导入」目前只支持 Windows，请改用浏览器登录。")

  const attempts = []

  // ① 进程内存：每个 PID 只扫一次（0.1.0 是 3 个 needle × 每 PID 各起一次 PowerShell，
  //    单次超时 180s，最坏要等十几分钟）。这里用最特异的 needle 一次扫完再在 JS 里找。
  for (const pid of findPerchPids()) {
    if (signal?.aborted) throw Object.assign(new Error("登录已取消"), { name: "AbortError" })
    let text = ""
    try {
      text = scanProcessFor(pid, "chat.perchai.app")
    } catch (err) {
      attempts.push(`pid ${pid}: ${String(err?.message ?? err).slice(0, 100)}`)
      continue
    }
    const found = parsePerchAuthText(text)
    if (found) {
      const v = await verify(found.secret, found.authMode).catch((err) => ({ ok: false, status: 0, error: String(err?.message ?? err) }))
      if (v.ok) return { ...found, source: `进程 pid ${pid}` }
      attempts.push(`pid ${pid} (${found.hint}): ${v.status === 401 ? "凭据已过期" : v.error ?? `HTTP ${v.status}`}`)
    }
  }

  // ② 配置文件
  for (const dir of perchConfigDirs()) {
    for (const file of jsonFilesUnder(dir)) {
      let text = ""
      try { text = readFileSync(file, "utf8") } catch { continue }
      if (!/perchai|access[_-]?token|bearer/i.test(text)) continue
      const found = parsePerchAuthText(text)
      if (!found) continue
      const v = await verify(found.secret, found.authMode).catch((err) => ({ ok: false, status: 0, error: String(err?.message ?? err) }))
      if (v.ok) return { ...found, source: file }
      attempts.push(`${file}: ${v.status === 401 ? "凭据已过期" : v.error ?? `HTTP ${v.status}`}`)
    }
  }

  throw new Error(
    "本机没有找到已登录的 Perch 软件（客户端 / CLI）。" +
      "请先打开 Perch 并登录一次，或改用「浏览器登录」。" +
      (attempts.length ? `（${attempts.slice(0, 4).join("；")}）` : "")
  )
}

export const _internal = {
  PERCH_HOST,
  dpapiUnprotectBase64,
  decryptCookieV10,
  parsePerchAuthText,
  cookieHeaderFromCookies,
  browserProfileDirs,
  findPerchPids,
}
