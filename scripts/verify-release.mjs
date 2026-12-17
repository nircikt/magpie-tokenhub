// 发布门：把「发布到 GitHub / 推到 magpie」之前最容易漏的七件事变成可执行检查。
// 用法：node scripts/verify-release.mjs [root] [tag] [spec]
import { readFileSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(process.argv[2] ?? ".")
const tag = (process.argv[3] ?? "").trim()
const spec = (process.argv[4] ?? "").trim()
const read = (p) => readFileSync(join(root, p), "utf8")
const pkg = JSON.parse(read("package.json").replace(/^\uFEFF/, ""))

const results = []
const ok = (name, pass, note = "") => results.push({ name, pass: Boolean(pass), note })

// 1) 版本四处一致：package / README / CHANGELOG / registry
const readme = read("README.md")
const changelog = read("CHANGELOG.md")
const registry = JSON.parse(read("registry-entry.json").replace(/^\uFEFF/, ""))
ok("① 版本四处一致", pkg.version && readme.includes(`\`${pkg.version}\``) && changelog.includes(`## ${pkg.version}`) && registry.version === pkg.version,
  `package=${pkg.version} registry=${registry.version}`)

// 2) 交付骨架齐全
const required = ["index.mjs", "src", "tests", "scripts", "README.md", "CHANGELOG.md", "SPEC.md", "INTEGRATION.md", "ERROR-CODES.md", "LICENSE", "registry-entry.json", ".github/workflows/ci.yml"]
ok("② 交付骨架齐全", required.every((p) => existsSync(join(root, p))), required.filter((p) => !existsSync(join(root, p))).join(","))

// 3) 契约字段：magpie.name / maxConcurrency / auth.methods prompts / refreshLead
const auth = read("src/auth.mjs")
const context = read("src/context.mjs")
const methods = read("src/hooks/methods.mjs")
const leadMatch = auth.match(/REFRESH_LEAD_MS\s*=\s*(\d+)\s*\*\s*60_000/)
const guardMatch = read("src/hooks/refresh.mjs").match(/REFRESH_LEAD_GUARD_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/)
const leadMin = Number(leadMatch?.[1] ?? 0)
const guardMin = Number(guardMatch?.[1] ?? 0)
// 并发运行时侧的夹取边界：**只读源码做断言**（不 import 后改 env，env 是进程级的）。
//   · 静态声明恒为 1（package.json，上面已校验）
//   · 默认/非法值回退 1；夹取上界 4（只有四条车道）；主名空白回退旧名
const mcDefault1 = /if\s*\(\s*!Number\.isFinite\(n\)\s*\|\|\s*n\s*<\s*1\s*\)\s*return\s+1\b/.test(context)
const mcClamp4 = /return\s+Math\.min\(\s*4\s*,/.test(context)
const mcAlias = /envAlias\(\s*"TOKENHUB_MAX_CONCURRENCY"\s*,\s*"ORCATERM_MAX_CONCURRENCY"\s*\)/.test(context)
ok("③ magpie 契约字段", pkg.name === "magpie-tokenhub" && registry.package === "magpie-tokenhub" && registry.name === "TokenHub" && registry.providers?.includes("tokenhub") && pkg.magpie?.name === "TokenHub" && pkg.magpie?.providers?.tokenhub?.id === "tokenhub" && pkg.magpie?.maxConcurrency === 1 && /maxConcurrency:\s*opts\.maxConcurrency/.test(auth) && /normalizeOptions\(options\)/.test(auth) && /export const MAX_CONCURRENCY/.test(context) && mcDefault1 && mcClamp4 && mcAlias && leadMin > 0 && leadMin <= 90 && guardMin > leadMin && /type:\s*"api"[\s\S]*?prompts:/.test(methods) && /type:\s*"password"/.test(methods),
  // 并发只有一处真相：package.json 声明默认值 1（静态），auth 读 context.MAX_CONCURRENCY（默认 1，env 可放开到 4）
  `lead=${leadMin}min guard=${guardMin}min（guard 必须 > lead，否则到点那次会被自己的新鲜度短路）; maxConcurrency package=${pkg.magpie?.maxConcurrency} auth=MAX_CONCURRENCY（默认1=${mcDefault1} 上界4=${mcClamp4} 旧名回退=${mcAlias}）; cookie prompt=${/type:\s*"password"/.test(methods)}`)

// 4) 错误分流：终局码 + 429 优先 + retry-after
const errors = read("src/errors.mjs")
const loader = read("src/hooks/loader.mjs")
ok("④ 错误分流", ["SESSION_EXPIRED", "INVALID_REFRESH_TOKEN", "OAUTH_SESSION_REQUIRED", "TOKEN_EXPIRED"].every((s) => errors.includes(s)) && /!limited/.test(loader) && /retry-after/i.test(loader) && /MAX_FETCH_ATTEMPTS\s*=\s*1/.test(loader))

// 5) refresh 语义：JWT 排除 / refreshToken 分流 / kept / terminal
const refresh = read("src/hooks/refresh.mjs")
const wechat = read("src/login/wechat.mjs")
ok("⑤ refresh 语义", /!looksLikeAccessToken\(s\)/.test(refresh) && /looksLikeRefreshToken\(s\)/.test(refresh) && /client:\s*"desktop"/.test(wechat) && /\{ refreshToken: rt \}/.test(wechat) && /signIn:\s*"kept"/.test(refresh) && /fatal\.signIn\s*=\s*"expired"/.test(refresh) && !/REFRESH_LEAD_GUARD_MS\s*=\s*60\s*\*/.test(refresh),
  `长效 refreshToken 链路=${/client:\s*"desktop"/.test(wechat)}`)

// 6) 源码编码干净（与 check.mjs 同规则，这里做发布前复核）
const exts = /\.(mjs|js|json|md|yml|yaml|html|css)$/i
const stack = [root]
const files = []
while (stack.length) {
  const dir = stack.pop()
  for (const e of (await import("node:fs")).readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    const p = join(dir, e.name)
    if (e.isDirectory()) stack.push(p)
    else if (exts.test(e.name)) files.push(p)
  }
}
const dirty = files.filter((p) => {
  const t = readFileSync(p, "utf8")
  return t.includes("\uFFFD") || [...t].some((ch) => { const c = ch.charCodeAt(0); return c < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r" })
})
ok("⑥ 源码编码干净", dirty.length === 0, dirty.map((p) => p.slice(root.length)).join(","))

// 7) tag/spec 对齐（没给就记 skip，不算失败）
// 社区 registry 投稿需去掉 registry-entry.json 的 version（由社区 registry 分配），
// 但本地自检仍保留它，门①照常校验；这里只放行带 #sha 的 pin 形式。
const tagOk = tag ? tag.replace(/^v/, "") === pkg.version : null
const specOk = spec ? /^github:nircikt\/magpie-tokenhub(#[0-9a-f]{7,40})?$/.test(spec) : null
ok("⑦ tag/spec 对齐", tagOk !== false && specOk !== false, tag ? `tag=${tag} spec=${spec || "(skip)"}` : "未提供 tag/spec，跳过对齐")

let fail = 0
for (const r of results) {
  if (r.pass === false) fail += 1
  console.log(`  ${r.pass === true ? "✓" : r.pass === null ? "·" : "✗"} ${r.name}${r.note ? ` — ${r.note}` : ""}`)
}
console.log(`\n  发布门：${results.length - fail}/${results.length} 通过\n`)
process.exit(fail ? 1 : 0)
