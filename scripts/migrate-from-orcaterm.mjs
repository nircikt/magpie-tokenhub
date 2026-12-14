// 一次性装机脚本：把已登录的 orcaterm 凭据复制到 tokenhub（同一账号、同一上游协议）
// 用法：node scripts/migrate-from-orcaterm.mjs [providerId] [--dry]
// ⚠ 只在本机执行；不打印任何凭据值。
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const target = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "tokenhub"
const dry = process.argv.includes("--dry")
const dir = process.env.MAGPIE_HOME || join(homedir(), ".config", "magpie")
const file = join(dir, "plugin-auth.json")

if (!existsSync(file)) {
  console.error(`找不到 ${file}`)
  process.exit(1)
}

const raw = readFileSync(file, "utf8")
const json = JSON.parse(raw)
const source = json.orcaterm
if (!source) {
  console.error("plugin-auth.json 里没有 orcaterm 凭据，请先 `magpie plugin login orcaterm`")
  process.exit(1)
}

const shaped = (entry, kind) => ({
  ...entry,
  metadata: { ...(entry.metadata ?? {}), kind: entry.metadata?.kind ?? kind },
})
const value = shaped(structuredClone(source), "oauth")
const before = JSON.stringify(json[target] ?? null)
json[target] = value
const after = JSON.stringify(value)

const brief = (entry) => {
  const m = entry?.metadata ?? {}
  return {
    type: entry?.type,
    kind: m.kind,
    accountId: entry?.accountId,
    hasAccess: typeof entry?.access === "string" && entry.access.length > 20,
    hasRefresh: typeof entry?.refresh === "string" && entry.refresh.length > 10,
    expiresInMin: entry?.expires ? Math.round((Number(entry.expires) - Date.now()) / 60000) : null,
    signIn: entry?.signIn,
  }
}

console.log(`源 orcaterm：`, brief(source))
console.log(`目标 ${target} 现状：`, before === "null" ? "(无)" : brief(JSON.parse(before)))
if (dry) {
  console.log("--dry：不写盘。")
  process.exit(0)
}
if (before === after) {
  console.log("目标已一致，无需写入。")
  process.exit(0)
}

copyFileSync(file, `${file}.bak-tokenhub-migrate`)
writeFileSync(file, JSON.stringify(json, null, 2), "utf8")
const check = JSON.parse(readFileSync(file, "utf8"))[target]
console.log(`已写入 ${target}：`, brief(check))
