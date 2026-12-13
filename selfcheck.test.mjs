// 交付自检门：直接跑 scripts/check.mjs，确保 manifest / 契约形状 / 编码纪律没退化。
// 这条测试的价值在于「check 脚本本身也被测试覆盖」，避免门禁写坏了还静默通过。
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))

test("scripts/check.mjs 全过", { timeout: 120_000 }, () => {
  const out = execFileSync(process.execPath, [join(root, "scripts", "check.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 100_000,
    windowsHide: true,
  })
  assert.match(out, /check: \d+ pass, 0 fail/)
  assert.doesNotMatch(out, /FAIL/)
})
