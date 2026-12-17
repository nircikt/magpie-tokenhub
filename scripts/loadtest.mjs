// 真实上游压测（默认 dry-run；必须显式 --yes 才会发请求）
//
// 用法：
//   TOKENHUB_AUTH_FILE=/path/to/plugin-auth.json node scripts/loadtest.mjs --yes [--max 30] [--levels 1,2,4,8]
//
// 只读 plugin-auth.json 里的 tokenhub 账号，不打印任何 token/cookie。
// 默认总请求数上限 30；超过直接拒绝，避免烧额度/触发风控。

import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const valueOf = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
if (!has("--yes")) {
  console.log("dry-run：加 --yes 才会真正请求上游。")
  console.log("用法：TOKENHUB_AUTH_FILE=<plugin-auth.json> node scripts/loadtest.mjs --yes [--max 30] [--levels 1,2,4,8]")
  process.exit(0)
}

const authFile = process.env.TOKENHUB_AUTH_FILE || valueOf("--auth", "")
if (!authFile) {
  console.error("缺少 TOKENHUB_AUTH_FILE（或 --auth <file>）")
  process.exit(2)
}
const levels = String(valueOf("--levels", "1,2,4,8"))
  .split(",")
  .map((x) => Number(x.trim()))
  .filter((n) => Number.isInteger(n) && n > 0 && n <= 32)
const maxRequests = Math.max(1, Number(valueOf("--max", "30")) || 30)
const total = levels.reduce((a, b) => a + b, 0)
if (!levels.length) {
  console.error("--levels 必须是非空的正整数列表")
  process.exit(2)
}
if (total > maxRequests) {
  console.error(`本次计划 ${total} 次，超过 --max ${maxRequests}；请降低 levels 或显式调高 max`)
  process.exit(2)
}

const { loaderHook } = await import(new URL("../src/hooks/loader.mjs", import.meta.url).href)
const all = JSON.parse(readFileSync(resolve(authFile), "utf8"))
const key = Object.keys(all).find((k) => /^tokenhub(#|$)/.test(k))
if (!key) {
  console.error("plugin-auth.json 里没有 tokenhub 账号")
  process.exit(2)
}
const auth = all[key]
const AGENTS = ["orcaterm", "ssl", "cvm", "lighthouse"]
const MODEL = "TokenHub/deepseek-v4-flash"
process.env.TOKENHUB_AGENT_ROTATION = "0"

function parseCode(text) {
  const s = String(text ?? "").trim()
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s)
      return String(j?.error?.code ?? j?.code ?? "")
    } catch {}
  }
  for (const block of s.split("\n\n")) {
    if (!block.startsWith("data: ")) continue
    const payload = block.slice(6).trim()
    if (!payload || payload === "[DONE]") continue
    try {
      const j = JSON.parse(payload)
      if (j?.error) return String(j.error.code ?? "")
    } catch {}
  }
  return ""
}

async function one(id, agent) {
  const built = await loaderHook({}, { minIntervalMs: 0, sessionMode: "fresh", remoteImages: false })(async () => auth)
  const started = performance.now()
  try {
    const res = await built.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: `${agent}/${MODEL}`,
        stream: true,
        max_tokens: 32,
        messages: [{ role: "user", content: `只回复 OK。编号 ${id}` }],
      }),
    })
    const code = parseCode(await res.text())
    return { agent, status: res.status, code, ms: Math.round(performance.now() - started), scope: res.headers.get("x-tokenhub-rate-scope") || "" }
  } catch (err) {
    return { agent, status: 0, code: err?.code || err?.name || "THROW", ms: Math.round(performance.now() - started), scope: "" }
  }
}

const pct = (xs, p) => {
  const a = [...xs].sort((x, y) => x - y)
  return a.length ? a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))] : 0
}

console.log(`real upstream load test · account=${auth.accountId ?? key} · model=${MODEL} · total=${total}`)
for (const level of levels) {
  const rows = await Promise.all(Array.from({ length: level }, (_, i) => one(`${level}-${i}`, AGENTS[i % AGENTS.length])))
  const ok = rows.filter((r) => r.status === 200 && !r.code).length
  const r429 = rows.filter((r) => r.status === 429 || r.code === "429").length
  const lat = rows.map((r) => r.ms)
  console.log(`c=${String(level).padStart(2)} ok=${ok}/${level} 429=${r429} p50=${pct(lat, 0.5)}ms p95=${pct(lat, 0.95)}ms`)
  if (r429) console.log(`        429 scope=${[...new Set(rows.filter((r) => r.status === 429).map((r) => r.scope))].join(",") || "-"}`)
}
