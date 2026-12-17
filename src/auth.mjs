// auth 对象装配 —— 各钩子摆到一起
//
// 数据字段（不是钩子，但决定 UI）：
//   icon           两处必须一致：这里（context.ICON）+ package.json 的 magpie.icon
//   maxConcurrency：单一来源在 context.MAX_CONCURRENCY（默认 1，与 package.json 声明一致）。
//   实测（2026-11-30）：并发=2 时 magpie 同时发两个请求，被上游 5 秒后断连的正是并发的那个；
//   改成 1 后连测 6 次全过。车道轮换是同一请求内顺序换道，不靠并发，所以默认 1 不损失速度。
//   显式 TOKENHUB_MAX_CONCURRENCY=2..4 才放开；两处声明必须相等（verify-release 门禁校验）。
//   refreshLead    距到期多久开始调 refresh（默认 30 分钟；可用 TOKENHUB_REFRESH_LEAD_MS 覆盖）
//
// ⚠⚠ 「主动续期」的正确落点就是**这个字段**，不是在 loader 里偷偷续：
//   magpie 的契约是「宿主看 refreshLead，到点自己调 auth.refresh，并把返回的
//   access/refresh/expires **落库**」。插件在 loader 里刷出来的新 token 拿不到
//   写回宿主的入口 —— 刷了也存不进去，下一次请求还是旧 token，于是每个请求都刷一次，
//   既没用又正好撞上 10 次/分钟的节奏风控。所以：把 lead 调对，交给宿主执行。
//   新版 ot_session→JWT 链路的 access token 只有 2 小时，lead 必须远小于它。
//
// ⚠ 这里**不做**任何 io：装配阶段只摆函数，凭据由 loader / usage 各自去要。

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { PROVIDER, ICON } from "./context.mjs"
import { normalizeOptions } from "./options.mjs"
import { methods } from "./hooks/methods.mjs"
import { refreshHook } from "./hooks/refresh.mjs"
import { loaderHook } from "./hooks/loader.mjs"
import { usageHook } from "./hooks/usage.mjs"

/** 默认提前 30 分钟续期（SPEC：token 生命期 2 小时） */
export const REFRESH_LEAD_MS = 30 * 60_000

/** JWT 生命期 2 小时 —— 只用来算 clamp 上限，不参与业务判断 */
export const ACCESS_TOKEN_TTL_MS = 2 * 60 * 60_000

/**
 * lead 上限 40 分钟（= token 生命期的 1/3）。
 *
 * 为什么必须 clamp：lead 一旦逼近 token 生命期，账号从登录那刻起就「永远该刷新」，
 * 宿主会陷入连续刷新循环 —— 那正好是「每请求刷一次撞风控」的另一个版本。
 * 默认 10 分钟、用户设 20 分钟都在界内；设成 3 小时会被压回 40 分钟。
 */
export const REFRESH_LEAD_CAP_MS = Math.min(Math.floor(ACCESS_TOKEN_TTL_MS / 3), 40 * 60_000)

/**
 * 解析宿主该提前多久调续期。
 *
 * 优先级：`TOKENHUB_REFRESH_LEAD_MS`（正整数才生效；旧名 `ORCATERM_REFRESH_LEAD_MS` 仍兼容）
 *   → 默认 30 分钟。结果 clamp 到上限。
 *
 * 为什么默认 30 分钟：2 小时 token 的续期窗口越宽，宿主越不容易错过。官方社区在
 * 「只会回 SESSION_EXPIRED」的时代设 90 分钟；拿到长效 refreshToken 后不必那么激进，
 * 但也不能低到 5 分钟（宿主默认值，一次闲置就跨过去了）。30 分钟 + 宿主 keepalive
 * （magpie ≥ 0.1.2858）足够，且远小于 token 生命期，不会造成连续刷新。
 *
 * @param {{ raw?: unknown, fallback?: number, cap?: number }} [options]
 * @returns {number}
 */
/** 环境变量别名：`TOKENHUB_*` 优先，回退历史名 `ORCATERM_*`（本地小函数，不 import loader 以免循环依赖） */
function envAny(name) {
  const a = process.env[`TOKENHUB_${name}`]
  if (a !== undefined && String(a).trim() !== "") return a
  return process.env[`ORCATERM_${name}`]
}

export function resolveRefreshLead({
  raw = envAny("REFRESH_LEAD_MS"),
  fallback = REFRESH_LEAD_MS,
  cap = REFRESH_LEAD_CAP_MS,
} = {}) {
  const n = Number(String(raw ?? "").trim())
  const lead = Number.isFinite(n) && n > 0 ? n : fallback
  return Math.max(0, Math.min(lead, cap))
}

/**
 * 插件选项（auth.options）：直接读 package.json 的 `magpie.options`。
 *
 * 为什么不在代码里现造一份：`magpie.options` 是宿主渲染 provider 卡片开关的唯一来源，
 * 代码里再造一份就等于两份真相 —— 改了一边，界面和实现对不上，而且不报错。
 * 现在它是 `{}`（无开关），读出来的也就是 `{}`；将来加了开关，这里自动跟上。
 *
 * 读失败（打包时被剥掉、路径异常）→ 返回 `{}`：没有开关也比装不上好。
 */
export function pluginOptions() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    // `here` 是 `<plugin>/src`，往上**一级**才是插件根；多退一级会读到安装缓存目录，
    // 结果是 magpie.options 永远读不到（静默返回 {}）。
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"))
    const options = pkg?.magpie?.options
    return options && typeof options === "object" && !Array.isArray(options) ? options : {}
  } catch {
    return {}
  }
}

export function authHooks(input, options = {}) {
  const opts = normalizeOptions(options)
  return {
    provider: PROVIDER,
    icon: ICON,
    maxConcurrency: opts.maxConcurrency,
    refreshLead: resolveRefreshLead(),
    methods: methods(),
    options: pluginOptions(),
    refresh: refreshHook(),
    loader: loaderHook(input, { ...options, ...opts }),
    usage: usageHook(opts),
  }
}
