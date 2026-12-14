import { directJsonFetch } from "../net.mjs"
// TokenHub（OrcaTerm 产品线）的 OAuth 细节 —— 扫码入口、token 换取、续期、JWT 读法。
//
// ═══ 三代凭证，按可靠性递减 ═══════════════════════════════════════════
//   1. `__Secure-ot_session`（orcaterm.ai / orcaterm.com）→ `OAuthIssueAccessToken`
//      → `AccessToken`（JWT，2 小时）。**默认链路**，可无损续期，权限面只限 OrcaTerm。
//   2. TokenHub 自有微信 OAuth（`/oauth/wechat/exchange`）→ accessToken（JWT，2 小时）
//      → `OAuthRefreshToken` 续。没有 Chromium 时的兜底（见 createQrCapturePage）。
//   3. 控制台 `uin` + `skey` —— 整个腾讯云控制台的登录态，只作手动兜底（见 cookie.mjs）。
//
// ═══ 为什么必须扫「腾讯云」的码，而不是 TokenHub 自己的码 ═══════════════
//   扫 TokenHub 自己的码只会拿到 `ot_session`/OAuth token，把它直接当凭据送到
//   `/assistant/chat` 会被拒（`NEED_UIN_AND_SKEY`）。真正可用的是两条派生路径：
//     · 用**腾讯云账号**登录过之后，`orcaterm.ai` 才会为这个账号铸出 `__Secure-ot_session`；
//     · 再由它调 `OAuthIssueAccessToken` 换 JWT。
//   控制台扫码（cloud.tencent.com/login）一次同时满足前面两步，所以它是主入口；
//   顺带拿到的 `uin`+`skey` 只在换 JWT 失败时当兜底（且不落盘，见 methods.mjs）。
//
// 本文件不发请求以外的副作用：没有磁盘写入，没有日志输出。

import http from "node:http"
import os from "node:os"

import { SESSION_COOKIE, normalizeSessionValue } from "./cookie.mjs"

/** 环境变量别名：`TOKENHUB_*` 优先，回退历史名 `ORCATERM_*`（本地小函数，避免循环依赖） */
function envAny(name) {
  const a = process.env[`TOKENHUB_${name}`]
  if (a !== undefined && String(a).trim() !== "") return a
  return process.env[`ORCATERM_${name}`]
}

/** 新版站点（`__Secure-ot_session` 在这里铸）。 */
export const OAUTH_BASE = "https://orcaterm.ai"

/** 老站点。同一套 `cgi/api`，老账号/老客户端仍在用，续期时两处都认。 */
export const OAUTH_BASE_LEGACY = "https://orcaterm.com"

/**
 * 唯一能给这个账号签 `uin`+`skey`、并进而铸出 `__Secure-ot_session` 的登录页。
 * ⚠ 扫码必须落在这里 —— 扫 TokenHub 自己的码拿不到 AI 接口认的凭据。
 */
export const SSO_LOGIN_URL = "https://cloud.tencent.com/login"

/** TokenHub 终端页：控制台会话存在时，进这个页面会让服务端下发 `__Secure-ot_session`。 */
export const TERMINAL_URL = "https://orcaterm.ai/terminal"

/** 换/续 token 的 action 名（实测：续期就是**再调一次同一个接口**）。 */
export const ISSUE_ACTION = "OAuthIssueAccessToken"

/** 第二代链路的续期 action（TokenHub 自有微信 OAuth 用的）。 */
export const REFRESH_ACTION = "OAuthRefreshToken"

/** 微信「网站应用扫码登录」入口。 */
export const WECHAT_QRCONNECT = "https://open.weixin.qq.com/connect/qrconnect"

/**
 * 官方客户端的 UA。服务端按 UA 区分调用方，换成正牌 Chrome UA 会被某些环节判参数无效。
 */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/131.0.0.0 Safari/537.36"

/** 登录/换取过程中可预期的失败。`code` 给上层分流，`message` 给人看。 */
export class LoginError extends Error {
  /**
   * @param {string} code EXPIRED / NETWORK / NO_TOKEN / BAD_SESSION / ISSUE_FAILED / …
   * @param {string} message 可操作提示（不含凭据、不含查询串）
   */
  constructor(code, message) {
    super(message)
    this.name = "LoginError"
    this.code = code
  }
}

/**
 * 去掉 URL 的查询串 —— 错误信息里只留路径。
 * 查询串可能带着 token/code（微信回调就带），照抄进日志等于泄露凭据。
 *
 * @param {unknown} url
 * @returns {string}
 */
export function redactUrl(url) {
  const s = String(url ?? "")
  const q = s.indexOf("?")
  const base = q < 0 ? s : s.slice(0, q)
  return q < 0 ? base : `${base}?<去掉查询串>`
}

/**
 * 换 token 的接口地址。
 * @param {string} [base]
 * @returns {string}
 */
export function issueUrl(base = OAUTH_BASE) {
  return `${String(base).replace(/\/+$/, "")}/cgi/api?action=${ISSUE_ACTION}`
}

/**
 * 读 JWT 的载荷（**不验签**）。
 *
 * 只要 `exp` 与 `userId` 两件事：`exp` 决定 `expires`（宿主靠它算提前续期的时点），
 * `userId` 决定卡片身份（magpie 按 accountId/uid 去重账号）。
 *
 * @param {unknown} token
 * @returns {{ userId: string, nickname: string, exp: number, jti: string, raw: Record<string, unknown> | null }}
 */
export function readTokenClaims(token) {
  const empty = { userId: "", nickname: "", exp: 0, jti: "", raw: null }
  const parts = String(token ?? "").split(".")
  if (parts.length < 2) return empty
  try {
    const json = b64urlDecode(parts[1])
    const p = JSON.parse(json)
    if (!p || typeof p !== "object") return empty
    return {
      // 字段名在不同版本里换过（userId / uid / sub），都认，取到哪个算哪个
      userId: p.userId != null ? String(p.userId) : p.uid != null ? String(p.uid) : String(p.sub ?? ""),
      nickname: String(p.providerUsername ?? p.nickname ?? ""),
      exp: Number(p.exp) || 0,
      // `jti` 是长效 refreshToken 的绑定依据：只有前缀等于 access token 的 jti 才算配套
      jti: p.jti != null ? String(p.jti) : "",
      raw: p,
    }
  } catch {
    return empty
  }
}

/**
 * 看起来像不像一枚 JWT。
 *
 * 只做「形状 + 可 decode + exp 为数字」的识别，不验签。凭据分流里用它把 JWT
 * 从 `__Secure-ot_session` 候选中排除：二代账号的 refresh 与 access 都是 JWT，
 * 误判会先打 OAuthIssueAccessToken（需要 ot_session）而不是 OAuthRefreshToken。
 *
 * @param {unknown} s
 * @returns {boolean}
 */
export function looksLikeAccessToken(s) {
  const token = String(s ?? "").trim()
  if (!/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return false
  try {
    const claims = readTokenClaims(token)
    return Number.isFinite(Number(claims.raw?.exp)) && Number(claims.raw?.exp) > 0
  } catch {
    return false
  }
}

/**
 * TokenHub 桌面客户端（OrcaTerm 产品线）那枚**长效 refreshToken** 的形状：`<jti>.<数字>.<43 字符>`。
 *
 * 为什么必须有这个：微信 OAuth 扫码（网页端）拿到的 `refreshToken` 其实就是 accessToken
 * 本身，2 小时一到整条链就死（OAuthRefreshToken 回 SESSION_EXPIRED）。桌面客户端在
 * `/oauth/wechat/exchange` 里多带一个 `client: "desktop"`，响应才会给这枚可反复使用的
 * 长效凭据。上游社区 issue #675 有真实账号闲置验证：改成 refreshToken 续期后，2 小时
 * 过期点之后 57 分钟仍 signed in，零 SESSION_EXPIRED。
 */
const REFRESH_TOKEN_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.\d{1,6}\.[A-Za-z0-9_-]{43}$/

/**
 * 像不像官方长效 refreshToken。
 * @param {unknown} s
 * @returns {boolean}
 */
export function looksLikeRefreshToken(s) {
  return REFRESH_TOKEN_RE.test(String(s ?? "").trim())
}

/**
 * 返回「属于这枚 accessToken」的 refreshToken，否则空串。
 *
 * 归属判据和官方客户端一致：`<jti>` 前缀必须等于 accessToken 的 `jti`。
 * 不这么验的话，旧账号里 `refresh` 存的 accessToken 副本会被当成 refreshToken 发出去，
 * 换回来的是 `INVALID_REFRESH_TOKEN`。
 *
 * @param {unknown} refreshToken
 * @param {unknown} accessToken
 * @returns {string}
 */
export function refreshTokenFor(refreshToken, accessToken) {
  const r = String(refreshToken ?? "").trim()
  if (!looksLikeRefreshToken(r)) return ""
  const jti = readTokenClaims(accessToken).jti
  return jti && r.split(".")[0] === jti ? r : ""
}

/**
 * `__Secure-ot_session` → JWT。
 *
 * 实测契约（ref-dsh-proxy 线上实现）：
 *   POST {ORIGIN}/cgi/api?action=OAuthIssueAccessToken
 *   cookie: `__Secure-ot_session=<值>`   ← 只带这一个就够，其余可省
 *   body:   `{"action":"OAuthIssueAccessToken","data":{}}`
 *   resp:   `{"data":{"Response":{"AccessToken":"<JWT>", …}}}`；失败时 `Response.Error`
 *
 * 续期就是**再调一次这个函数**：session 长期有效，换出来的 JWT 只有 2 小时。
 *
 * @param {object} opts
 * @param {unknown} opts.session `__Secure-ot_session` 的值（也接受整条 Cookie）
 * @param {string} [opts.base]
 * @param {typeof fetch} [opts.fetchImpl] 测试注入点
 * @param {number} [opts.timeoutMs]
 * @param {() => number} [opts.now]
 * @returns {Promise<{ accessToken: string, expiresAt: number, userId: string, claims: ReturnType<typeof readTokenClaims> }>}
 */
export async function issueAccessToken({
  session,
  // ⚠ 必须与**签发 ot_session 的那个域名**一致：扫码走的是 orcaterm.com 的
  //   /oauth/wechat/exchange，拿到的 __Secure-ot_session 是 orcaterm.com 域的 cookie。
  //   发去 orcaterm.ai 会 `VERIFY_USER_FAILED | OAUTH_SESSION_REQUIRED`
  //   （2026-12-01 实测，就是这一步让「扫码成功但换不出 JWT」）。
  base = OAUTH_BASE_LEGACY,
  fetchImpl = directJsonFetch,
  timeoutMs = 20_000,
  now = Date.now,
} = {}) {
  const value = normalizeSessionValue(session)
  if (!value) {
    throw new LoginError(
      "BAD_SESSION",
      "没有可用的 `__Secure-ot_session`。请先登录 orcaterm.ai → 从 Cookies 里复制这一行，或重新扫码。",
    )
  }

  let res
  try {
    res = await fetchImpl(issueUrl(base), {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin: String(base).replace(/\/+$/, ""),
        referer: `${String(base).replace(/\/+$/, "")}/terminal`,
        "user-agent": UA,
        // 只带长期凭证这一个 cookie：实测换 token 够用，且避免把会过期的 ot_sid 一起发出去
        cookie: SESSION_COOKIE + "=" + value
      },
      body: JSON.stringify({ action: ISSUE_ACTION, data: {} }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new LoginError(
      "NETWORK",
      `换 token 的请求发不出去（${redactUrl(issueUrl(base))}）：${err?.message ?? err}`,
    )
  }

  const text = await readText(res)
  const json = safeJson(text)
  const r = json?.data?.Response

  if (!r || r.Error) {
    // ⚠ Code 与 Message 都要看：失效判据（VERIFY_*）有时只在 Code 里，
    //   只看 Message 会把「登录已失效」误判成「上游临时故障」，于是永远不提示重登。
    const msg = [r?.Error?.Code, r?.Error?.Message, json?.message]
      .filter((v) => v !== undefined && v !== null && String(v).trim())
      .join(" | ")
    throw issueFailure(msg || text.slice(0, 160))
  }

  const token = String(r.AccessToken ?? r.accessToken ?? "")
  if (!token) {
    throw new LoginError(
      "NO_TOKEN",
      `换 token 的响应里没有 AccessToken（HTTP ${res?.status ?? 0}）：${text.slice(0, 160)}`,
    )
  }

  const claims = readTokenClaims(token)
  // exp 是秒。没有 exp 时按官方客户端的 2 小时兜底 —— 绝不写成 0，
  // 否则宿主会以为「立即过期」而每个请求都续一次。
  const expiresAt = claims.exp ? claims.exp * 1000 : now() + 2 * 60 * 60 * 1000
  return { accessToken: token, expiresAt, userId: claims.userId, claims }
}

/**
 * 第二代链路的续期：`OAuthRefreshToken`。
 *
 * 只给「没有 Chromium、走了 TokenHub 自有微信 OAuth」那条兜底路用。
 * 新链路（`__Secure-ot_session`）不需要它 —— 那边再调一次 OAuthIssueAccessToken 即可。
 *
 * ⚠ 和官方客户端一致：**有长效 refreshToken 时发 `{refreshToken}`**，没有才退开发
 *   `{accessToken}`（后者只在临期窗口内有效，过了 2 小时上游整条会话回收 → SESSION_EXPIRED）。
 *
 * @param {unknown} token 当前 accessToken
 * @param {object} [opts]
 * @param {string} [opts.refreshToken] 官方长效 refreshToken（有就优先用它续期）
 * @returns {Promise<{ accessToken: string, expiresAt: number, refreshToken: string, rotated: boolean }>}
 */
export async function refreshOAuthToken(
  token,
  { base = OAUTH_BASE_LEGACY, fetchImpl = directJsonFetch, timeoutMs = 15_000, now = Date.now, refreshToken = "" } = {},
) {
  const current = String(token ?? "").trim()
  const rt = String(refreshToken ?? "").trim()
  if (!current && !rt) throw new LoginError("BAD_SESSION", "没有可续期的 token。")
  const data = rt ? { refreshToken: rt } : { accessToken: current }

  let res
  try {
    res = await fetchImpl(`${String(base).replace(/\/+$/, "")}/cgi/api?action=${REFRESH_ACTION}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ action: REFRESH_ACTION, data }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new LoginError("NETWORK", `续期请求发不出去：${err?.message ?? err}`)
  }

  const text = await readText(res)
  const json = safeJson(text)
  const r = json?.data?.Response ?? json?.data
  const next = String(r?.AccessToken ?? r?.accessToken ?? "")
  if (!next) {
    // ⚠ Code 与 Message 必须都带上：终局判据（SESSION_EXPIRED / INVALID_REFRESH_TOKEN）
    //   只在 Code 里，只取 Message 会把「登录已失效」当成普通抖动，永远不提示重登。
    const msg = [r?.Error?.Code, r?.Error?.Message, json?.message]
      .filter((v) => v !== undefined && v !== null && String(v).trim())
      .join(" | ")
    throw issueFailure(msg || text.slice(0, 160))
  }
  const claims = readTokenClaims(next)
  // 上游可能轮换 refreshToken；给了新的（且和新 access 的 jti 配套）就换成新的，否则沿用。
  const rotatedToken = refreshTokenFor(r?.refreshToken ?? r?.refresh_token ?? r?.RefreshToken, next)
  return {
    accessToken: next,
    expiresAt: claims.exp ? claims.exp * 1000 : now() + 2 * 60 * 60 * 1000,
    refreshToken: rotatedToken || rt,
    rotated: Boolean(rotatedToken && rotatedToken !== rt),
  }
}

/**
 * TokenHub 自有微信 OAuth 的第一步：读 appid / redirect_uri / state。
 *
 * ⚠ 这条路拿到的是第二代凭据（JWT，2 小时，可续），**不是** `__Secure-ot_session`。
 *   只在没有 Chromium 可驱动时用（createQrCapturePage），主路径仍是控制台扫码。
 *
 * @param {{ base?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 */
export async function startWechatLogin({ base = OAUTH_BASE_LEGACY, fetchImpl = directJsonFetch, timeoutMs = 20_000 } = {}) {
  const origin = String(base).replace(/\/+$/, "")
  let res
  try {
    res = await fetchImpl(`${origin}/oauth/wechat/config`, {
      headers: { accept: "application/json", "user-agent": UA },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new LoginError("NETWORK", `读取微信登录配置失败：${err?.message ?? err}`)
  }
  const text = await readText(res)
  const json = safeJson(text)
  const d = json?.data
  if (!d || Number(json?.code ?? 0) !== 0 || !d.appid || !d.redirect_uri || !d.state || !d.scope) {
    throw new LoginError(
      "CONFIG_FAILED",
      `微信登录配置读不到（HTTP ${res?.status ?? 0}）：${String(json?.message ?? text.slice(0, 120))}`,
    )
  }
  return { appid: d.appid, redirectUri: d.redirect_uri, state: d.state, scope: d.scope }
}

/**
 * 拼微信扫码页地址。
 *
 * `#wechat_redirect` 不能省：微信靠这个 fragment 判断在内置浏览器里跳转。
 *
 * @param {{ appid: string, redirectUri: string, state: string, scope?: string }} o
 * @returns {string}
 */
export function wechatQrUrl({ appid, redirectUri, state, scope = "snsapi_login" }) {
  const u = new URL(WECHAT_QRCONNECT)
  u.searchParams.set("appid", String(appid))
  u.searchParams.set("redirect_uri", String(redirectUri))
  u.searchParams.set("response_type", "code")
  u.searchParams.set("scope", String(scope))
  u.searchParams.set("state", String(state))
  return `${u.toString()}#wechat_redirect`
}

/**
 * 微信回调里的 code → JWT。
 *
 * @param {{ code: string, state: string, base?: string, fetchImpl?: typeof fetch, timeoutMs?: number, now?: () => number }} o
 */
export async function exchangeWechatCode({
  code,
  state,
  base = OAUTH_BASE_LEGACY,
  fetchImpl = directJsonFetch,
  timeoutMs = 20_000,
  now = Date.now,
}) {
  const c = String(code ?? "").trim()
  if (!c) throw new LoginError("NO_CODE", "回调里没有 code，请重新扫码。")
  const origin = String(base).replace(/\/+$/, "")
  let res
  try {
    res = await fetchImpl(`${origin}/oauth/wechat/exchange`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
      // ⚠ `client: "desktop"` 是「2 小时必掉」的根治开关：不带它，响应里的 refreshToken
      //   就是 accessToken 的副本，过期后 OAuthRefreshToken 只会回 SESSION_EXPIRED；
      //   带上它，响应才有 82 字符的官方长效 refreshToken（社区 issue #675 真机验证）。
      body: JSON.stringify({ code: c, state: String(state ?? ""), client: "desktop" }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new LoginError("NETWORK", `换取登录态失败：${err?.message ?? err}`)
  }
  const text = await readText(res)
  const json = safeJson(text)
  const d = json?.data
  if (!d || Number(json?.code ?? 0) !== 0 || !d.accessToken) {
    // 诊断：登录失败时把「上游返回码 + state/code 前缀」写到固定文件。
    // 2026-12-06：magpie 已启动，运行时 env 注入不到插件宿主，所以写死路径 + 环境变量兜底。
    // 凭据纪律：code/state 都是一次性短命值，只写前 8 字符，绝不落全值。
    const dbg =
      envAny("LOGIN_DEBUG_FILE") ||
      `${process.env.TEMP || process.env.TMPDIR || "."}/tokenhub-login-debug.log`
    try {
      const { appendFileSync } = await import("node:fs")
      appendFileSync(
        dbg,
        `[${new Date().toISOString()}] exchange FAIL http=${res?.status ?? 0} ` +
          `code=${String(json?.code ?? "")} msg=${String(json?.message ?? "").slice(0, 120)} ` +
          `statePrefix=${String(state ?? "").slice(0, 8)} codePrefix=${c.slice(0, 8)}\n`,
      )
    } catch {
      /* 诊断失败不影响业务 */
    }
    throw issueFailure(String(json?.message ?? text.slice(0, 160) ?? "微信登录失败"))
  }
  const token = String(d.accessToken)
  const claims = readTokenClaims(token)
  const userId = String(d.userId ?? claims.userId ?? "")
  if (!userId) {
    throw new LoginError("NO_USER", "换取结果里没有 userId，无法建立账号身份。请重新扫码。")
  }
  const expiresIn = Number(d.expiresIn) || 0
  return {
    accessToken: token,
    // 只有和 accessToken 的 jti 配套的长效 refreshToken 才收；拿不到就是空串，
    // 此时续期会退回「拿 accessToken 去换」，行为和 0.4.10 一致（能续窗口更窄）。
    refreshToken: refreshTokenFor(d.refreshToken ?? d.refresh_token, token),
    userId,
    nickname: String(d.providerUsername ?? ""),
    avatar: String(d.avatar ?? ""),
    expiresAt: expiresIn ? now() + expiresIn * 1000 : claims.exp ? claims.exp * 1000 : now() + 2 * 60 * 60 * 1000,
  }
}

/**
 * 本地二维码捕获页（没有 Chromium 时的扫码兜底）。
 *
 * 流程：本地起一个小 HTTP 服务 → 页面里嵌微信 qrconnect 组件 → 用户扫码 →
 * 微信把 code 送到桥接页 → 桥接页 `postMessage` 给我们的页面 → 页面 POST 回 `/cb`。
 *
 * ⚠ `self_redirect: true` 必须保留：默认模式下扫码成功会把**顶层窗口**导航到回调地址，
 *   宿主页被顶掉，`postMessage` 就没人接了 —— 表现为「扫完没反应」。
 *   设成 true 后返回落在组件自己的内层 iframe 里，宿主页还活着，消息才收得到。
 *
 * `state` 与来源（origin）都做校验：任何站点都能向这个页面 postMessage，
 * 不校验就可能被塞进一个别人的 code，用它登进别人的账号。
 *
 * @param {{ appid: string, redirectUri: string, state: string, timeoutMs?: number, host?: string, port?: number }} o
 * @returns {{ ready: Promise<string>, wait: Promise<{ code: string, state: string }>, close: () => void }}
 */
export function createQrCapturePage({ appid, redirectUri, state, timeoutMs = 300_000, host = "127.0.0.1", port = 0 }) {
  let bridgeOrigin = OAUTH_BASE_LEGACY
  try {
    bridgeOrigin = new URL(redirectUri).origin
  } catch {
    /* 用默认值 */
  }

  let settle
  let fail
  let readyResolve
  let readyReject
  let settled = false
  let timer = null

  const ready = new Promise((res, rej) => {
    readyResolve = res
    readyReject = rej
  })
  const wait = new Promise((res, rej) => {
    settle = res
    fail = rej
  })
  // 没人 await 的 promise 拒绝会变成 unhandledRejection，把宿主进程吓一跳
  ready.catch(() => {})
  wait.catch(() => {})

  const server = http.createServer((req, res) => {
    // 这个 handler 跑在宿主的事件循环里：抛出去就是未捕获异常
    req.on("error", () => {})
    res.on("error", () => {})
    try {
      handle(req, res)
    } catch (err) {
      try {
        res.writeHead(500, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
      } catch {
        /* 响应已经走了 */
      }
    }
  })

  const bound = new Set()

  const handle = (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/login")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(capturePageHtml({ appid, redirectUri, state, bridgeOrigin }))
      return
    }

    if (req.method === "POST" && url.pathname === "/cb") {
      // 只收本机页面自己发来的 POST：Origin 必须是本服务实际可被访问的地址之一。
      // 拿 Origin 与 Host 互相比较是不够的 —— 两个都来自请求，DNS rebinding 页面能伪造。
      const origin = req.headers.origin ?? ""
      if (!origin || !bound.has(origin)) {
        res.writeHead(403, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: false, error: "origin not allowed" }))
        return
      }
      let raw = ""
      req.on("data", (c) => {
        raw += c
        if (raw.length > 64 * 1024) req.destroy()
      })
      req.on("end", () => {
        let body = {}
        try {
          body = JSON.parse(raw || "{}")
        } catch {
          /* 下面统一判 */
        }
        const stateOk = typeof body?.state === "string" && body.state === state
        const code = typeof body?.code === "string" ? body.code : ""
        const ok = Boolean(code) && !body?.error && stateOk
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(ok ? { ok: true } : { ok: false, error: body?.error ?? (stateOk ? "no code" : "state mismatch") }))
        if (!ok || settled) return
        settled = true
        clearTimeout(timer)
        settle({ code, state })
      })
      return
    }

    res.writeHead(404).end()
  }

  const close = () => {
    if (timer) clearTimeout(timer)
    try {
      server.close()
    } catch {
      /* ignore */
    }
  }

  timer = setTimeout(() => {
    if (settled) return
    settled = true
    close()
    fail(new LoginError("SCAN_TIMEOUT", "等待扫码超时。请重新点一次登录。"))
  }, timeoutMs)
  timer.unref?.()

  try {
    server.listen(port, host, () => {
      const actual = server.address().port
      for (const origin of [`http://127.0.0.1:${actual}`, `http://localhost:${actual}`, `http://[::1]:${actual}`]) {
        bound.add(origin)
      }
      if (host === "0.0.0.0" || host === "::") {
        for (const list of Object.values(os.networkInterfaces())) {
          for (const nic of list ?? []) {
            if (!nic?.address) continue
            bound.add(nic.family === "IPv6" ? `http://[${nic.address}]:${actual}` : `http://${nic.address}:${actual}`)
          }
        }
      }
      server.unref?.()
      readyResolve(`http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actual}/login`)
    })
  } catch (err) {
    settled = true
    close()
    readyReject(err)
    fail(err)
  }

  server.once("error", (err) => {
    if (settled) return
    settled = true
    close()
    readyReject(err)
    fail(err)
  })

  return { ready, wait, close }
}

/**
 * 捕获页 HTML。
 *
 * 内联在这里（而不是单独 .html 文件）有两个理由：插件包要能单文件分发；
 * 页面里要注入 appid/state，模板化比字符串替换干净。
 */
function capturePageHtml({ appid, redirectUri, state, bridgeOrigin }) {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TokenHub · 微信扫码登录</title>
<style>
  html,body{margin:0;height:100%;background:#0b0d10;color:#e6e6e6;
    font:14px/1.6 -apple-system,system-ui,"PingFang SC",sans-serif}
  #wrap{display:flex;align-items:center;justify-content:center;height:100%}
  #done{display:none;align-items:center;justify-content:center;height:100%;text-align:center;padding:24px}
  .err{color:#ff8a8a}
</style>
<div id="wrap"><div id="wxqr"></div></div>
<div id="done"></div>
<script src="https://res.wx.qq.com/connect/zh_CN/htmledition/js/wxLogin.js"></script>
<script>
  const APPID = ${JSON.stringify(appid)};
  const REDIRECT = ${JSON.stringify(redirectUri)};
  const STATE = ${JSON.stringify(state)};
  const TRUSTED_ORIGIN = ${JSON.stringify(bridgeOrigin)};

  // self_redirect: true —— 返回落在组件自己的内层 iframe 里。
  // 设成 false（默认）会导航顶层窗口，把本页顶掉，下面那个 postMessage 就永远收不到。
  new WxLogin({
    self_redirect: true,
    id: 'wxqr',
    appid: APPID,
    scope: 'snsapi_login',
    redirect_uri: encodeURIComponent(REDIRECT),
    state: STATE,
    style: 'black',
    href: '',
  });

  function done(text, isErr) {
    document.getElementById('wrap').style.display = 'none';
    const d = document.getElementById('done');
    d.className = isErr ? 'err' : '';
    d.textContent = text;
    d.style.display = 'flex';
  }

  window.addEventListener('message', async (e) => {
    // 只信任桥接页：没有这个判断，任何拿到本窗口句柄的页面都能塞一个自己的 code 过来
    if (e.origin !== TRUSTED_ORIGIN) return;
    const d = e.data;
    if (!d || d.type !== 'wechat-oauth-callback') return;
    if (d.state && d.state !== STATE) return;
    try {
      const r = await fetch(new URL('cb', location.href), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: d.code, state: d.state || STATE, error: d.error }),
      });
      const j = await r.json();
      done(j.ok ? '已扫码，正在登录…（完成后可关闭本页）'
                : ('登录失败：' + (j.error || '未知错误')), !j.ok);
    } catch (err) {
      done('登录失败：' + err, true);
    }
  });
</script>
</html>`
}

/**
 * 把上游的失败文案翻成可操作的错误，并标出「是不是真失效」。
 *
 * ⚠ 登录真失效的判据只有三个（INTEGRATION §1.3 / SPEC §1.2 实测）：
 *   `NEED_UIN_AND_SKEY`、`VERIFY_*`、`code 10050000`。
 *   其余（网络抖动、参数不对、上游 5xx）**不能**标 expired ——
 *   把一个好账号标成「需要重新登录」比不续期更糟。
 *
 * @param {string} message
 * @returns {LoginError}
 */
/**
 * 上游明确表示「这组凭据已被永久拒绝、再试也没用」的码。
 *
 * 2026-12-06 实测（真凭据过期 72h 后逐码打 OAuthRefreshToken / OAuthIssueAccessToken）：
 *   · SESSION_EXPIRED        —— 微信 OAuth token 过期后的终局；上游 5h/8h/11h 后一律回这个
 *                              （magpie issue #5080 同结论），不可恢复，只能重扫码。
 *   · INVALID_REFRESH_TOKEN  —— refresh 值不是上游认的那枚（旧链路把 accessToken 当 refresh 存，
 *                              上游不认）。同样是终局，不是网络抖动。
 *   · OAUTH_SESSION_REQUIRED —— 换票时 cookie 里没有有效的 __Secure-ot_session。
 *   · TOKEN_EXPIRED          —— 换票/续期签名过期。
 *   · VERIFY_* / NEED_UIN_AND_SKEY / 10050000 —— 原有判据。
 *
 * ⚠ 为什么必须把这些归到 EXPIRED 而不是 ISSUE_FAILED：
 *   refreshAccount() 的 catch 只对 EXPIRED 抛带 signIn:"expired" 的错误，其余一律
 *   `return mergeCreds(original, {})` 静默吞掉。归错类 = 宿主以为「刷新成功」，
 *   继续拿过期 token 打 /assistant/chat → 每请求 401 / 空回复，账号卡片却不提示重登 ——
 *   这就是「插件一直用不了」的真实机制（2026-12-06 定位）。
 */
export const FATAL_AUTH_RE =
  /NEED_UIN_AND_SKEY|VERIFY_[A-Z_]+|10050000|SESSION_EXPIRED|INVALID_REFRESH_TOKEN|OAUTH_SESSION_REQUIRED|TOKEN_EXPIRED|STATE_EXPIRED/i

function issueFailure(message) {
  const msg = String(message ?? "")
  if (FATAL_AUTH_RE.test(msg)) {
    return new LoginError(
      "EXPIRED",
      `登录态已失效（${msg.slice(0, 120)}）。请重新扫码登录；控制台 cookie 也可以粘贴使用（权限面更大）。`,
    )
  }
  return new LoginError("ISSUE_FAILED", `换 token 失败：${msg.slice(0, 160) || "上游没有给出原因"}`)
}

/** base64url → utf8 文本（JWT 载荷是 base64url，没有 padding）。 */
function b64urlDecode(part) {
  const s = String(part ?? "").replace(/-/g, "+").replace(/_/g, "/")
  const padded = s + "=".repeat((4 - (s.length % 4)) % 4)
  if (typeof Buffer !== "undefined") return Buffer.from(padded, "base64").toString("utf8")
  // 没有 Buffer 的运行时（浏览器/边缘）：用 atob
  const bin = atob(padded)
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

/** 读响应正文，永不抛（读失败按空串算，让上层给可读错误）。 */
async function readText(res) {
  try {
    return String((await res.text()) ?? "")
  } catch {
    return ""
  }
}

/** @param {string} text */
function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
