#!/usr/bin/env node
// magpie-tokenhub 的交付面自检 —— 可执行版的规定
//
//   node scripts/check.mjs                 # 检查本插件，退出码 0 = 通过 / 1 = 失败
//   node scripts/check.mjs --write         # 按 src/context.mjs 重写 README 的两个生成块
//   node scripts/check.mjs ../别的插件      # 检查另一份目录
//
// 为什么要有它：SPEC 第 5 节是纪律，纪律写在 md 里只有认真的人会看；写成断言，谁都绕不过去。
// 它是给**作者自己**用的自查表，也是 CI 卡门用的那个东西：绿了说明这份插件符合 magpie 的
// 插件契约、文档也没跟代码脱节，可以放心装。
//
// 两条设计约束（别在改这个文件时破掉）：
//   1. 零依赖、单文件 —— 插件运行时零依赖，自检不该先要求 npm install。只用 node: 内置模块。
//   2. **抽不到就 fail，不许静默兜底** —— 文档停在旧值的唯一原因，就是「抽不到时给了个默认值」。
//      宁可红一条让人来看，也不要绿着糊过去。
//
// 退出码只有两种语义：0 = 没有 ✗（警告不算），1 = 至少一条 ✗。

import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ARGS = process.argv.slice(2)
const WRITE = ARGS.includes("--write")
const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const EXPLICIT_ROOT = ARGS.find((a) => !a.startsWith("--"))
/**
 * 目标插件根。优先级：显式参数 > 本脚本所属的插件根 > cwd。
 *
 * 为什么脚本自身位置优先于 cwd：从仓库外 `node <repo>/scripts/check.mjs` 调用时 cwd 不是插件根，
 * 只认 cwd 会对着外层目录报一串假失败（基线 check.mjs 就踩过这个坑，加的是反方向的兜底）。
 * 要检查别的目录，永远显式传参数。
 */
const ROOT = EXPLICIT_ROOT
  ? resolve(EXPLICIT_ROOT)
  : existsSync(join(SCRIPT_ROOT, "package.json"))
    ? SCRIPT_ROOT
    : resolve(".")

// ── 结果收集 ─────────────────────────────────────────────────────────

const results = []
let GROUP = ""
function grp(name) {
  GROUP = name
}
function ok(cond, name, note, fix) {
  const pass = Boolean(cond)
  results.push({ level: pass ? "pass" : "fail", group: GROUP, name, note, fix })
  return pass
}
function warn(cond, name, note, fix) {
  const pass = Boolean(cond)
  results.push({ level: pass ? "pass" : "warn", group: GROUP, name, note, fix })
  return pass
}

const rel = (p) => String(p).slice(ROOT.length).replace(/^[\\/]/, "")
const readText = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null)
const parseJson = (p) => {
  try {
    return { value: JSON.parse(readText(p).replace(/^\uFEFF/, "")), error: "" }
  } catch (e) {
    return { value: null, error: String(e?.message ?? e) }
  }
}
function walk(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

// ── ① 文件与骨架 ─────────────────────────────────────────────────────

grp("① 文件与骨架")

const REQUIRED_FILES = [
  "package.json",
  "index.mjs",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "registry-entry.json",
  ".gitignore",
  ".github/workflows/ci.yml",
  "scripts/check.mjs",
  "INTEGRATION.md",
]
{
  const missing = REQUIRED_FILES.filter((f) => !existsSync(join(ROOT, f)))
  ok(missing.length === 0, `${REQUIRED_FILES.length} 份交付文件齐全`, `缺：${missing.join("、") || "(无)"}`)
}

const pkgPath = join(ROOT, "package.json")
let pkg = null
if (ok(existsSync(pkgPath), "package.json 存在", "插件必须是一个 npm 包")) {
  const parsed = parseJson(pkgPath)
  if (ok(!parsed.error, "package.json 可解析", parsed.error)) pkg = parsed.value
}

// LICENSE：GitHub 靠它认许可，卡片才有「许可」那一格
const licText = readText(join(ROOT, "LICENSE"))
if (licText !== null) {
  ok(/Permission is hereby granted,\s*free of charge/i.test(licText),
    "LICENSE 是 MIT 正文",
    "归属说明别插进正文，否则 GitHub 返回 NOASSERTION")
  warn(!/^Portions of this/im.test(licText),
    "归属说明没有夹在 LICENSE 里",
    "夹了 GitHub 认不出 MIT",
    "挪到 NOTICE.md")
}

// .gitignore：插件目录常被 `magpie plugin add ./` 直接指过去，node_modules 别进库
const gitignore = readText(join(ROOT, ".gitignore"))
if (gitignore !== null) {
  ok(/^\s*node_modules\/?\s*$/m.test(gitignore),
    ".gitignore 忽略 node_modules",
    "有人会在插件目录里 npm i 之后 commit")
}

// ── ② package.json 身份 ──────────────────────────────────────────────

grp("② package.json 身份")

/** bun 用包名当依赖键：空格、中文、大写都不合法（`magpie plugin update` 会报
 *  `unrecognised dependency format: <名字>`）。形状对齐 magpie internal/plugin/store.go 的 pkgName。 */
const NPM_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const isDisplayName = (v) =>
  typeof v === "string" &&
  (/[\u3400-\u9fff]/.test(v) || /^[A-Za-z][A-Za-z0-9._ -]*$/.test(v.trim()))

const pkgName = typeof pkg?.name === "string" ? pkg.name : ""
if (pkg) {
  ok(pkgName.length > 0, "package.json 的 name 非空", "它同时是卡片标题、git 依赖键与 npm 包名")
  ok(NPM_NAME.test(pkgName), "package.json 的 name 是合法依赖键（slug）",
    `当前是 ${pkgName || "(空)"}`, "只允许小写字母、数字、. _ -（可带 @scope/）")
  ok(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? ""),
    "version 是语义化版本", "更新检测靠比版本号；不合法就一直显示「有新版」", `现在是 ${pkg.version}`)
  ok(typeof pkg.description === "string" && pkg.description.length >= 20,
    "description 说清楚了签入什么", "发现页只显示这一行")
  ok(pkg.type === "module", "type 是 module", "magpie 用 import() 加载，commonjs 会失败")
  ok(pkg.license === "MIT", "license 是 MIT", "社区默认许可", `现在是 ${pkg.license}`)

  const kw = Array.isArray(pkg.keywords) ? pkg.keywords.map((k) => String(k).toLowerCase()) : []
  ok(kw.includes("magpie"), "keywords 含 magpie", "社区按这个收")
  ok(kw.some((k) => k === "plugin" || k === "auth" || k === "provider"),
    "keywords 含 plugin / auth / provider 之一", `现在是 ${kw.join(",") || "(空)"}`)

  const entryDecl = pkg.main ?? (typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.["."]?.import ?? pkg.exports?.["."])
  ok(Boolean(entryDecl), "声明了入口（main 或 exports）", "否则 magpie 猜不到从哪加载")
  ok(Array.isArray(pkg.files) && pkg.files.length > 0,
    "files 白名单非空", "不写就把整个仓库（含测试、截图）发到 npm")

  // 身份是硬事实，不是风格问题：包名 / 仓库地址一漂，`magpie plugin add github:…` 与
  // registry 投稿就指向别的东西（或 404），而卡片上看起来一切正常。
  ok(pkgName === "magpie-tokenhub", "包名是 magpie-tokenhub",
    "改了包名等于换了一个插件：已装账号、registry 条目、CI 徽章全部对不上", `现在是 ${pkgName || "(空)"}`)
  const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url
  ok(typeof repoUrl === "string" && /github\.com[/:]nircikt\/magpie-tokenhub(?:\.git)?$/i.test(repoUrl.trim()),
    "仓库地址是 github.com/nircikt/magpie-tokenhub",
    "marketplace / 源码链接 / 更新检测都读它", `现在是 ${String(repoUrl ?? "(未设置)")}`)
}

// ── ③ magpie 元数据 ──────────────────────────────────────────────────

grp("③ magpie 元数据")

if (pkg) {
  const meta = pkg.magpie ?? {}
  ok(isDisplayName(meta.name), "magpie.name 是显示名",
    "空名会让插件卡片没标题；纯 ASCII 或中英双语都可",
    `现在是「${meta.name ?? "(未设置)"}」，例：TokenHub`)
  ok(meta.name === "TokenHub", "magpie.name 是 TokenHub",
    "卡片标题就是它；与 registry-entry.json / README 抬头必须是同一个名字", `现在是「${meta.name ?? "(未设置)"}」`)

  // 图标两个位置各管一块：magpie.icon 决定插件卡片，auth.icon 到不了那里（最常漏的一条）
  const icon = meta.icon
  if (icon) {
    ok(/^(https:\/\/|data:image\/)/i.test(icon),
      "magpie.icon 以 https:// 或 data:image/ 开头", "magpie 只认这两种（ownIcon）",
      `现在是 ${String(icon).slice(0, 40)}…`)
    // 1 MiB；超了会被静默丢掉，卡片回退成灰方块
    ok(String(icon).length <= 1_048_576, "magpie.icon ≤ 1 MB",
      `现在是 ${Math.round(String(icon).length / 1024)} KB`)
  } else {
    warn(false, "magpie.icon 已设置",
      "插件卡片（列表那一行、详情页左上角）只认它",
      "把 auth.icon 那份 data URI 抄进 package.json 的 magpie.icon")
  }

  const mc = meta.maxConcurrency
  ok(mc === undefined || (Number.isInteger(mc) && mc >= 1 && mc <= 1000),
    "magpie.maxConcurrency 是 1-1000 的整数或未设置", "超出范围会被忽略", `现在是 ${mc}`)
  // 默认 1：实测并发 2 时上游 5 秒后 ECONNRESET 并发中的那个请求，改回 1 连测 6 次全过。
  // 车道轮换是**同一请求内顺序换道**，不吃并发宽度；放开走 TOKENHUB_MAX_CONCURRENCY=2..4。
  // ⚠ 这里只校验**静态声明**（package.json 读不到环境变量）：运行时 auth.maxConcurrency 读的是
  //   src/context.mjs 的 MAX_CONCURRENCY，env 能临时放开到 2–4，所以「两处必须相等」不成立。
  //   运行时那一侧的默认 1 / 上界 4 由 ⑤ 里的源码断言守着（不 import、不改 env）。
  ok(mc === 1, "magpie.maxConcurrency = 1（静态声明恒为 1；env 只能临时放开）",
    "静态声明必须是 1，否则与 context.MAX_CONCURRENCY 的默认值打架", `现在是 ${mc}`)

  // providers 段是宿主的注册面：键就是 provider id，id/name 必须自洽
  const providers = meta.providers && typeof meta.providers === "object" ? meta.providers : {}
  const providerKeys = Object.keys(providers)
  ok(providerKeys.includes("tokenhub"), "magpie.providers 声明了 tokenhub",
    `声明了：${providerKeys.join(", ") || "(空)"}`)
  ok(providers.tokenhub?.id === "tokenhub", "magpie.providers.tokenhub.id = tokenhub",
    "键与 id 不一致会让宿主注册出一个找不到的 provider", `现在是 ${providers.tokenhub?.id ?? "(无)"}`)
  ok(providers.tokenhub?.name === "TokenHub", "magpie.providers.tokenhub.name = TokenHub",
    "卡片上的 provider 名读它", `现在是「${providers.tokenhub?.name ?? "(无)"}」`)

  // 卡片上的「承载」徽章由注册的 provider 名派生（magpie ≥ 0.1.1744），这个字段宿主从不读
  warn(meta.carries === undefined, "没有已作废的 magpie.carries",
    "徽章由注册的 provider 名派生，这个字段宿主不读", "删掉 magpie.carries")
}

// ── ④ 入口形状 ───────────────────────────────────────────────────────
//
// 官方原话：模块导出的**每个函数**都会被当作插件调用。所以入口里不许有辅助函数 —— 这条不查出来，
// 装上去会多出一堆假供应商（基线插件的历史事故）。

grp("④ 入口形状")

const entryDecl = pkg
  ? pkg.main ?? (typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.["."]?.import ?? pkg.exports?.["."])
  : null
const entryFile = entryDecl ? join(ROOT, String(entryDecl)) : null
let mod = null
let modErr = ""

if (ok(Boolean(entryFile) && existsSync(entryFile), `入口文件存在：${entryDecl ?? "(未声明)"}`)) {
  try {
    mod = await import(pathToFileURL(entryFile).href)
  } catch (e) {
    modErr = String(e?.message ?? e)
  }
  if (ok(!modErr, "入口能被 import", "加载失败 = 插件完全不工作", modErr.slice(0, 400))) {
    const fns = Object.entries(mod).filter(([, v]) => typeof v === "function")
    const others = Object.entries(mod).filter(([k, v]) => k !== "default" && typeof v !== "function")

    ok(fns.length === 1, "入口只导出一个函数（其余只能是对象）",
      `导出了 ${fns.length} 个函数：${fns.map(([k]) => k).join(", ") || "(无)"}；`
      + "每个导出函数都会被 magpie 当成一个插件",
      "把辅助函数挂到 _internal 这类对象上再导出")

    const notObject = others.filter(([, v]) => v === null || typeof v !== "object")
    ok(notObject.length === 0, "其余导出都是对象（不会被当成插件）",
      `非对象导出：${notObject.map(([k, v]) => `${k}=${typeof v}`).join(", ") || "(无)"}`)

    const [fnName, fn] = fns[0] ?? ["(无)", null]
    let hooks = null
    if (fn) {
      try {
        hooks = await fn({ client: {}, directory: ROOT }, undefined)
      } catch (e) {
        ok(false, `导出函数 ${fnName} 能被调起来`, "加载时抛错会让整个插件宿主起不来",
          String(e?.message ?? e).slice(0, 300))
      }
    }
    if (hooks && typeof hooks === "object") {
      const keys = Object.keys(hooks)
      const known = keys.filter((k) => ["config", "auth", "provider", "chat.headers"].includes(k))
      ok(known.length > 0, `导出函数 ${fnName} 返回了钩子`, `拿到的键：${keys.join(",") || "(空)"}`)
      ok(keys.includes("config") && keys.includes("auth") && keys.includes("provider"),
        "config / auth / provider 三个钩子都在", `拿到的键：${keys.join(",")}`)

      ok(hooks.provider?.id === "tokenhub", "provider id = tokenhub",
        "id 一改，已有账号与路由组全部失联", `现在是 ${hooks.provider?.id ?? "(无)"}`)

      ok(typeof hooks.auth?.methods === "function" || Array.isArray(hooks.auth?.methods),
        "auth.methods 存在", "没有登录方式 = 用户没法签入")

      // README 承诺扫码、粘贴 Cookie 和导入登录态。这里按 id + label 认，不绑死 id 拼写。
      {
        const list = Array.isArray(hooks.auth?.methods) ? hooks.auth.methods : []
        const text = (m) => `${m?.id ?? ""} ${m?.label ?? ""}`
        const wanted = [
          [/扫码|qr/i, "扫码"],
          [/cookie|粘贴/i, "粘 cookie"],
          [/import|导入/i, "从浏览器导入"],
        ]
        const missing = wanted.filter(([re]) => !list.some((m) => re.test(text(m)))).map(([, what]) => what)
        ok(list.length >= 3 && missing.length === 0,
          "auth.methods 覆盖三种登录方式（扫码 / 粘 cookie / 从浏览器导入）",
          `现在 ${list.length} 种，缺：${missing.join("、") || "(无)"}`,
          "README 承诺的三种登录能力必须真的存在")
      }

      if (typeof hooks.config === "function") {
        const cfg = {}
        let cfgErr = ""
        try {
          await hooks.config(cfg)
        } catch (e) {
          cfgErr = String(e?.message ?? e)
        }
        if (ok(!cfgErr, "config 钩子能在空配置上执行", cfgErr.slice(0, 300),
          "未登录时 magpie 就是用空配置调它列模型")) {
          const declared = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {}
          const ids = Object.keys(declared)
          ok(ids.includes("tokenhub"), "config 里声明了 tokenhub 这一段",
            `声明了：${ids.join(", ") || "(空)"}`)

          const models = declared.tokenhub?.models
          const modelIds = models && typeof models === "object" ? Object.keys(models) : []
          // SPEC 铁律 1：config.models 必须有内容 —— 未登录时它决定 provider list 显示几个模型
          ok(modelIds.length > 0, "config.models 非空（未登录也有模型）",
            "空 = 界面上显示 0 models，用户以为插件坏了")
          ok(modelIds.length === 9, "模型数 = 9", `现在是 ${modelIds.length} 个：${modelIds.join(", ")}`)
          ok(isDisplayName(declared.tokenhub?.name), "config 的 provider 名是显示名",
            `现在是「${declared.tokenhub?.name ?? "(无)"}」`)
          ok(declared.tokenhub?.name === "TokenHub", "config 的 provider 名是 TokenHub",
            `现在是「${declared.tokenhub?.name ?? "(无)"}」`)
        }
      }
    }
  } else {
    // 入口加载不了时，上面那十几条「入口形状」一条都执行不到 —— 明说一句，
    // 免得「通过数很高」被读成「大部分都对」。
    warn(false, "入口相关检查被跳过（入口 import 失败）",
      "插件契约、provider id、config.models、模型数这几条都依赖入口能加载",
      "先把入口与 src/ 修好，这些断言才会真的跑起来")
  }
}

// ── ⑤ 源码常量（正则抽值，抽不到就 fail） ────────────────────────────
//
// README 里的数字写在 src/context.mjs 里。人手同步必然漂移，所以这里全部从源码抽。

grp("⑤ 源码常量")

const CTX_REL = "src/context.mjs"
const ctxPath = join(ROOT, CTX_REL)
const ctxSrc = readText(ctxPath)

/** 常量清单：need=true 的一条抽不到就 fail（README 的上游/硬限制表要用它们）。 */
const CONST_SPECS = [
  { key: "PROVIDER", kind: "string", need: true, what: "provider id" },
  // CHAT_URL 是**派生常量**：轮转后每条产品线一个 URL，所以源码里是
  // `chatUrlFor(DEFAULT_AGENT)` + 一个模板串，没有整段字面量。它的判据在下面单独写
  // （模板 + 派生关系 + 运行时值三方对齐），严格程度不低于「找字面量」。
  { key: "CHAT_URL", kind: "string", need: true, derive: "chat-url", what: "对话端点" },
  { key: "CAPI_URL", kind: "string", need: true, what: "额度端点（cookie 链路）" },
  { key: "DEFAULT_MODEL", kind: "string", need: true, what: "默认模型" },
  { key: "MAX_TOKENS_CAP", kind: "number", need: true, what: "单次输出上限" },
  { key: "CONTEXT_CHARS_LIMIT", kind: "number", need: true, what: "有效上下文字符数" },
  { key: "MIN_REQUEST_INTERVAL_MS", kind: "number", need: true, what: "同账号最小间隔" },
]

const DERIVED_KEYS = CONST_SPECS.filter((s) => s.derive).map((s) => s.key)

/**
 * 去掉全部注释。
 *
 * 为什么必须先去注释：`//` 注释里出现过的旧端点（例如「只写 name+mode 是残缺的形状」那段）
 * 会被后面的正则原样抓出来，于是 README 里出现一个源码里根本不存在的值 —— 这类假绿最难查。
 * 字符串里的 `//`（`https://…`）要保住，所以只在 `//` 前面不是 `:` / 引号时才当注释切。
 */
function stripAllComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => (line.trimStart().startsWith("//") ? "" : line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1")))
    .join("\n")
}

/**
 * 扫出所有 `const NAME = <字面量>`（字符串含跨行写法，数字含 `200_000` / `a * b` 写法）。
 *
 * ⚠ `const X =` 换行再接字符串（本仓库的 `CHAT_URL` 就是这么写的）必须能认，
 *   否则「抽不到」会被误判成「源码没这个常量」。
 * @returns {Map<string, {kind: "string"|"number", value: string|number, raw: string}>}
 */
function constLiterals(src) {
  const out = new Map()
  const head = /^[\t ]*(?:export[\t ]+)?const[\t ]+([A-Za-z_$][\w$]*)[\t ]*(?::[^=\n]+)?=[\t ]*/gm
  for (const m of src.matchAll(head)) {
    const name = m[1]
    if (out.has(name)) continue
    const rest = src.slice(m.index + m[0].length)

    const str = rest.match(/^\s*(["'`])([\s\S]*?)\1/)
    if (str) {
      out.set(name, { kind: "string", value: str[2], raw: str[0].trim() })
      continue
    }

    const num = rest.match(/^[\d_]+(?:\s*[*\/+\-]\s*[\d_]+)*/)
    if (!num) continue
    const tail = rest.slice(num[0].length).split("\n")[0].trim()
    // 后面还挂着别的运算/调用（例如 `8096 .toFixed()`）就不认，别猜
    if (tail && !/^[)\]};,]/.test(tail)) continue
    const value = evalArith(num[0])
    if (!Number.isFinite(value) || value <= 0) continue
    out.set(name, { kind: "number", value, raw: num[0].trim() })
  }
  return out
}

/** 只求值 + - * / 与数字字面量（含 200_000 这种下划线写法）；不 eval，避免把源码当代码跑。 */
function evalArith(expr) {
  const tokens = expr.replace(/_/g, "").replace(/\s+/g, "").match(/[\d.]+|[*/+-]/g) ?? []
  if (tokens.length === 0) return NaN
  let acc = Number(tokens[0])
  for (let i = 1; i + 1 < tokens.length; i += 2) {
    const v = Number(tokens[i + 1])
    if (tokens[i] === "*") acc *= v
    else if (tokens[i] === "/") acc /= v
    else if (tokens[i] === "+") acc += v
    else if (tokens[i] === "-") acc -= v
    else return NaN
  }
  return acc
}

/** 取一个常量。抽不到返回 ok:false —— **绝不返回默认值**，这是整份自检唯一的价值。 */
function pickConst(key, kind) {
  const hit = CTX_LITERALS.get(key)
  if (!hit) {
    return { ok: false, why: `在 ${CTX_REL} 里找不到 ${key} 的字面量定义（改名了？正则要跟着改）` }
  }
  if (hit.kind !== kind) {
    return { ok: false, why: `${key} 的类型变了：期望 ${kind}，实际是 ${hit.kind}（${hit.raw.slice(0, 40)}）` }
  }
  return { ok: true, value: hit.value, raw: hit.raw }
}

const CTX_CLEAN = ctxSrc === null ? null : stripAllComments(ctxSrc)
const CTX_LITERALS = CTX_CLEAN === null ? new Map() : constLiterals(CTX_CLEAN)

/**
 * 派生常量 `CHAT_URL` 的判据。
 *
 * 为什么不能「抽不到就当没有」：轮转之后每条产品线一个 URL，`CHAT_URL` 必然是
 * `chatUrlFor(<默认 agent>)` 的结果，源码里没有整段字面量。但它的每一条事实都必须能被抓：
 *   ① 模板串存在，且参数一个不少（`/chat?name=${…}&mode=0&csrfCode=&sseresume=true`）
 *   ② 默认值兜底写在模板里（`agent || DEFAULT_AGENT`）—— 少它就会出现 `name=undefined`
 *   ③ `CHAT_URL` 确实由 `chatUrlFor(<默认 agent 常量>)` 派生，不是另手写一条 URL
 *   ④ 运行时值 === 按模板拼出来的值（端点、参数、默认 agent 三者任一改动都会红）
 * 四条任一不成立都 fail，所以它比「找一条字面量」更严，不是放宽。
 *
 * @returns {{ok: boolean, value?: string, why?: string}}
 */
function deriveChatUrl(runtime) {
  const src = CTX_CLEAN ?? ""
  const problems = []

  const template = src.match(/`\$\{BASE_V1\}\/chat\?name=\$\{([^}]+)\}&mode=0&csrfCode=&sseresume=true`/)
  if (!template) {
    problems.push("找不到 `${BASE_V1}/chat?name=${…}&mode=0&csrfCode=&sseresume=true` 模板（参数一个都不能少）")
  } else if (!/\bDEFAULT_AGENT\b/.test(template[1])) {
    problems.push(`模板里的 agent 兜底必须是 DEFAULT_AGENT，现在是「${template[1].trim()}」（缺兜底会出现 name=undefined）`)
  }

  if (!/\bconst\s+CHAT_URL\s*=\s*chatUrlFor\(\s*DEFAULT_AGENT\s*\)/.test(src)) {
    problems.push("CHAT_URL 必须写成 `chatUrlFor(DEFAULT_AGENT)` 派生，不能另写一条 URL（也不能钉死别的产品线）")
  }

  const base = String(runtime?.BASE_V1 ?? "")
  const agent = String(runtime?.DEFAULT_AGENT ?? "")
  const expected = `${base}/chat?name=${agent}&mode=0&csrfCode=&sseresume=true`
  const value = String(runtime?.CHAT_URL ?? "")
  if (!base || !agent) problems.push("运行时导出缺 BASE_V1 / DEFAULT_AGENT，拼不出对话端点")
  else if (value !== expected) problems.push(`运行时 CHAT_URL 与模板拼出来的不一致：\n      实际：${value}\n      应为：${expected}`)

  return problems.length ? { ok: false, why: problems.join("\n      ") } : { ok: true, value }
}

const C = {}
if (ctxSrc !== null) {
  ok(true, `${CTX_REL} 存在`, "README 的端点表与硬限制表都从这里抽值")
  const bad = []
  for (const spec of CONST_SPECS) {
    if (spec.derive) continue // 派生常量：字面量抽不到是设计，判据在下面
    const got = pickConst(spec.key, spec.kind)
    if (got.ok) C[spec.key] = got.value
    else if (spec.need) bad.push(`${spec.what}（${spec.key}）：${got.why}`)
  }
  const literalCount = CONST_SPECS.length - DERIVED_KEYS.length
  ok(bad.length === 0, `${literalCount} 个必需常量都能从源码抽出（另 ${DERIVED_KEYS.length} 个派生常量单独校验）`,
    bad.join("\n      "))

  // 并发运行时侧的夹取边界 —— **只读源码做正则断言**（不 import 后改 env：env 是进程级的，
  // 改了会污染本文件里其它断言）。package.json 的静态声明恒为 1（② 已校验），这里守的是
  // 「env 放开之后也不会越过 4、非法值一定回退 1」，README 的产品线与限流小节写的就是这三条。
  {
    const src = CTX_CLEAN ?? ""
    const problems = []
    if (!/export\s+const\s+MAX_CONCURRENCY\s*=/.test(src)) {
      problems.push("找不到 `export const MAX_CONCURRENCY`")
    }
    if (!/if\s*\(\s*!Number\.isFinite\(n\)\s*\|\|\s*n\s*<\s*1\s*\)\s*return\s+1\b/.test(src)) {
      problems.push("默认/非法值必须回退 1：找不到 `if (!Number.isFinite(n) || n < 1) return 1`")
    }
    if (!/return\s+Math\.min\(\s*4\s*,/.test(src)) {
      problems.push("夹取上界必须是 4（只有四条车道）：找不到 `return Math.min(4, …)`")
    }
    if (!/envAlias\(\s*"TOKENHUB_MAX_CONCURRENCY"\s*,\s*"ORCATERM_MAX_CONCURRENCY"\s*\)/.test(src)) {
      problems.push("主名空白时必须回退旧名：找不到 `envAlias(\"TOKENHUB_MAX_CONCURRENCY\", \"ORCATERM_MAX_CONCURRENCY\")`")
    }
    ok(problems.length === 0,
      "context.MAX_CONCURRENCY：默认/非法回退 1、夹取上界 4、主名空白回退旧名",
      problems.join("\n      "),
      "改 src/context.mjs 的 MAX_CONCURRENCY 时同步改这里（README 的产品线与限流小节写的也是这三条）")
  }

  // auth 侧的并发必须读同一处真相（context.MAX_CONCURRENCY），不许自己写死数字
  {
    const authSrc = readText(join(ROOT, "src/auth.mjs"))
    if (authSrc !== null) {
      const clean = stripAllComments(authSrc)
      ok(/maxConcurrency:\s*MAX_CONCURRENCY\b/.test(clean) && /import\s*\{[^}]*\bMAX_CONCURRENCY\b[^}]*\}\s*from\s*["']\.\/context\.mjs["']/.test(clean),
        "auth.maxConcurrency 读 context.MAX_CONCURRENCY（并发只有一处真相）",
        "auth.mjs 里必须 `import { MAX_CONCURRENCY } from \"./context.mjs\"` 并写 `maxConcurrency: MAX_CONCURRENCY`")
    }
  }
} else {
  ok(false, `${CTX_REL} 存在`, "README 的端点表与硬限制表都从这里抽值")
}

// 正则抽出来的值必须等于运行时导出的值 —— 这能抓出正则抓错行（例如抓到注释里的旧值）
if (ctxSrc !== null && Object.keys(C).length > 0) {
  let ctxMod = null
  let importErr = ""
  try {
    ctxMod = await import(pathToFileURL(ctxPath).href)
  } catch (e) {
    importErr = String(e?.message ?? e)
  }
  if (ok(!importErr, `${CTX_REL} 能被 import`, "常量文件自身加载失败", importErr.slice(0, 300))) {
    const mismatched = []
    for (const spec of CONST_SPECS) {
      if (!(spec.key in C)) continue
      const runtime = spec.kind === "number" ? Number(ctxMod?.[spec.key]) : String(ctxMod?.[spec.key])
      if (runtime !== C[spec.key]) {
        mismatched.push(`${spec.key}：正则抽到 ${C[spec.key]}，运行时是 ${runtime}`)
      }
    }
    ok(mismatched.length === 0, "正则抽出的常量值 = 运行时导出值", mismatched.join("\n      "))

    const derived = deriveChatUrl(ctxMod)
    ok(derived.ok, "对话端点 CHAT_URL 由 chatUrlFor 模板派生，且与运行时值一致",
      derived.why, "模板 / 派生关系 / 运行时值三者必须同时对齐")
    if (derived.ok) {
      C.CHAT_URL = derived.value
      // 让 README 的上游表也能用它（scanUrlConsts 只认 CTX_LITERALS 里的 URL）
      CTX_LITERALS.set("CHAT_URL", { kind: "string", value: derived.value, raw: derived.value })
    }
  }

  if (typeof C.CHAT_URL === "string") {
    const missing = ["csrfCode=", "sseresume=true"].filter((p) => !C.CHAT_URL.includes(p))
    ok(missing.length === 0, "CHAT_URL 带全参数（csrfCode= 与 sseresume=true）",
      `缺 ${missing.join(" 与 ")}；只写 name+mode 是残缺的（INTEGRATION.md §1.1）`,
      `现在是 ${C.CHAT_URL}`)
  }
}

// 换 token 与额度两个 action 必须真的存在于 src/ 里（可能拼在调用处，不一定是一个 URL 常量）
{
  const srcFiles = existsSync(join(ROOT, "src")) ? walk(join(ROOT, "src")).filter((f) => /\.m?js$/.test(f)) : []
  const blob = srcFiles.map((f) => readText(f) ?? "").join("\n")
  const ACTIONS = [
    ["OAuthIssueAccessToken", "换 access token（新链路续期也走它）"],
    ["DescribeUserBillingStatus", "额度（hunyuan_ai 那一条）"],
  ]
  for (const [action, what] of ACTIONS) {
    ok(blob.includes(action), `src/ 里出现 ${action}`, `${what} —— 这条是 INTEGRATION.md 的整合结论，丢了就是协议理解退步`)
  }
}

// 9 个 wire id：命名空间前缀是全部差别（`glm-5.3` 会被拒成 LLM(x) is not loaded）。
// 只抽 SPECS 表那一段 —— 注释里举例出现过 `TokenHub/glm-5.3`，整文件扫会把它算成一条。
const WIRE_RE = /["'`]((?:TokenHub|Hunyuan3)\/[A-Za-z0-9._-]+)["'`]/g

/** 截出 `const SPECS = [ … ]` 那一段（按方括号配平；别名数组也是方括号，会自然配平）。 */
function specsRegion(src) {
  const at = src.search(/\bconst\s+SPECS\s*=/)
  if (at < 0) return null
  const open = src.indexOf("[", at)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === "[") depth++
    else if (src[i] === "]") {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  return null
}

let wireIds = []
if (CTX_CLEAN !== null) {
  const region = specsRegion(CTX_CLEAN)
  const seen = new Set()
  for (const m of (region ?? "").matchAll(WIRE_RE)) {
    if (seen.has(m[1])) continue
    seen.add(m[1])
    wireIds.push(m[1])
  }
  ok(wireIds.length === 9, "从源码的 SPECS 表抽出 9 个带命名空间的 wire id",
    `抽到 ${wireIds.length} 个：${wireIds.join(", ") || "(无)"}；`
    + "只认 TokenHub/ 与 Hunyuan3/ 两种前缀")
}

// 运行时 modelSpecs()：README 的模型表用它渲染（展示名/思考/上下文只有运行时才知道）
let specs = null
{
  const ctxModExists = existsSync(ctxPath)
  if (ctxModExists) {
    try {
      const ctxMod = await import(pathToFileURL(ctxPath).href)
      if (typeof ctxMod.modelSpecs === "function") specs = ctxMod.modelSpecs()
    } catch {
      // 上面已经报过了
    }
  }
  ok(Array.isArray(specs) && specs.length === 9, "modelSpecs() 返回 9 条",
    `现在是 ${Array.isArray(specs) ? specs.length : "(不可用)"} 条`)
  if (Array.isArray(specs) && wireIds.length === 9) {
    const runtimeIds = specs.map((s) => String(s.id))
    ok(runtimeIds.join("|") === wireIds.join("|"),
      "modelSpecs() 的 id 顺序 = 正则抽出的 wire id 顺序",
      `运行时：${runtimeIds.join(", ")}\n      正则：${wireIds.join(", ")}`)
  }
}

// ── README 生成块：上游端点 / 硬限制 ─────────────────────────────────
//
// 端点表整张从 src/context.mjs 的 URL 常量渲染，硬限制表从数字常量渲染。
// `--write` 重写块内容；check 模式只比对，不一致就 fail 并给出修复命令。

const MARK = (id) => ({
  begin: `<!-- BEGIN GENERATED:${id} 由 scripts/check.mjs 生成，勿手改 -->`,
  end: `<!-- END GENERATED:${id} -->`,
})

function blockBody(text, id) {
  const { begin, end } = MARK(id)
  const b = text.indexOf(begin)
  const e = text.indexOf(end)
  if (b < 0 || e < 0) return { error: `README 里缺少标记块 ${id}（BEGIN / END 必须成对出现）` }
  if (e < b) return { error: `标记块 ${id} 的 END 在 BEGIN 之前` }
  return { body: text.slice(b + begin.length, e).replace(/^\n+/, "").replace(/\n+$/, "") }
}

function replaceBlock(text, id, body) {
  const { begin, end } = MARK(id)
  const b = text.indexOf(begin)
  const e = text.indexOf(end)
  if (b < 0 || e < 0) throw new Error(`README 里缺少标记块 ${id}（BEGIN / END 必须成对出现）`)
  if (e < b) throw new Error(`标记块 ${id} 的 END 在 BEGIN 之前`)
  return text.slice(0, b + begin.length) + "\n" + body + "\n" + text.slice(e)
}

/** 取源码里所有 URL 形式的字符串常量（含 `${OTHER}` 拼接），引用递归解析成实际值。 */
function scanUrlConsts() {
  const list = []
  for (const [name, lit] of CTX_LITERALS) {
    if (lit.kind !== "string") continue
    if (!/^(https?:\/\/|\$\{)/.test(lit.value)) continue
    list.push({ name, raw: lit.value })
  }
  for (const c of list) {
    let v = c.raw
    for (let i = 0; i < 6; i++) {
      const next = v.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (all, k) => {
        const ref = CTX_LITERALS.get(k)
        return ref && ref.kind === "string" ? ref.value : all
      })
      if (next === v) break
      v = next
    }
    c.value = v
  }
  return list
}

/** 语义槽：标签用文档语言写，值一律来自常量。 */
const URL_SLOTS = [
  { label: "对话端点", test: (v) => /lightai\.cloud\.tencent\.com\/assistant\/chat/.test(v) },
  { label: "换 access token", test: (v) => v.includes("OAuthIssueAccessToken") },
  { label: "额度（cookie 链路）", test: (v) => /api\.orcaterm\.cloud\.tencent\.com/.test(v) },
  { label: "额度（OAuth 链路）", test: (v) => /^https?:\/\/orcaterm\.com\b/.test(v) },
]

function renderUpstreamTable() {
  const urls = scanUrlConsts()
  const lines = ["| 项 | 值 | 常量 |", "|---|---|---|"]
  const used = new Set()
  for (const slot of URL_SLOTS) {
    const hit = urls.find((c) => !used.has(c.name) && slot.test(c.value))
    if (!hit) continue
    used.add(hit.name)
    lines.push(`| ${slot.label} | \`${hit.value}\` | \`${hit.name}\` |`)
  }
  if (typeof C.PROVIDER === "string") lines.push(`| provider id | \`${C.PROVIDER}\` | \`PROVIDER\` |`)
  if (typeof C.DEFAULT_MODEL === "string") lines.push(`| 默认模型 | \`${C.DEFAULT_MODEL}\` | \`DEFAULT_MODEL\` |`)
  if (typeof C.MAX_TOKENS_CAP === "number") {
    lines.push(`| 单次输出上限 | \`max_tokens\` 最多 \`${C.MAX_TOKENS_CAP}\`，超出夹紧不发上游 | \`MAX_TOKENS_CAP\` |`)
  }
  if (typeof C.CONTEXT_CHARS_LIMIT === "number") {
    const wan = C.CONTEXT_CHARS_LIMIT / 10000
    const wanText = Number.isInteger(wan) ? `${wan} 万` : `${wan.toFixed(1)} 万`
    lines.push(`| 有效上下文 | \`${C.CONTEXT_CHARS_LIMIT}\` 字符（约 ${wanText}字符），超出丢中间 | \`CONTEXT_CHARS_LIMIT\` |`)
  }
  if (typeof C.MIN_REQUEST_INTERVAL_MS === "number") {
    const perMin = 60000 / C.MIN_REQUEST_INTERVAL_MS
    const perMinText = Number.isInteger(perMin) ? String(perMin) : perMin.toFixed(1)
    // 间隔是按**车道**（账号 + agent）算的，四条道各有自己的窗口 —— 别再写成「每账号」
    lines.push(`| 同车道最小间隔 | \`${C.MIN_REQUEST_INTERVAL_MS}\` ms，即 \`${perMinText}\` 次每分钟每车道（账号 + agent） | \`MIN_REQUEST_INTERVAL_MS\` |`)
  }
  for (const c of urls) {
    if (used.has(c.name)) continue
    used.add(c.name)
    lines.push(`| 其他端点 | \`${c.value}\` | \`${c.name}\` |`)
  }
  return lines.join("\n")
}

function renderModelTable() {
  const lines = ["| 上游 model | 展示名 | 倍率 | 思考 | 上下文 |", "|---|---|---|---|---|"]
  for (const s of specs ?? []) {
    lines.push(`| \`${s.id}\` | ${s.name} | ${s.rate === undefined ? "未公开" : `${s.rate.toFixed(2)}x`} | ${s.thinking ? "✓" : "—"} | \`${s.context}\` |`)
  }
  return lines.join("\n")
}

const BLOCKS = { "upstream-table": renderUpstreamTable, "model-table": renderModelTable }

// ── ⑥ 文档一致性 ─────────────────────────────────────────────────────

grp("⑥ 文档一致性")

const readmePath = join(ROOT, "README.md")
// ⚠ 换行必须先归一成 LF 再比。渲染块恒为 LF，而 CI 在 Windows runner 上 checkout
//   可能落成 CRLF —— 不归一会「本地绿、CI 红」，而且报错只说"第 N 行不一致"，
//   肉眼看两行一模一样，最容易白耗半天。（首次上 CI 就踩了这条，两个生成块都红。）
let readme = readText(readmePath).replace(/\r\n/g, "\n")

// --write 是唯一的写入路径：源码都抽不出来时拒绝写，免得把 README 刷成空表
if (WRITE) {
  const why = typeof C.MAX_TOKENS_CAP !== "number"
    ? `${CTX_REL} 的常量抽不全`
    : wireIds.length !== 9
      ? "wire id 不是 9 个"
      : specs === null
        ? "modelSpecs() 不可用"
        : ""
  if (why) {
    console.error(`✗ 拒绝写入 README：${why}（先让 src/ 就位，别把文档刷成空表）`)
    process.exit(1)
  }
}

if (readme !== null) {
  // 版本号四处一致：package.json · README 抬头 · CHANGELOG · registry-entry.json 的 version。
  // 手工同步必然漂移。（CHANGELOG 与 registry 条目各自在下面单独校验。）
  const head = readme.match(/^>\s*`(\d+\.\d+\.\d+[^`]*)`/m)
  if (ok(Boolean(head), "README 抬头写了版本号", undefined, "形如 > `0.1.0` · provider id 固定为 …")) {
    ok(pkg ? head[1] === pkg.version : false, "README 的版本与 package.json 一致",
      `README 是 ${head[1]}，package.json 是 ${pkg?.version ?? "(读不到)"}`)
  }

  if (WRITE) {
    let out = readme
    const changed = []
    for (const [id, render] of Object.entries(BLOCKS)) {
      const before = blockBody(out, id)
      const body = render()
      if (before.error) throw new Error(before.error)
      if (before.body !== body) changed.push(id)
      out = replaceBlock(out, id, body)
    }
    if (out === readme) {
      console.log("  README 已是最新（两个生成块与源码一致）")
    } else {
      writeFileSync(readmePath, out)
      readme = out
      console.log(`  ✓ 已按源码重写 README 的生成块：${changed.join("、")}`)
    }
  } else {
    for (const [id, render] of Object.entries(BLOCKS)) {
      const cur = blockBody(readme, id)
      if (!ok(!cur.error, `README 有生成块 ${id}`, cur.error,
        "从本仓库 README 复制那对 BEGIN/END 注释")) {
        continue
      }
      const want = render()
      let diff = ""
      if (cur.body !== want) {
        const a = cur.body.split("\n")
        const b = want.split("\n")
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
          if (a[i] !== b[i]) {
            diff = `第 ${i + 1} 行不一致\n      现在：${a[i] ?? "(缺行)"}\n      应为：${b[i] ?? "(多行)"}`
            break
          }
        }
      }
      ok(!diff, `README 的 ${id} 与源码一致`, diff, "node scripts/check.mjs --write")
    }
  }

  // 模型表首列必须与源码的 9 个 wire id 逐行一致（手改表格是最常见的漂移形态）
  {
    const cur = blockBody(readme, "model-table")
    if (!cur.error) {
      const ids = [...cur.body.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1])
      ok(wireIds.length === 9 && ids.join("|") === wireIds.join("|"),
        "README 模型表的 9 个 wire id 与源码逐行一致",
        `README：${ids.join(", ") || "(空)"}\n      源码：${wireIds.join(", ") || "(抽不到)"}`,
        "node scripts/check.mjs --write")
    }
  }

  // 免责与凭据面 —— 这三句是「用户读完知道自己在拿什么去换什么」的全部
  const mustSay = [
    { test: /TokenHub/.test(readme), name: "README 写明产品名 TokenHub" },
    { test: /tokenhub/.test(readme), name: "README 写明 provider id tokenhub" },
    { test: /非官方/.test(readme), name: "README 声明了「非官方插件」" },
    { test: /与腾讯云[^\n]{0,20}无关|和腾讯云[^\n]{0,20}无关/.test(readme), name: "README 声明了「与腾讯云无关」" },
    { test: /等同(整个)?腾讯云控制台登录态|等于(整个)?腾讯云控制台登录态/.test(readme),
      name: "README 写明 uin + skey 等同控制台登录态" },
    { test: /__Secure-ot_session/.test(readme), name: "README 提到新一代凭据 __Secure-ot_session" },
    { test: /OAuthIssueAccessToken/.test(readme), name: "README 提到换取方式 OAuthIssueAccessToken" },
    { test: /仅\s*OrcaTerm|只有\s*OrcaTerm/.test(readme), name: "README 写明新链路权限面仅 OrcaTerm" },
    { test: /权限面/.test(readme) && /有效期/.test(readme), name: "README 有凭据对比表（有效期 / 权限面两列）" },
    { test: /X-OrcaTerm-Action/.test(readme) && /X-OrcaTerm-Bridge/.test(readme) && /X-OrcaTerm-Unsupported-Tools/.test(readme),
      name: "README 的响应头小节覆盖三个 X-OrcaTerm-* 头" },
    { test: /隐私/.test(readme), name: "README 有隐私说明" },
    { test: /emphasisPrompt/.test(readme), name: "README 提到 emphasisPrompt 是未公开字段" },
    { test: /action"?\s*:\s*"?review|action:"review"|review/.test(readme), name: "README 写明上游不执行工具、只发 review" },
    { test: /图片仅部分模型|部分模型支持图片|部分模型.*图片/.test(readme), name: "README 写明图片仅部分模型支持" },
    { test: /协议会变|上游协议会变|接口会变/.test(readme), name: "README 写明上游协议会变" },
  ]
  for (const item of mustSay) ok(item.test, item.name, "读者看完这条才知道自己在换什么、丢什么")

  const CODES = ["NEED_UIN_AND_SKEY", "VERIFY_SKEY_UIN_FAILED", "429", "10050000"]
  const missingCode = CODES.filter((c) => !readme.includes(c))
  ok(missingCode.length === 0, "README 错误对照表覆盖四个错误码",
    `缺：${missingCode.join(", ") || "(无)"}`)

  // 环境变量是最容易被漏掉的一类：新增一个开关，README 里没人会想起来补。
  //
  // 三种写法都要认（改名后主名是 TOKENHUB_*，老名字 ORCATERM_* 只作别名）：
  //   · 直接写 `TOKENHUB_X` / `ORCATERM_X`
  //   · `envAny("X")` —— 运行时才拼成 TOKENHUB_X 与 ORCATERM_X
  // 判据统一按**主名** TOKENHUB_X 是否出现在 README 里，别名的那一节也必须在（两代名字都写进文档）。
  {
    const primaries = new Set()
    const legacy = new Set()
    const srcDir = join(ROOT, "src")
    if (existsSync(srcDir)) {
      for (const f of walk(srcDir)) {
        if (!/\.m?js$/.test(f)) continue
        const text = readText(f) ?? ""
        for (const m of text.matchAll(/\bTOKENHUB_([A-Z0-9_]+)/g)) primaries.add(m[1])
        for (const m of text.matchAll(/\bORCATERM_([A-Z0-9_]+)/g)) legacy.add(m[1])
        for (const m of text.matchAll(/\benvAny\(\s*"([A-Z0-9_]+)"/g)) primaries.add(m[1])
      }
    }
    if (primaries.size > 0) {
      const lost = [...primaries].filter((n) => !readme.includes(`TOKENHUB_${n}`))
      ok(lost.length === 0, `${primaries.size} 个 TOKENHUB_* 环境变量都在 README 里提到`,
        `缺：${lost.map((n) => `TOKENHUB_${n}`).join("、")}`,
        "在 README「环境变量」里补一句，别让开关只存在于代码里")
    }
    if (legacy.size > 0) {
      const lost = [...legacy].filter((n) => !readme.includes(`ORCATERM_${n}`))
      ok(lost.length === 0, `${legacy.size} 个旧的 ORCATERM_* 别名也在 README 里提到`,
        `缺：${lost.map((n) => `ORCATERM_${n}`).join("、")}`,
        "老配置能继续用是承诺，承诺必须写在文档里")
    }
  }
} else {
  ok(false, "README.md 存在", "文档是交付面的一半")
}

const changelog = readText(join(ROOT, "CHANGELOG.md"))
if (changelog !== null && pkg?.version) {
  ok(new RegExp(`^##\\s+${pkg.version.replace(/\./g, "\\.")}\\b`, "m").test(changelog),
    `CHANGELOG 有 ${pkg.version} 这一节`, "发版说明从它抽；没有就等于没写更新说明")
  // 改名后最容易漏的一处：CHANGELOG 里还是旧产品名，用户翻更新说明时对不上卡片标题
  ok(/TokenHub/.test(changelog), "CHANGELOG 提到 TokenHub（不是旧产品名）",
    "更新说明是用户唯一会读的历史；名字对不上等于换了个插件")
} else if (changelog === null) {
  ok(false, "CHANGELOG.md 存在", "更新说明是交付面的一部分")
}

// INTEGRATION.md 是四个参考仓库的整合结论；被删掉或被「重写」时，那几条协议理解就悄悄丢了
const integ = readText(join(ROOT, "INTEGRATION.md"))
if (ok(integ !== null, "INTEGRATION.md 存在", "整合结论是这本插件区别于其它反代的地方")) {
  const REPOS = [
    ["lyp0709/orcaterm-model-proxy", "dsh"],
    ["hey7195/orcaterm_proxy", "py"],
    ["ZFXing-lite/orcaterm2api", "go2"],
    ["JoneMini/orcabridge", "bridge"],
    ["hg1048596-pixel/opencode-orcaterm-auth", "mag"],
  ]
  const lost = REPOS.filter(([repo]) => !integ.includes(repo)).map(([repo, code]) => `${code} = ${repo}`)
  ok(lost.length === 0, "INTEGRATION.md 提到 5 个参考仓库名", `缺：${lost.join("、") || "(无)"}`)
}

// ── ⑦ registry 条目 ──────────────────────────────────────────────────
//
// 条目是提交给 magpie-community/plugins 的那份 JSON，不属于运行时 ——
// 插件不许把条目写进 magpie 的市场缓存（按包名 merge 会把 registry 条目盖掉）。

grp("⑦ registry 条目")

const regPath = join(ROOT, "registry-entry.json")
const regParsed = existsSync(regPath) ? parseJson(regPath) : { value: null, error: "文件不存在" }
if (ok(!regParsed.error, "registry-entry.json 是合法 JSON", regParsed.error)) {
  const entry = regParsed.value
  ok(pkg ? entry.version === pkg.version : false, "registry 条目的 version 与 package.json 一致",
    `条目是 ${entry.version}，package.json 是 ${pkg?.version ?? "(读不到)"}`)
  ok(pkg ? entry.package === pkg.name : false, "registry 条目的 package 与 package.json 的 name 一致",
    `条目是 ${entry.package}，包名是 ${pkg?.name ?? "(读不到)"}`,
    "不一致会让市场认错包")
  ok(Array.isArray(entry.providers) && entry.providers.includes("tokenhub"),
    "registry 条目的 providers 含 tokenhub", `现在是 ${JSON.stringify(entry.providers)}`)
  ok(isDisplayName(entry.name), "registry 条目的 name 是显示名",
    `现在是「${entry.name ?? "(无)"}」`)
  ok(Boolean(entry.summary && typeof entry.summary.zh === "string" && typeof entry.summary.en === "string"),
    "registry 条目有中英双语 summary", "市场按语言取值；缺一边等于少一半用户")
}

// ── ⑧ CI 与敏感信息 ──────────────────────────────────────────────────

grp("⑧ CI 与敏感信息")

const ciPath = join(ROOT, ".github/workflows/ci.yml")
const ci = readText(ciPath)
if (ok(ci !== null, "CI 工作流存在", "没有 CI 就没有人替你跑这些断言")) {
  ok(/windows-latest/.test(ci) && /ubuntu-latest/.test(ci),
    "CI 覆盖 windows-latest 与 ubuntu-latest", "只在一边绿 = 另一边没人验证")
  ok(/(?:node-version|node):\s*\[?\s*['"]?22\b/.test(ci), "CI 用 node 22", "package.json 的 engines 只承诺 22 / 24")
  ok(/scripts\/check\.mjs/.test(ci), "CI 跑 scripts/check.mjs", "自检不进 CI 等于没有")
  ok(/node\s+--test/.test(ci), "CI 跑 node --test", "行为正确性靠它")
}

// 别人会 fork、会 PR。真 token 混进来一次就是一次泄露。
const SUSPECT = [
  [/eyJhbGciOiJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{20,}/, "看起来像真的 JWT"],
  [/[Cc]:[\\/]Users[\\/][A-Za-z0-9._-]+/, "硬编码的本机用户路径"],
]
{
  const hits = []
  for (const target of ["index.mjs", "src", "scripts", "tests", "README.md", "INTEGRATION.md", "CHANGELOG.md", "registry-entry.json"]) {
    const p = join(ROOT, target)
    if (!existsSync(p)) continue
    const files = statSync(p).isDirectory() ? walk(p) : [p]
    for (const f of files) {
      if (!/\.(m?js|json|md)$/.test(f)) continue
      const text = readText(f) ?? ""
      for (const [re, why] of SUSPECT) {
        const m = text.match(re)
        if (!m) continue
        const hit = m[0]
        if (/fake|example|placeholder|占位|demo|deadbeef|test-jwt/i.test(hit)) continue
        hits.push(`${rel(f)}: ${why}（${hit.slice(0, 44)}）`)
      }
    }
  }
  for (const why of new Set(SUSPECT.map((s) => s[1]))) {
    const mine = hits.filter((h) => h.includes(why))
    ok(mine.length === 0, `敏感信息扫描：没有${why}`, mine.join("\n      "),
      why.includes("路径") ? "换成 join(homedir(), ...)" : "换成占位符")
  }
}

// ── 输出 ─────────────────────────────────────────────────────────────

const COLOR = !process.env.NO_COLOR && Boolean(process.stdout.isTTY)
const mark = {
  pass: COLOR ? "\x1b[32m✓\x1b[0m" : "✓",
  fail: COLOR ? "\x1b[31m✗\x1b[0m" : "✗",
  warn: COLOR ? "\x1b[33m!\x1b[0m" : "!",
}

console.log(`\n插件交付面检查 · ${ROOT}\n`)
let lastGroup = ""
for (const r of results) {
  if (r.group !== lastGroup) {
    console.log(`  ${r.group}`)
    lastGroup = r.group
  }
  console.log(`    ${mark[r.level]} ${r.name}`)
  if (r.level !== "pass" && r.note) console.log(`        ${r.note}`)
  if (r.level !== "pass" && r.fix) console.log(`        → ${r.fix}`)
}

const fails = results.filter((r) => r.level === "fail")
const warns = results.filter((r) => r.level === "warn")
const passes = results.filter((r) => r.level === "pass")

// 交付前编码扫描：U+FFFD 说明源码/文档已经被替换字符污染；C0（除 \t\n\r）说明混进了控制字符。
// 放在汇总前，让这两项也算进「通过/失败」而不是只写日志。
grp("⑧ 编码完整性")
const SOURCE_EXT = /\.(mjs|js|json|md|yml|yaml|html|css)$/i
const ALL_FILES = walk(ROOT)
let encodingBad = 0
for (const p of ALL_FILES) {
  if (!SOURCE_EXT.test(p)) continue
  const text = readText(p)
  if (text === null) continue
  const bad = []
  if (text.includes("\uFFFD")) bad.push("U+FFFD 替换字符")
  const c0 = [...text].find((ch) => {
    const c = ch.charCodeAt(0)
    return c < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r"
  })
  if (c0) bad.push(`C0 控制字符 U+${c0.charCodeAt(0).toString(16).toUpperCase()}`)
  ok(bad.length === 0, `编码干净 · ${rel(p)}`, bad.join(" / "), "从 git HEAD 或备份恢复，别手工改坏字节")
  if (bad.length) encodingBad += 1
}
if (encodingBad === 0) ok(true, "全部源码/文档无替换字符与 C0 控制字符", `扫描 ${ALL_FILES.filter((p) => SOURCE_EXT.test(p)).length} 个文件`)

console.log(`\n  通过 ${passes.length} · 警告 ${warns.length} · 失败 ${fails.length}\n`)

// 这个脚本只能查「能查的那部分」。剩下几件事它看不见，漏了照样出事 —— 而且通常不报错。
console.log("  它看不到的：")
console.log("    真上游连通性 —— 只有真凭据打一次才能确认 NEED_UIN_AND_SKEY 没变")
console.log("    429 真实命中 —— 6000ms 间隔是推算值，实测需要打出限流")
console.log("    工具桥 all 档 —— 作用于远端主机，不是本机文件系统，别拿本地路径试")
console.log("    SSE 半包 / \\r 行尾 —— 属于 tests/ 的单元测试，不是这里的事\n")

process.exit(fails.length > 0 ? 1 : 0)
