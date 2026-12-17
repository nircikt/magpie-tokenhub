// 宿主契约漂移门（本地可选；CI 没有 magpie 时自动 SKIP）
//
// 只做两件事：
//   1. `magpie --version` 不低于插件开发基线；
//   2. `magpie --help` 仍包含插件依赖的 CLI 面（plugin options / model api / gateway-key concurrency）。
//
// 用法：node scripts/check-host.mjs [baseline]

import { spawnSync } from "node:child_process"

const baseline = String(process.argv[2] ?? "0.1.6649").trim()
const run = (args) => spawnSync("magpie", args, { encoding: "utf8", timeout: 15_000 })
const fail = (msg) => {
  console.error(`✗ ${msg}`)
  process.exitCode = 1
}

const versionRun = run(["--version"])
if (versionRun.error || versionRun.status !== 0) {
  console.log("… magpie 不在 PATH，跳过宿主契约门（CI 正常行为）")
  process.exit(0)
}
const versionText = `${versionRun.stdout ?? ""} ${versionRun.stderr ?? ""}`.trim()
const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionText)
if (!match) {
  fail(`无法从 magpie --version 解析版本：${versionText.slice(0, 120)}`)
} else {
  const at = (m) => Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3])
  const base = /^(\d+)\.(\d+)\.(\d+)/.exec(baseline)
  const current = at(match)
  const want = base ? at(base) : 0
  if (current < want) fail(`magpie ${match[0]} 低于基线 ${baseline}`)
  else console.log(`✓ magpie ${match[0]} ≥ ${baseline}`)
}

const helpRun = run(["--help"])
const help = `${helpRun.stdout ?? ""}${helpRun.stderr ?? ""}`
const pluginHelpRun = run(["plugin", "--help"])
const pluginHelp = `${pluginHelpRun.stdout ?? ""}${pluginHelpRun.stderr ?? ""}`
const required = [
  ["plugin options", "plugin options <name>", pluginHelp],
  ["model api", "model api <provider/model>"],
  ["gateway-key concurrency", "gateway-key concurrency"],
  ["plugin autoupdate", "plugin autoupdate <name>", pluginHelp],
]
for (const [name, needle, source = help] of required) {
  if (!source.includes(needle)) fail(`magpie --help 缺少 ${name}`)
  else console.log(`✓ ${name}`)
}

if (!process.exitCode) console.log("\n宿主契约门：通过")
