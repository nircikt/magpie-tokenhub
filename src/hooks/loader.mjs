// ④ auth.loader —— 请求热路径
//
// 一次聊天请求在这里的全部旅程：
//
//   OpenAI 请求体
//     → max_tokens 夹紧 8096（SPEC §3，超了上游直接 400）
//     → 超 20 万字符先 trimTranscript（丢最老轮次，system 不丢）
//     → toUpstreamBody（system 走 emphasisPrompt，不走 input.input 前缀）
//     → await pacer.wait(账号 key)（同账号最小间隔 6000ms，10 次/分钟）
//     → POST {CHAT_URL}  + Cookie: uin=…; skey=…（或 Authorization: Bearer，见下）
//     → 先偷看响应头几个字节：
//         · `{…}`  → JSON 错误信封（上游**HTTP 状态码恒 200**，错误在 body 里）
//         · `<…>`  → HTML 登录页 = 登录态失效
//         · `data:`→ SSE，翻译成 OpenAI chunk
//         · 空     → 显式 502「空流」，绝不静默空回复（铁律 4）
//
// ═══ 错误分流表（改这里之前先看一遍需求：宿主靠状态码和头决定行为）═══
//   未登录（无凭据 / getAuth 抛错） → 401 + X-Magpie-Sign-In: expired（本地判，不出网）
//   isRateLimit(信封)        → 429 + Retry-After（秒）        → magpie 标记账号冷却并换号
//   isAuthFailure(信封)      → 401 + X-Magpie-Sign-In: expired → 卡片提示重新登录
//   其它 JSON 信封           → classifyUpstream 归一的状态码（缺省 502）
//   其它非 2xx               → HTTP 状态透传（缺省 502）
//   非 SSE 纯文本 / HTML     → 502（HTML 登录页给 401 + expired）
//   网络异常 / DNS / 超时    → 502
//   客户端取消               → 499
//   上游空流 / 聚合出空正文  → 502（显式错误，不是空 200）
//
// ═══ 钩子形状：只有宿主契约一种 ═══
//   const { baseURL, apiKey, fetch } = await loaderHook(input, options)(getAuth)
//   两份线上跑通的实现都是这个形状（_audit/1111 loader.mjs:682-696、
//   _audit/ref-orcaterm index.mjs:2271-2272）。「按请求体发一次聊天」收在内部 `chatFetch`，
//   `fetch` 只是它的薄包装 —— 不再同时暴露「直调 (args) => Response」那套语义。
//
// ═══ 未登录：401 + X-Magpie-Sign-In: expired（**相对 1111 的有意改进**）═══
//   1111 在未登录时 `return {}`（_audit/1111/src/hooks/loader.mjs:644-691），结果是 magpie
//   看起来像「插件没配好」，用户不知道该干什么。这里改成 401 + 同一个响应头，
//   卡片上直接显示「需要重新登录」。响应头拼写与 1111 保持一致（`X-Magpie-Sign-In`）。
//
// ═══ 一条铁律：**loader 里绝不刷新 token** ═══
//   为什么：magpie 的契约是「宿主看 auth.refreshLead，到点自己调 auth.refresh，
//   并把返回的 access/refresh/expires 落库」。插件在 loader 里刷出来的新 token
//   **拿不到写回宿主的入口** —— 刷了也存不进去，下一次请求还是旧 token，于是每个
//   请求都要刷一次，既没用，又正好撞上「10 次/分钟」的节奏风控（实测会连续 429）。
//   该做的事是把 auth.refreshLead 设对（见 src/auth.mjs），把续期交给宿主。
//
// ═══ 凭据双链路（INTEGRATION §1.3，看 metadata.kind，不猜字段）═══
//   kind === "oauth"  → Authorization: Bearer <access>      （推荐：权限面只有 OrcaTerm）
//   kind === "cookie" → Cookie: uin=…; skey=…               （兜底：权限面是整个腾讯云控制台）
//   两条链路的凭据在协议上不通用（SPEC §1.2 实测：/chat 不认 Bearer ot_session），
//   所以不能「哪个字段有就用哪个」。

import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import {
  AGENTS,
  BASE_V1,
  CHAT_URL,
  CONTEXT_CHARS_LIMIT,
  DEFAULT_AGENT,
  DEFAULT_MODEL,
  MAX_TOKENS_CAP,
  MIN_REQUEST_INTERVAL_MS,
  canonicalModelId,
  chatUrlFor,
  declaredContext,
  modelSpecs,
  newConversationId,
  splitAgentModel,
} from "../context.mjs"
import {
  estimateMessagesTokens,
  estimateTokens,
  supportsImages,
  toUpstreamBody,
  trimTranscript,
  trimTranscriptByTokens,
} from "../body.mjs"
import { inlineRemoteImages } from "../images.mjs"
import { collectCompletion, parseAnswerEnvelope, translateSse } from "../wire.mjs"
import {
  classifyUpstream,
  isAuthCode,
  isAuthFailure,
  isLoginPage,
  isQuotaExhausted,
  isRateLimit,
  redactUrl,
  toOpenAiError,
} from "../errors.mjs"
import { createPacer } from "../pacing.mjs"
import { httpFetch, setTransportPreference } from "../net.mjs"
import { csrfCode } from "../login/cookie.mjs"

// ── 上游常量（只在这里改）────────────────────────────────────────────
const UPSTREAM_ORIGIN = "https://orcaterm.cloud.tencent.com"
const UPSTREAM_REFERER = `${UPSTREAM_ORIGIN}/terminal`
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

/** 429 冷却兜底：上游权威 Retry-After 优先；拿不到才罚 60 秒（= 上游一分钟窗口） */
const PENALTY_MS = 60_000

/**
 * 发送前最多允许本地等多久。
 *
 * 宿主对一次请求的耐心约 17 秒；如果某条车道的滚动窗口还要等 30–60 秒，
 * 在本地 `pacer.wait` 里睡过去只会让宿主先超时。超过这个预算直接换道，
 * 全部道都超预算时立刻回 429 + Retry-After，让宿主/用户决定何时重试。
 */
const MAX_PRE_SEND_WAIT_MS = 12_000

/** `sessionMode:"reuse"` 的会话表上限（fresh 模式完全不使用） */
const SESSION_CAP = 64

/**
 * 从 HTTP 响应头 / 429 错误体里取上游权威的 Retry-After（秒）。
 * 支持整数秒与 HTTP-date；非法/缺失一律回退 60s。措辞只说「上游限流」，
 * 不提网关 failRate，避免把 429 放大成网关级重试。
 */
export function retryAfterSecOf(response, text) {
  let raw = ""
  try {
    raw = String(response?.headers?.get?.("retry-after") ?? "")
  } catch {
    raw = ""
  }
  if (!raw && text) {
    const parsed = safeCall(() => parseUpstreamText(text))
    if (parsed && typeof parsed === "object") {
      raw = String(parsed["retry-after"] ?? parsed.retryAfter ?? parsed.retry_after ?? "")
    }
  }
  raw = raw.trim()
  if (/^\d+$/.test(raw)) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
  } else if (raw) {
    const at = Date.parse(raw)
    if (Number.isFinite(at)) {
      const sec = Math.ceil((at - Date.now()) / 1000)
      if (sec > 0) return sec
    }
  }
  return PENALTY_MS / 1000
}

/**
 * 通知宿主「该重新登录了」，与 401 分支成对出现。
 * 拼写照 1111（_audit/1111/src/hooks/loader.mjs:687、:1258）：`X-Magpie-Sign-In`。
 */
const SIGN_IN_HEADER = "X-Magpie-Sign-In"

const SIGN_IN_HINT =
  "尚未登录腾讯云 TokenHub（lightai 共用后端）。推荐用「微信扫码登录」（ot_session,权限面只有产品自身）；" +
  "也可以粘贴控制台 cookie（uin=…; skey=…，权限面是整个腾讯云控制台）。"

// ── 小工具 ───────────────────────────────────────────────────────────

function envNumber(name) {
  const raw = String(process.env[name] ?? "").trim()
  if (raw === "") return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/**
 * 等响应头的独立 deadline（默认 12s）：**不依赖 AbortSignal**。
 *
 * 为什么需要它：真机（Bun 宿主）里 `globalThis.fetch` 经代理偶发在「连上但迟迟不给
 * 响应头」时挂住，而且会吞掉宿主传下来的 signal —— 于是请求既拿不到响应、也不 reject，
 * 一直卡到宿主 17s 放弃（`✗ no answer in 17s`）。诊断证据：失败时 `fetch attempt` 有、
 * `upstreamResponse tag=headers` 无。这个 deadline 用 setTimeout + Promise.race 兜底，
 * 不依赖 signal 是否生效；超时返回明确的 `upstream_timeout`（504 语义，透传为 502 信封）。
 *
 * ⚠ 绝不因超时重发 POST：请求可能已经到达上游并被计费（与 net.mjs 的 SAFE_RETRY 同律）。
 * 12s 取值：正常 TTFB 实测 1–8s，12s 留足余量又早于宿主 17s，让明确错误能落回客户端。
 * `TOKENHUB_HEAD_DEADLINE_MS=0` 可关闭（测试/特殊环境）。
 */
function headDeadlineMs() {
  const n =
    envNumber("TOKENHUB_HEAD_DEADLINE_MS") ??
    envNumber("ORCATERM_HEAD_DEADLINE_MS") ??
    envNumber("TOKENHUB_HEAD_TIMEOUT_MS")
  return n === undefined ? 12_000 : n
}

/**
 * 应用级空闲超时（`TOKENHUB_IDLE_MS`，旧名 `ORCATERM_IDLE_MS`）：上游发过帧之后
 * 「断气」多久补一个正常收尾，默认 120000ms，`0` 关闭。
 * 不取 60s：深度思考模型在长思考阶段可能几十秒没有正文帧。
 */
function idleMs() {
  const n = envNumber("TOKENHUB_IDLE_MS") ?? envNumber("ORCATERM_IDLE_MS")
  return n === undefined ? 120_000 : n
}

/**
 * 给「等响应头」套一个独立时钟。返回 { res } 或抛带 `code:"upstream_head_timeout"` 的错。
 * 计时器 unref：任何路径都不会让 node --test 进程因为挂着计时器而不退出。
 */
function awaitResponseHead(promise, ms) {
  if (!(ms > 0)) return promise
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`上游 ${ms}ms 内未返回响应头（TTFB 超时）`)
      err.code = "upstream_head_timeout"
      reject(err)
    }, ms)
    timer.unref?.()
  })
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 等**首帧**（不只是响应头）的独立 deadline，默认 16s（`TOKENHUB_FIRST_FRAME_DEADLINE_MS`）。
 *
 * 为什么头和首帧要分开：真机（Bun + 代理）实测 TTFB 3–5s，**首帧再多 1–2s**；宿主
 * `magpie provider test` 的耐心是 **17s**，而旧实现只有 12s 的**响应头**预算 —— 响应头在
 * 11.9s 到、首帧再等 1.5s 就已经越过 17s，宿主报 `✗ no answer in 17s`，插件这边一个字节都还没
 * 回。合并成「一次总预算」：头 + 首帧共用一条时钟，超时才 504 `upstream_timeout`。
 *
 * 16s 取值：宿主 17s 减 1s 收尾余量；正常路径 3–7s 完全够。`0` 关闭（测试用）。
 * 命中时同样**绝不重发 POST**（请求可能已计费），只回明确错误。
 */
function firstFrameDeadlineMs() {  const n = envNumber("TOKENHUB_FIRST_FRAME_DEADLINE_MS") ?? envNumber("ORCATERM_FIRST_FRAME_DEADLINE_MS")
  if (n !== undefined) return n
  // 未显式设置时，至少不比「响应头 deadline」短：头预算被调大过就跟着大。
  const head = headDeadlineMs()
  return Math.max(head, 16_000)
}

/**
 * 给任意 promise 套一个可关闭的 deadline。超时抛 `{ code: "upstream_timeout" }`。
 * `deadline` 可以传 `{ at }`（绝对时刻，毫秒）或数字（相对毫秒）。
 * 计时器 unref：任何路径都不会让 `node --test` 因为挂着计时器而不退出。
 */
function withDeadline(promise, deadline, what) {
  const ms = typeof deadline === "object" && deadline !== null ? deadline.at - Date.now() : Number(deadline)
  if (!(ms > 0)) return promise
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${what}：${ms}ms 内没有等到（首帧总预算耗尽）`)
      err.code = "upstream_timeout"
      reject(err)
    }, ms)
    timer.unref?.()
  })
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// redactUrl 由 errors.mjs 提供（SPEC 铁律 6）：抹掉 URL 查询串，避免 csrfCode 之类的派生凭据进日志

/**
 * 上游 cookie 串 → `{ uin, skey, p_uin, p_skey }`。
 *
 * ⚠ 这是 usage.mjs 里同名函数的**副本**：文件白名单不许新建共享模块，
 *   而 usage 不该为 20 行解析去 import 整个热路径。**两处必须同时改**。
 */
export function parseCookiePair(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  const out = { uin: "", skey: "", p_uin: "", p_skey: "" }
  for (const part of text.split(/[;&\s]+/)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim().toLowerCase()
    const v = part.slice(eq + 1).trim()
    if (k === "uin") out.uin = v
    else if (k === "skey") out.skey = v
    else if (k === "p_uin") out.p_uin = v
    else if (k === "p_skey") out.p_skey = v
  }
  if (!out.uin && out.p_uin) out.uin = out.p_uin
  if (!out.skey && out.p_skey) out.skey = out.p_skey
  return out.uin || out.skey ? out : null
}

/** JWT 一律 `eyJ` 开头（base64url 的 `{"`） */
function looksLikeJwt(value) {
  return /^eyJ[\w-]*\./.test(String(value ?? ""))
}

/**
 * 账号分桶 key。
 *
 * 为什么要哈希：这个 key 会进 pacer 的 Map，出错时也可能进日志/报错文案。
 * 把 uin/skey/token 直接当 key 等于把凭据抄了一份到内存表和错误信息里（SPEC §5.5）。
 * 用 sha256 前 16 位，同一账号稳定、不落明文。
 */
function bucketKey(kind, material) {
  return createHash("sha256").update(`${kind}:${String(material ?? "")}`).digest("hex").slice(0, 16)
}

/**
 * creds → 归一凭据；一个可用字段都没有 → null（= 未登录）。
 *
 * 形状（SPEC §4「loaderHook 拿到的 creds 形状」）：
 *   { type:"success", access, refresh, expires, accountId, uid,
 *     metadata: { kind:"oauth"|"cookie", openid?, uin?, skey? } }
 *
 * kind 缺失时按形状推断：`eyJ…` → oauth；含 `uin=`/`skey=` → cookie。
 */
export function credentialOf(auth) {
  if (!auth || typeof auth !== "object") return null
  const meta = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const access = String(auth.access ?? auth.key ?? meta.accessToken ?? "").trim()
  const declared = String(meta.kind ?? "").trim().toLowerCase()

  let kind = declared === "oauth" || declared === "cookie" ? declared : ""
  if (!kind) {
    if (looksLikeJwt(access)) kind = "oauth"
    else if (meta.uin && meta.skey) kind = "cookie"
    else {
      const pair = parseCookiePair(access)
      kind = pair?.uin && pair.skey ? "cookie" : access ? "oauth" : ""
    }
  }

  if (kind === "oauth") {
    const token = access || String(meta.accessToken ?? "").trim()
    if (!token) return null
    const identity = String(meta.openid ?? auth.uid ?? auth.accountId ?? "")
    return {
      kind,
      token,
      uin: "",
      skey: "",
      p_uin: "",
      p_skey: "",
      identity,
      // 车道键必须用**账号身份**，不能用会轮换的 token：续期后 access 变了，键一变换，
      // 刚被 429 罚过的车道立刻拿回满桶（10 令牌 × 4 道），60s 冷却也被忘掉
      // （红队 rt-auth P1-1 实测）。没有身份信息时才退回 token 哈希。
      key: bucketKey("oauth", identity || token),
    }
  }
  if (kind === "cookie") {
    const pair =
      meta.uin && meta.skey
        ? {
            uin: String(meta.uin),
            skey: String(meta.skey),
            p_uin: String(meta.p_uin ?? ""),
            p_skey: String(meta.p_skey ?? ""),
          }
        : parseCookiePair(access)
    if (!pair?.skey) return null
    return {
      kind,
      token: "",
      uin: pair.uin,
      skey: pair.skey,
      p_uin: pair.p_uin ?? "",
      p_skey: pair.p_skey ?? "",
      identity: String(meta.openid ?? auth.uid ?? pair.uin ?? ""),
      // 同理：cookie 链路的身份是 uin（skey 会轮换），别把 skey 拌进车道键。
      key: bucketKey("cookie", pair.uin || `${pair.uin}:${pair.skey}`),
    }
  }
  return null
}

/**
 * 归一凭据 → 上游鉴权头。
 *
 * ⚠ cookie 链路必须 uin + skey **成对**且都真实（SPEC §1.2）：
 *   只有 skey / 只有 p_uin+p_skey → NEED_UIN_AND_SKEY；假 skey → VERIFY_SKEY_UIN_FAILED。
 *   所以这里不造占位 uin。
 */
export function authHeaders(cred) {
  if (!cred) return {}
  if (cred.kind === "oauth") return { authorization: `Bearer ${cred.token}` }
  const parts = [`uin=${cred.uin}`, `skey=${cred.skey}`]
  if (cred.p_skey) parts.push(`p_skey=${cred.p_skey}`)
  if (cred.p_uin) parts.push(`p_uin=${cred.p_uin}`)
  return { cookie: parts.join("; ") }
}

/** 消息正文的纯文本（用于估算 transcript 字符数）*/
function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
  }
  return ""
}

function transcriptChars(messages) {
  let total = 0
  for (const message of messages) total += textOf(message?.content).length + 8 // +8 粗算 role/分隔开销
  return total
}

// ── 请求构造 ─────────────────────────────────────────────────────────

/**
 * 客户端对思考的请求 → `enableThinking` 覆盖。
 *
 * 上游只有一个布尔开关，所以把 OpenAI 的 `reasoning_effort`（none/off 关，其余开）
 * 和 `reasoning.enabled` 都折成布尔；没写就返回 undefined，交给模型表默认值。
 */
function thinkingOverrideOf(body) {
  const raw = body?.reasoning_effort ?? body?.reasoning?.effort
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const text = String(raw).trim().toLowerCase()
    return !["none", "off", "0", "false", "disabled"].includes(text)
  }
  if (typeof body?.reasoning === "boolean") return body.reasoning
  if (typeof body?.reasoning?.enabled === "boolean") return body.reasoning.enabled
  return undefined
}

/**
 * OpenAI 请求体 → 归一后的请求体（夹紧 + 裁剪 + 模型归一）。
 *
 * 纯函数（不碰网络、不碰凭据），测试直接打这里。
 */
export function prepareChat(args = {}, { defaultAgent = DEFAULT_AGENT } = {}) {
  const body = { ...(args && typeof args === "object" ? args : {}) }

  // 模型归一：别名 / 展示名 / 裸 id → wire id（未知原样，别拦上游新模型）
  // agent 前缀（`ssl/glm-5.3`）先剥掉再归一：`canonicalModelId` 会把 `TokenHub/glm-5.3`
  // 里的具名空间段当尾段匹配，剥前缀是为了让 `<agent>/<wire id>` 也能命中同一张表。
  const requested = String(body.model ?? "").trim()
  const { agent, id: modelPart } = splitAgentModel(requested)
  const model = modelPart ? canonicalModelId(modelPart) : DEFAULT_MODEL
  body.model = model

  // max_tokens 夹紧：超 8096 不发上游（SPEC §3）
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = body[key]
    if (value === undefined || value === null || value === "") continue
    const n = Number(value)
    if (Number.isFinite(n) && n > MAX_TOKENS_CAP) body[key] = MAX_TOKENS_CAP
  }

  // 上下文裁剪：优先按 token 预算（中英混排时字符数不可靠），char 阈值作为兜底。
  // 上游有效上下文约 200k 字符；这里取模型声明窗口的一半，最多 50k token，
  // 一次裁到一半（target），避免每个请求都重新裁。
  const messages = Array.isArray(body.messages) ? body.messages : []
  let dropped = 0
  const spec = modelSpecs().find((s) => s.id === model)
  const limitTokens = Math.min(50_000, Math.max(8_000, Math.floor(declaredContext(spec ?? {}) / 2)))
  if (estimateMessagesTokens(messages) > limitTokens) {
    const trimmed = trimTranscriptByTokens(messages, {
      limitTokens,
      targetTokens: Math.max(4_000, Math.floor(limitTokens / 2)),
      keepTurns: 8,
    })
    if (Array.isArray(trimmed?.messages)) {
      body.messages = trimmed.messages
      dropped = Number(trimmed.dropped) || 0
    }
  } else if (transcriptChars(messages) > CONTEXT_CHARS_LIMIT) {
    const trimmed = trimTranscript(messages, { limitChars: CONTEXT_CHARS_LIMIT, keepTurns: 8 })
    if (Array.isArray(trimmed?.messages)) {
      body.messages = trimmed.messages
      dropped = Number(trimmed.dropped) || 0
    }
  }

  return {
    model,
    // 本次请求首选的 agent：显式前缀优先，没写就用默认（DEFAULT_AGENT）。
    // 轮转时 loader 会在这个基础上按 AGENTS 顺序换道，见 handleChat。
    agent: AGENTS.includes(agent) ? agent : defaultAgent,
    pinned: Boolean(agent), // 用户显式写了 agent 前缀 → 不再自动轮转（尊重指定）
    body,
    dropped,
    thinking: thinkingOverrideOf(body),
    stream: body.stream === true || body.stream === "true",
    includeUsage: body?.stream_options?.include_usage === true,
  }
}

/** 归一请求体 → 上游请求体（system 走 emphasisPrompt，见 INTEGRATION §1.2）*/
function buildUpstream(prepared, conversationId, cred, includeHistory = true) {
  const upstream = toUpstreamBody(prepared.body, {
    conversationId,
    userId: String(cred?.identity ?? ""),
    thinking: prepared.thinking,
    includeHistory,
  })
  const out = upstream && typeof upstream === "object" ? upstream : {}

  // 上游把模型名放在 user.setting.model（不是 body.model）—— 兜一道，
  // 免得 toUpstreamBody 没写这一格时上游按默认模型回，模型看起来"选不生效"
  if (out.user && typeof out.user === "object") {
    out.user.setting = { ...(out.user.setting ?? {}), model: prepared.model }
  }

  // input.id 必须是 uuid v4（形状有硬校验，SPEC §1.1），x-seqid 用同一个值
  if (!out.input || typeof out.input !== "object") out.input = {}
  if (typeof out.input.id !== "string" || out.input.id.trim() === "") out.input.id = randomUUID()
  return out
}

/** `sessionMode:"reuse"`：同一账号 + 会话 + 车道复用 cid；没有 sessionID 时退化为 fresh。 */
function sessionFor(sessions, key, sessionId, agent) {
  const mapKey = `${key}:${String(sessionId ?? "").trim()}:${agent}`
  let session = sessions.get(mapKey)
  if (!session) {
    if (sessions.size >= SESSION_CAP) {
      const oldest = sessions.keys().next()
      if (!oldest.done) sessions.delete(oldest.value)
    }
    session = { conversationId: newConversationId(agent) }
    sessions.set(mapKey, session)
  }
  return session
}

// ── 响应分流 ─────────────────────────────────────────────────────────

function defaultType(status) {
  if (status === 401) return "authentication_error"
  if (status === 429) return "rate_limit_error"
  if (status === 499) return "client_closed"
  return "upstream_error"
}

function errorResponse(status, message, { type, code, signIn, retryAfterSec } = {}) {
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (signIn) headers[SIGN_IN_HEADER] = signIn
  // 429 必须带 Retry-After，否则宿主只当"临时错误"反复打同一个号（INTEGRATION §1.7）
  if (retryAfterSec) headers["retry-after"] = String(Math.max(1, Math.round(retryAfterSec)))
  // 诊断：2026-12-18 实测 429 是账号级 10 次/滚动分钟，不是每 agent。
  if (status === 429) {
    headers["x-tokenhub-rate-scope"] = "account"
    headers["x-tokenhub-window"] = "60s"
  }

  const kind = type ?? defaultType(status)
  let payload
  try {
    payload = toOpenAiError({ status, message, type: kind, code: code ?? kind })
  } catch {
    payload = undefined
  }
  if (!payload || typeof payload !== "object" || typeof payload.error !== "object" || payload.error === null) {
    payload = { error: { message, type: kind, code: code ?? kind } }
  }
  if (!payload.error.message) payload.error.message = message
  return new Response(JSON.stringify(payload), { status, headers })
}

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

function safeCall(fn, fallback = undefined) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/**
 * 上游 JSON completion → OpenAI SSE 流（客户端要 stream:true 但上游忽略了该参数时）。
 *
 * 真机决定性证据（2026-12-14）：lightai `/assistant/chat` 偶发**忽略 `stream`**，哪怕
 * loader 发的是 SSE 请求，上游仍回 `content-type: application/json` + 完整 `chat.completion`
 * （`choices[0].message.content`，常见 `action:"ask"`）。magpie 宿主按流式读，拿到裸 JSON
 * 一帧都解析不出 → `✗ no answer in Ns`。非流式路径不受影响（走 collectCompletion）。
 * 这与 magpie-ddesign 的「上游回 JSON 但宿主等流」同款，修法一致：转成单 chunk + [DONE]。
 *
 * 正文按 UTF-16 安全边界切片逐帧发（不切在 emoji 代理对中间），reasoning/tool_calls
 * 一并带进首帧 delta；末尾补 choices:[] 的 usage 帧（当 includeUsage）与 [DONE]。
 */
function completionToSse(payload, { model, includeUsage } = {}) {
  const choices = Array.isArray(payload?.choices) ? payload.choices : []
  const lines = []
  const frame = (delta, finish) => {
    lines.push(
      `data: ${JSON.stringify({
        id: payload?.id || "chatcmpl-tokenhub",
        object: "chat.completion.chunk",
        created: payload?.created ?? Math.floor(Date.now() / 1000),
        model: model || payload?.model || "TokenHub",
        choices: [{ index: 0, delta, finish_reason: finish ?? null, logprobs: null }],
      })}\n\n`,
    )
  }

  const first = choices[0]?.message ?? choices[0]?.delta ?? {}
  const delta = {}
  if (typeof first.content === "string" && first.content) delta.content = first.content
  else if (first.content != null && typeof first.content === "object") delta.content = first.content
  const reasoning = first.reasoning_content ?? first.reasoningContent
  if (typeof reasoning === "string" && reasoning) delta.reasoning_content = reasoning
  if (Array.isArray(first.tool_calls) && first.tool_calls.length) delta.tool_calls = first.tool_calls
  // 首帧带 role + 全部正文；空正文也发一帧（保证宿主拿到一个 answer 帧）
  frame({ role: "assistant", ...delta }, null)
  frame({}, first.finish_reason || "stop")

  if (includeUsage && payload?.usage) {
    lines.push(
      `data: ${JSON.stringify({
        id: payload?.id || "chatcmpl-tokenhub",
        object: "chat.completion.chunk",
        created: payload?.created ?? Math.floor(Date.now() / 1000),
        model: model || payload?.model || "TokenHub",
        choices: [],
        usage: payload.usage,
      })}\n\n`,
    )
  }
  lines.push(DONE_SSE)
  return lines.join("")
}

const DONE_SSE = "data: [DONE]\n\n"

/** 上游响应体 → 对象（JSON）或原字符串（纯文本）*/
function parseUpstreamText(text) {
  const trimmed = String(text ?? "").trim()
  if (trimmed === "") return ""
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed
  return safeCall(() => JSON.parse(trimmed), trimmed)
}

function messageOf(info, text) {
  const raw = typeof info?.message === "string" && info.message.trim() ? info.message.trim() : ""
  if (raw) return redactUrl(`TokenHub: ${raw}`)
  const slice = String(text ?? "").trim().slice(0, 300)
  return redactUrl(slice ? `TokenHub 返回错误：${slice}` : "TokenHub 返回了无法识别的错误响应")
}

/**
 * 上游错误 → OpenAI 错误响应。**分流表的实现就在这里**。
 *
 * @param {string} text 上游响应体原文
 * @param {{ httpStatus?: number, onRateLimit?: () => void, retryAfterSec?: number,
 *           retryHint?: boolean }} [hint]
 */
export function failureResponse(text, hint = {}) {
  const { httpStatus = 0, onRateLimit, retryAfterSec, retryHint } = hint
  const payload = parseUpstreamText(text)
  const structured = payload !== null && typeof payload === "object"

  // 终局认证码与旧特征串共用一个判定：HTTP200 信封在这里就能命中，不靠 classifyUpstream 的兜底。
  // 429 优先：限流体里的 invalid/expired 是窗口票据文案，不是账号登录失效，绝不标 expired。
  // HTTP 状态码 429 是**权威信号**：正文里出现 TOKEN_EXPIRED 之类字样也不能翻成 401
  // （那会把还能用的号标成「要重登」，正是分流表反复强调要避免的方向 —— 红队 rt-stream D12）。
  const limited = Number(httpStatus) === 429 || safeCall(() => isRateLimit(payload), false) === true
  // 账号额度/余额耗尽：终局 429，但**不轮换、不罚车道**（换 agent 不会恢复月度额度）。
  const quota = safeCall(() => isQuotaExhausted(payload), false) === true
  const authFailed = !limited && (
    safeCall(() => isAuthCode(payload), false) === true ||
    safeCall(() => isAuthFailure(payload), false) === true
  )
  const info = safeCall(() => classifyUpstream(payload), undefined) ?? {}

  if (authFailed) {
    return errorResponse(401, messageOf(info, text), {
      code: "sign_in_expired",
      type: "authentication_error",
      signIn: "expired",
    })
  }

  if (quota) {
    return errorResponse(429, messageOf(info, text) || "TokenHub: 账号额度或余额已用完。", {
      code: "quota_exhausted",
      type: "quota_exhausted",
      // 月度池不会在分钟级恢复；给一个保守的重试窗口，避免宿主高频重试。
      retryAfterSec: 3600,
    })
  }

  if (limited) {
    // 打满 = 200 + {"code":429}（SPEC §3）。先罚这个账号的 pacer，再回 429 + Retry-After
    if (typeof onRateLimit === "function") safeCall(onRateLimit)
    // 措辞只说「上游限流」，按上游权威 Retry-After 透传；不提网关 failRate，
    // 免得 magpie/网关把它当指数重试放大器。
    const message = retryHint
      ? "TokenHub: 上游限流（rate limit），请按 Retry-After 后再试；这不是余额不足或网关级放大器信号。"
      : messageOf(info, text)
    return errorResponse(429, message, {
      code: "rate_limited",
      type: "rate_limit_error",
      retryAfterSec: retryAfterSec ?? PENALTY_MS / 1000,
    })
  }

  const classified = Number(info?.status)
  const classifiedOk = Number.isFinite(classified) && classified >= 400 && classified <= 599
  const httpOk = Number.isFinite(httpStatus) && httpStatus >= 400 && httpStatus <= 599
  // 「其它非 2xx 透传」：结构化错误信封用归类结果，裸 HTTP 错误用上游自己的状态码
  const status = structured && classifiedOk ? classified : httpOk ? httpStatus : classifiedOk ? classified : 502

  return errorResponse(status, messageOf(info, text), {
    code: typeof info?.code === "string" && info.code ? info.code : "upstream_error",
    type: typeof info?.type === "string" && info.type ? info.type : undefined,
    signIn: info?.signIn,
  })
}

// ── 响应体读取：先偷看头部字节，再原样接回去 ─────────────────────────

const EMPTY_BYTES = new Uint8Array(0)

function toBytes(value) {
  if (!value) return EMPTY_BYTES
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (typeof value === "string") return new TextEncoder().encode(value)
  return EMPTY_BYTES
}

function concatBytes(list) {
  const total = list.reduce((n, b) => n + b.byteLength, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const b of list) {
    out.set(b, at)
    at += b.byteLength
  }
  return out
}

function hasVisible(text) {
  return /[^\s\uFEFF]/.test(String(text ?? ""))
}

/** 头部几字节判定响应类型 */
export function headKind(text) {
  const trimmed = String(text ?? "").replace(/^\uFEFF/, "").trimStart()
  if (trimmed === "") return "empty"
  const first = trimmed[0]
  if (first === "{") return "json"
  if (first === "<") return "html"
  // TCP 可能把字段名 (`data:` / `event:` / `id:`) 拆成单字节 chunk。
  // peekBody 已经把「可能是 SSE 字段前缀但未写完」的片段留在这里 —— 此时判 undecided，
  // 由 peekBody 再读几字节；直接判 text 会把正常 SSE 当错误正文整流返回（red-protocol P1）。
  if (SSE_FIELD_PREFIX.test(trimmed)) return "undecided"
  if (/^(data|event|id)\b/.test(trimmed) || first === ":") return "sse"
  return "text"
}

/** 只是 SSE 字段名的开头（`d` / `da` / `dat` / `e` …），还不足以分类。 */
const SSE_FIELD_PREFIX = /^(?:d|da|dat|e|ev|eve|i|id|r|re|ret|retr|retry)$/i

/**
 * 首帧定性：把「第一帧就是一个错误」的响应在**构造 Response 之前**认出来。
 *
 * 只认 429 / 401 两种（其余交给流内分类）：把 502 也在这里拦掉会误伤正常流里的
 * 心跳帧（`{"code":0}` 之类 classifyUpstream 归不出语义）。
 * 返回 `{ status, text, message }` 或 null。
 */
function earlyFailureOf(head) {
  const text = String(head ?? "").trim()
  if (!text) return null
  // 只取第一帧（到空行为止）：后续正文里出现「额度」之类的字样不该被当错误
  const firstFrame = text.split(/\r?\n\r?\n/)[0] ?? text
  const unwrapped = firstFrame.replace(/^(?:data\s*:\s*)+/i, "").trim()
  if (!unwrapped) return null
  const isJson = /^\{/.test(unwrapped)
  const isErrorFrame =
    /^\[ERROR\]/i.test(unwrapped) ||
    (isJson && !/"(?:content|choices|fullContent|reasoningContent|delta)"/.test(unwrapped))
  if (!isErrorFrame) return null
  const payload = isJson ? (safeCall(() => JSON.parse(unwrapped), null) ?? unwrapped) : unwrapped
  const cls = safeCall(() => classifyUpstream(payload), null)
  if (!cls || (cls.status !== 429 && cls.status !== 401)) return null
  return { status: cls.status, text: unwrapped, message: cls.message, code: cls.code, type: cls.type }
}

/**
 * 从首帧里读上游的 action 标记（客户端靠它区分「最终答案」和「反问」）。
 *
 * 实测（2026-12-06）上游的四种 action：
 *   completion —— 正常答案（taskCompletion 有内容）
 *   ask        —— 反问 + 选项（任务型请求的默认行为，**没有 taskCompletion**）
 *   review     —— 待复核的执行计划
 *   done       —— 收尾
 * 旧版只认 ask|review|done，把最常见的 completion 漏掉了。
 */
export function actionOf(text) {
  const match = /"action"\s*:\s*"?\s*(completion|ask|review|done)\b/i.exec(String(text ?? ""))
  return match ? match[1].toLowerCase() : ""
}

/** `readWithDeadline` 的超时哨兵（不是值，是「没读到」）。 */
const PEEK_TIMEOUT = Symbol("tokenhub.peek-timeout")

/**
 * 带硬上限的 `reader.read()`：超时返回哨兵，**不取消 reader** —— 挂着的那次 read
 * 由 replayStream 接手（ReadableStream 的 read 请求按顺序排队，后到的会先拿到数据）。
 */
function readWithDeadline(reader, ms) {
  if (!(ms > 0)) return Promise.resolve(PEEK_TIMEOUT)
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(PEEK_TIMEOUT), ms)
    timer.unref?.()
  })
  return Promise.race([reader.read(), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 偷看响应体开头（直到出现第一个非空白字符）。
 *
 * 为什么必须偷看：上游错误是 **HTTP 200 + JSON 信封**（SPEC §1.2），
 * 只看 status 会把错误当正常流交给 wire 翻译，最后变成"空回复"。
 */
async function peekBody(res, control = {}) {
  const body = res?.body
  if (!body || typeof body.getReader !== "function") {
    // 非标准响应（测试桩 / body 已被消费）：退化成整段文本
    let text = ""
    try {
      text = typeof res?.text === "function" ? await res.text() : ""
    } catch {
      text = ""
    }
    return { chunks: text ? [new TextEncoder().encode(text)] : [], reader: null, head: text }
  }

  const reader = body.getReader()
  // 首帧 deadline 命中时上层要能**放开这条上游连接**（否则 reader 一直挂着，连接泄漏）。
  control.cancelUpstream = () => {
    try {
      reader.cancel?.()
    } catch {
      /* reader 已释放/已关闭：忽略 */
    }
  }
  const chunks = []
  const decoder = new TextDecoder()
  let head = ""
  let ended = false
  /** 最多嗅探多少字节就强制分类（防恶意/异常上游一直吐单字节前缀） */
  const MAX_PEEK_BYTES = 256
  /** SSE 必须读到**第一帧完整**（空行结尾）：意图头 / 首帧错误只能从整帧里判定 */
  const MAX_FRAME_PEEK_BYTES = 4096
  /**
   * 但**不能为了等第一帧把响应拖住**：真机 TTFB 已经 4–5s，宿主 `provider test` 的耐心只有
   * 6–7s。多等一帧就可能从「正常」变成 `no answer in 6s`（2026-12-14 实测）。
   * 所以等首帧有硬上限：超时就带着「已经读到的字节」放行，让 wire 先发 role 帧
   * （客户端一旦收到帧就不再算「没回答」），分类留给流内逻辑。
   */
  const FRAME_PEEK_MS = 250
  const frameComplete = (t) => /\r?\n\r?\n/.test(t) || /\r\r/.test(t)
  const peekStartedAt = Date.now()
  let timedOut = false
  let peekedBytes = 0
  for (;;) {
    let step
    try {
      step = await readWithDeadline(reader, FRAME_PEEK_MS - (Date.now() - peekStartedAt))
    } catch {
      ended = true
      break
    }
    if (step === PEEK_TIMEOUT) {
      timedOut = true
      break
    }
    if (step.done) {
      ended = true
      break
    }
    const bytes = toBytes(step.value)
    if (bytes.byteLength) {
      chunks.push(bytes)
      head += decoder.decode(bytes, { stream: true })
      peekedBytes += bytes.byteLength
    }
    const visible = hasVisible(head)
    const kind = visible ? headKind(head) : "empty"
    // SSE：读到第一帧结束为止（`x-orcaterm-action` 与首帧错误都藏在整帧里，
    // 只看第一块会让同一个请求的头时有时无 —— 红队 rt-stream D3）。
    if (kind === "sse" || (kind === "undecided" && visible)) {
      if (frameComplete(head) || peekedBytes >= MAX_FRAME_PEEK_BYTES) break
      continue
    }
    if (visible && kind !== "undecided") break
    if (visible && peekedBytes >= MAX_PEEK_BYTES) break
    if (!visible && peekedBytes >= MAX_PEEK_BYTES) break
  }
  if (ended) {
    head += decoder.decode()
    return { chunks, reader: null, head, timedOut }
  }
  return { chunks, reader, head, timedOut }
}

/** 把偷看过的字节 + 剩余流接回去，得到一个完整的原始字节流 */
function replayStream(peeked) {
  const buffered = [...peeked.chunks]
  let reader = peeked.reader
  return new ReadableStream({
    start(controller) {
      for (const bytes of buffered) {
        if (bytes.byteLength) controller.enqueue(bytes)
      }
      if (!reader) controller.close()
    },
    async pull(controller) {
      if (!reader) {
        controller.close()
        return
      }
      try {
        const step = await reader.read()
        if (step.done) {
          controller.close()
          return
        }
        const bytes = toBytes(step.value)
        if (bytes.byteLength) controller.enqueue(bytes)
      } catch (err) {
        controller.error(err)
      }
    },
    cancel(reason) {
      try {
        reader?.cancel?.(reason)
      } catch {
        /* 已经断了 */
      }
      reader = null
    },
  })
}

/** 读干整个响应体 → 文本（用于 JSON 信封）*/
async function drainText(peeked) {
  const chunks = [...peeked.chunks]
  if (peeked.reader) {
    try {
      for (;;) {
        const step = await peeked.reader.read()
        if (step.done) break
        const bytes = toBytes(step.value)
        if (bytes.byteLength) chunks.push(bytes)
      }
    } catch {
      /* 断了就用已读到的部分 */
    }
  }
  return new TextDecoder().decode(concatBytes(chunks))
}

async function safeText(res) {
  try {
    return typeof res?.text === "function" ? await res.text() : ""
  } catch {
    return ""
  }
}

/** 非流式结果里有没有正文（空回复不许静默 200，铁律 4）*/
function hasVisibleContent(completion) {
  const choice = Array.isArray(completion?.choices) ? completion.choices[0] : null
  const message = choice?.message ?? {}
  const content = typeof message.content === "string" ? message.content : ""
  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : ""
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  return content.trim() !== "" || reasoning.trim() !== "" || toolCalls.length > 0
}

function actionHeaders(action, text = "") {
  const headers = {}
  if (action) headers["x-orcaterm-action"] = action
  if (text) {
    const parsed = safeCall(() => parseAnswerEnvelope(String(text)), null)
    if (parsed) {
      // 结构化信封：客户端可以 base64-decode 后直接渲染 question/options，
      // 不用再从正文里猜。限制长度，避免超大头。
      const payload = JSON.stringify({
        action: parsed.action,
        text: String(parsed.text ?? "").slice(0, 4000),
      })
      headers["x-tokenhub-envelope"] = Buffer.from(payload, "utf8").toString("base64").slice(0, 6000)
    }
  }
  return headers
}

/** `init.body` 可能是字符串 / 字节 / 对象（magpie 传的是 JSON 字符串）*/
export function parseInitBody(body) {
  if (body === undefined || body === null) return {}
  if (typeof body === "object" && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) return body
  const text = typeof body === "string" ? body : new TextDecoder().decode(toBytes(body))
  return safeCall(() => JSON.parse(text), {})
}

// ── 主流程 ───────────────────────────────────────────────────────────

/** 车道键（只用于诊断 / 固定产品线；**不参与限流分桶**）。 */
export function laneKeyOf(credKey, agent) {
  return `${String(credKey ?? "")}|${String(agent || DEFAULT_AGENT)}`
}

/**
 * 限流键：**只按账号**。
 *
 * 2026-12-18 实测：12 并发分散到 4 条 agent 车道，仍然只有 10 个成功、2 个 429；
 * 随后每车道补 1 个全部 429。上游是账号级 10 次/滚动分钟，不是 10 次/agent。
 */
export function rateKeyOf(credKey) {
  return String(credKey ?? "").trim() || "*"
}

function rateStateFile() {
  const dir = envAny("STATE_DIR") || join(homedir(), ".magpie-tokenhub")
  return join(dir, "rate-cooldowns.json")
}

function rateStateEnabled() {
  const flag = String(process.env.TOKENHUB_RATE_STATE ?? "").trim()
  if (flag === "0") return false
  if (flag === "1") return true
  // node --test 默认不写用户目录；需要测持久化的用例显式 TOKENHUB_RATE_STATE=1。
  return !process.env.NODE_TEST_CONTEXT
}

function rateStateKey(credKey) {
  return createHash("sha256").update(rateKeyOf(credKey)).digest("hex").slice(0, 16)
}

function loadRateCooldowns() {
  if (!rateStateEnabled()) return {}
  try {
    const file = rateStateFile()
    if (!existsSync(file)) return {}
    const raw = JSON.parse(readFileSync(file, "utf8"))
    const out = {}
    const now = Date.now()
    for (const [key, until] of Object.entries(raw?.accounts ?? {})) {
      if (Number(until) > now) out[key] = Number(until)
    }
    return out
  } catch {
    return {}
  }
}

function saveRateCooldowns(accounts) {
  if (!rateStateEnabled()) return
  try {
    const now = Date.now()
    const keep = {}
    for (const [key, until] of Object.entries(accounts ?? {})) {
      if (Number(until) > now) keep[key] = Number(until)
    }
    const file = rateStateFile()
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, JSON.stringify({ accounts: keep, updatedAt: now }), { mode: 0o600 })
  } catch {
    /* 状态文件失败不能影响请求 */
  }
}

/** 请求前把磁盘上的冷却恢复到 pacer（key 是账号哈希，不落原始身份）。 */
function applyPersistedCooldown(state, cred) {
  const until = Number(state?.rateCooldowns?.[rateStateKey(cred?.key)] ?? 0)
  if (Number.isFinite(until) && until > Date.now()) {
    safeCall(() => state.pacer.setCooldown(rateKeyOf(cred.key), until))
  }
}

/** 罚整个账号（上游 429 是账号级窗口）。 */
async function penalizeLane(state, cred, agent, retryAfterSec) {
  if (!state?.pacer || !cred?.key) return
  // 上游给了权威 Retry-After 就用它（上限 5 分钟，防止异常值把车道锁死）；
  // 拿不到才用本地默认 60s（红队 rt-auth P2-9：上游说 7s，插件自己罚 60s）。
  const sec = Number(retryAfterSec)
  const ms = Number.isFinite(sec) && sec > 0 ? Math.min(sec, 300) * 1000 : undefined
  safeCall(() => state.pacer.penalize(rateKeyOf(cred.key), ms))
  const key = rateStateKey(cred.key)
  const until = Date.now() + (ms ?? 60_000)
  safeCall(() => {
    state.rateCooldowns[key] = until
    saveRateCooldowns(state.rateCooldowns)
  })
}

/** @deprecated 保留给旧调用点：等价于「罚默认车道」。新代码一律用 penalizeLane。 */
async function penalize(state, cred) {
  return penalizeLane(state, cred, DEFAULT_AGENT)
}

/**
 * 换道信号：sendOnce 返回它表示「这条 agent 道被限流了，换下一条再打」。
 * 用 Symbol.for 而不是字面量：测试可以从另一个模块拿到同一个符号做断言。
 */
export const ROTATE = Symbol.for("magpie-tokenhub.rotate-agent")

/**
 * 429 自动换 agent 的开关。默认**开**。
 * `TOKENHUB_AGENT_ROTATION=0|false|off` 关掉（想严格只走一条产品线时用）。
 */
export function rotationEnabled() {
  const raw = String(envAny("AGENT_ROTATION") ?? "").trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off"
}

/**
 * 调试日志（只在 `ORCATERM_DEBUG_FILE` 设了才写）。
 *
 * 放在模块级而不是 handleChat 里：chatFetch 的兜底 catch 也要用它，
 * 而那个 catch 在 handleChat 之外（2026-12-14 修宿主崩溃时踩到的）。
 */
/** 环境变量别名读取：`TOKENHUB_*` 优先，回退历史名 `ORCATERM_*`（老配置不必改）。 */
export function envAny(primary, legacy) {
  const a = process.env[`TOKENHUB_${primary}`]
  if (a !== undefined && String(a).trim() !== "") return a
  const b = process.env[`ORCATERM_${legacy ?? primary}`]
  return b === undefined ? undefined : b
}

/** 调试日志文件路径（`TOKENHUB_DEBUG_FILE`，旧名 `ORCATERM_DEBUG_FILE`）。 */
export function debugFile() {
  return String(envAny("DEBUG_FILE") ?? "").trim()
}

function debugLog(line) {
  const f = debugFile()
  if (!f) return
  try {
    appendFileSync(f, `[${new Date().toISOString()}] ${line}\n`)
  } catch {
    /* 调试日志失败不影响业务 */
  }
}

/**
 * 调试日志脱敏：和 errors.mjs 的 redactUrl 不同，这里要把**上游正文里可能回显的凭据**
 * 也盖掉。只用于 TOKENHUB_DEBUG_FILE 打开时的本地诊断，绝不打印 Authorization/Cookie/
 * accessToken/refreshToken 的真实值。
 */
function redactDebug(text) {
  let s = String(text ?? "")
  s = s.replace(
    /\b(authorization|access[_-]?token|refresh[_-]?token|token|skey|p[_-]?skey|cookie|csrf(?:code)?|secret|api[_-]?key)\b\s*[:=]\s*["']?[^\s"',;}]+/gi,
    "$1=<redacted>",
  )
  s = s.replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "<jwt-redacted>")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{24,}\b/g, "<jwt-redacted>")
  s = s.replace(/\b[A-Za-z0-9+/]{60,}={0,2}\b/g, "<long-b64-redacted>")
  return s
}

/**
 * 把一次真实上游响应的状态、少量**安全**响应头与正文前缀写进调试日志。
 * 响应头白名单排除 set-cookie / authorization 等任何可能带凭据的字段。
 */
function debugUpstreamResponse(res, headText, tag = "") {
  if (!debugFile()) return
  try {
    const h = res?.headers
    const get = (name) => (typeof h?.get === "function" ? String(h.get(name) ?? "") : "")
    const SAFE = [
      "content-type",
      "content-length",
      "server",
      "retry-after",
      "x-orcaterm-action",
      "date",
      "connection",
      "transfer-encoding",
      "cache-control",
    ]
    const heads = SAFE.map((n) => `${n}=${get(n)}`).join(" ")
    const prefix = `upstreamResponse${tag ? ` tag=${tag}` : ""}`
    debugLog(`${prefix} status=${res?.status} ok=${res?.ok} ${heads}`)
    if (headText !== undefined && headText !== null) {
      const t = String(headText)
      debugLog(`${prefix} bodyHeadLen=${t.length} preview=${redactDebug(t.slice(0, 2048))}`)
    }
  } catch {
    /* 调试日志失败不影响业务 */
  }
}

async function handleChat(args, creds, state) {
  const body = args && typeof args === "object" ? args : {}
  const cred = credentialOf(creds)
  if (!cred) {
    // 未登录：明确 401 + 重新登录信号。
    // ⚠ 这是**相对 1111 的有意改进**：1111 在这里 `return {}`，magpie 会把它当成
    //   「插件没配好」而不是「需要登录」，用户不知道该干什么。这里用 401 + 同一个
    //   `X-Magpie-Sign-In: expired` 头，卡片直接显示「需要重新登录」。
    return errorResponse(401, SIGN_IN_HINT, { code: "sign_in_required", signIn: "expired" })
  }
  applyPersistedCooldown(state, cred)

  let prepared = prepareChat(body, { defaultAgent: state.defaultAgent })
  // 远程图片只在视觉模型上处理；失败/私网/超限会保留原 URL（body 里有明确占位）。
  if (state.remoteImages && supportsImages(prepared.model)) {
    const messages = await inlineRemoteImages(prepared.body.messages)
    if (messages !== prepared.body.messages) prepared = { ...prepared, body: { ...prepared.body, messages } }
  }
  return rotateOverAgents(body, cred, prepared, state)
}

/**
 * 多 agent 轮转外壳：按「首选 agent 打头 + AGENTS 声明顺序」依次试，
 * 某条道被限流（ROTATE）就换下一条；全部撞墙才把最后一次的 429 透给宿主。
 *
 * 为什么这样最快条限流是每 agent 10 次/分（额度池才是账号级单池），
 * 四条道 = 四份突发容量。撞墙时换道**立刻**能再打，而不是罚 60 秒干等。
 *
 * 什么时候**不**轮转：
 *   · 用户在模型 id 上显式写了 agent 前缀（`ssl/glm-5.3`）—— 尊重指定，pinned=true
 *   · `TOKENHUB_AGENT_ROTATION=0`
 *   · 已经往客户端写过字节（流式响应一旦 return 就不可能再换道）
 */
async function rotateOverAgents(body, cred, prepared, state) {
  const base = [prepared.agent, ...AGENTS.filter((a) => a !== prepared.agent)]
  // 429 是账号级窗口，换道不会恢复额度，只会把一次失败放大成最多 4 次无效请求。
  // 车道只保留“显式 pinned”语义（模型前缀 / lane 选项），不再自动轮转。
  const canRotate = false
  const tried = []
  let last = null

  // 选道：非 pinned 请求按「是否冷却 → 还要等多少令牌」排序（两个查询都只读，
  // 不扣令牌、不制造配额）。旧实现每次都从默认道开始、在 wait() 里先睡满 60 秒 ——
  // 健康道明明可用也跟着等。pinned / 关轮转时 order 就是 base，行为不变。
  const order = canRotate ? rankLanes(state, cred, base) : base

  // 全部道**都在冷却**：立刻回 429 + Retry-After（最近一条道的剩余冷却），不干等。
  // pinned / 关轮转时只看「这一条道」—— 但同样不能睡满 60 秒：宿主 17s 就放弃，
  // 用户看到的是超时而不是 429（红队 rt-auth P1-2 实测 pinned 冷却道 60001ms）。
  const checkLanes = canRotate ? order : order.slice(0, 1)
  if (checkLanes.length > 0 && checkLanes.every((agent) => isCooling(state, cred, agent))) {
    debugLog(`rotate all-cooling: order=${checkLanes.join(",")} retryAfter=${earliestCooldownSec(state, cred, checkLanes)}`)
    return terminalRateLimited(state, cred, {
      tried: checkLanes,
      lastAgent: checkLanes[0],
      retryAfterSec: earliestCooldownSec(state, cred, checkLanes),
      message: canRotate
        ? "TokenHub: 四条道都在限流冷却中，请按 Retry-After 后再试。"
        : "TokenHub: 这条车道正在限流冷却中，请按 Retry-After 后再试。",
      penalize: false, // 只是「还在冷却」，不是刚被限流，不能二次惩罚
    })
  }

  for (const agent of order) {
    // 已经尝试过的道不再重复发送
    if (tried.includes(agent)) continue
    const out = await sendOnce(body, cred, prepared, state, agent)
    if (out && typeof out === "object" && out[ROTATE]) {
      tried.push(agent)
      last = out
      debugLog(`rotate agent=${agent} rate-limited; tried=${tried.join(",")}; canRotate=${canRotate}`)
      if (!canRotate) break
      continue
    }
    return out
  }

  // 所有道都被限流 / 全部冷却：透上游权威的 Retry-After（拿不到才回退 60s），绝不空 200。
  // ⚠ 终局状态必须锁定 429：ROTATE 信号只带 text，若这里走 httpStatus:0 + 靠正文猜限流，
  //   "Too busy" 这种普通文案就会被降成 502、Retry-After 头也一起丢（red-protocol P1）。
  const lastAgent = tried[tried.length - 1] ?? prepared.agent
  if (last && Number(last.httpStatus) === 429) {
    return terminalRateLimited(state, cred, {
      tried,
      lastAgent,
      retryAfterSec: last.retryAfterSec,
      message: String(last.message ?? last.text ?? "TokenHub: 上游限流（rate limit）"),
      penalize: false, // 每条道在 ROTATE 分支已经罚过一次
    })
  }
  return terminalRateLimited(state, cred, {
    tried,
    lastAgent,
    retryAfterSec: last?.retryAfterSec ?? earliestCooldownSec(state, cred, order),
    rawText: last?.text ?? "",
    penalize: true,
  })
}

/** 终局 429（轮转全部失败 / 全部冷却共用一个出口，保证头与状态一致） */
function terminalRateLimited(state, cred, { tried, lastAgent, retryAfterSec, message, rawText, penalize }) {
  const res = message
    ? errorResponse(429, message, { code: "rate_limited", type: "rate_limit_error", retryAfterSec })
    : failureResponse(String(rawText ?? ""), {
        httpStatus: 429, // 轮转终局只可能来自 429 换道或冷却跳过，锁死 429 不再猜正文
        onRateLimit: penalize ? () => penalizeLane(state, cred, lastAgent) : undefined,
        retryAfterSec,
        retryHint: true,
      })
  try {
    res?.headers?.set?.("x-tokenhub-agents-tried", tried.join(","))
    res?.headers?.set?.("x-tokenhub-agent", String(lastAgent))
  } catch {
    /* 头写不进去也不影响错误正文 */
  }
  return res
}

/** 这条道是否在限流冷却中（只读查询；pacer 没有该能力时视为不冷却） */
function isCooling(state, cred, agent) {
  const pacer = state?.pacer
  if (!pacer || typeof pacer.cooling !== "function" || !cred?.key) return false
  return Boolean(safeCall(() => pacer.cooling(rateKeyOf(cred.key)), false))
}

/**
 * 按「最早可用」排序车道（稳定：等长时保留首选道在前）。
 * cooling 的道统一排到后面，且用冷却剩余时间做次序 —— 全冷却时这个顺序也是最省等的。
 */
function rankLanes(state, cred, base) {
  const pacer = state?.pacer
  if (!pacer || typeof pacer.eligibleIn !== "function" || !cred?.key) return base
  const waitOf = (agent) => {
    const n = safeCall(() => Number(pacer.eligibleIn(rateKeyOf(cred.key))), 0)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  return base
    .map((agent, index) => ({ agent, index, cooling: isCooling(state, cred, agent), wait: waitOf(agent) }))
    .sort((a, b) => {
      if (a.cooling !== b.cooling) return a.cooling ? 1 : -1
      if (a.wait !== b.wait) return a.wait - b.wait
      return a.index - b.index
    })
    .map((x) => x.agent)
}

/** 全部车道冷却时，最近一条道还要等多久（秒）；拿不到就回退 60s。 */
function earliestCooldownSec(state, cred, lanes = AGENTS) {
  if (!cred?.key || typeof state?.pacer?.eligibleIn !== "function") return undefined
  let best = Infinity
  for (const agent of lanes) {
    const wait = Number(state.pacer.eligibleIn(rateKeyOf(cred.key)))
    if (Number.isFinite(wait) && wait >= 0) best = Math.min(best, wait)
  }
  return Number.isFinite(best) && best > 0 ? Math.ceil(best / 1000) : undefined
}

/**
 * 打一次上游（单个 agent）。返回二选一：
 *   · `Response`                      —— 最终结果（成功，或不可轮转的错误）
 *   · `{ [ROTATE]: true, text, retryAfterSec }` —— 这条道被限流，请换 agent
 *
 * ⚠ 所有 ROTATE 分支都在「peek 首包 / 聚合完成」阶段，也就是**还没往客户端写任何字节**
 *   的时候。流式响应一旦 return，就不可能再轮转（写了半截再换道 = 正文重复）。
 */
async function sendOnce(body, cred, prepared, state, agent) {
  const lane = rateKeyOf(cred.key)
  // fresh（默认）：每次新 cid + 全量 transcript，避免上游再叠一份服务端历史。
  // reuse（实验）：复用 cid + 只发本轮输入，依赖上游 `sseresume=true` 的会话记忆。
  const sessionId = String(body?.sessionID ?? body?.session_id ?? "").trim()
  const reuse = state.sessionMode === "reuse" && sessionId
  const conversationId = reuse
    ? sessionFor(state.sessions, cred.key, sessionId, agent).conversationId
    : newConversationId(agent)
  const upstream = buildUpstream(prepared, conversationId, cred, !reuse)

  const headers = {
    accept: "text/event-stream",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    "content-type": "application/json",
    origin: UPSTREAM_ORIGIN,
    referer: UPSTREAM_REFERER,
    "user-agent": USER_AGENT,
    // x-seqid 是**本次请求**的 id（不是会话 id），与 input.id 同一个值
    "x-seqid": upstream.input.id,
    ...authHeaders(cred),
    // oauth 链路（JWT）要带 x-product，上游据此识别产品线；cookie 链路不需要。
    // ⚠ 值恒为 `orcaterm`（不是当前 agent）：cvm / lighthouse / ssl 三条线实测都固定发这个值，
    //   它是**上游协议事实**，不是插件身份 —— 改成 `tokenhub` 会被上游当未知产品线拒绝。
    ...(cred.kind === "oauth" ? { "x-product": "orcaterm" } : {}),
  }

  // 节流：车道 = 账号 + agent（见 laneKeyOf）。minIntervalMs=0 时整段跳过（测试/压测用）
  // ⚠ wait 必须可取消：冷却中的道会让请求睡很久，客户端 abort 后还占着车道就是白占一分钟
  //   （红队 rt-auth P1-3 实测 abort 后仍 60002ms 才返回）。
  if (state.minIntervalMs > 0) {
    // 先查这条道还要等多久：超过宿主耐心就不要在本地睡，交给轮换/终局 429。
    const waitMs = Number(safeCall(() => state.pacer.eligibleIn(lane), 0))
    const maxWait = Number.isFinite(Number(state.maxPreSendWaitMs)) ? Number(state.maxPreSendWaitMs) : MAX_PRE_SEND_WAIT_MS
    if (Number.isFinite(waitMs) && waitMs > maxWait) {
      return {
        [ROTATE]: true,
        deferred: true,
        httpStatus: 429,
        retryAfterSec: Math.ceil(waitMs / 1000),
        message: `TokenHub: 这条车道还要等 ${Math.ceil(waitMs / 1000)} 秒才可用。`,
      }
    }
    try {
      await state.pacer.wait(lane, { signal: state.signal ?? body.signal })
    } catch (err) {
      if (err?.name === "AbortError" || (state.signal ?? body.signal)?.aborted) {
        return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
      }
      /* pacer 自己出错不该拦请求 */
    }
  }

  const signal = state.signal ?? body.signal
  let res
  // cookie 链路必须带 skey 派生的 csrfCode（ref-orcaterm 的配方）；oauth 链路没有 skey，留空。
  // URL 由 agent 现生成：`name=<agent>` 是唯一区分产品线的地方（换 agent = 换限流车道）。
  const chatUrl = chatUrlFor(agent).replace(
    /csrfCode=[^&]*/,
    `csrfCode=${cred.kind === "cookie" ? csrfCode(cred.skey) : ""}`,
  )
  // GET /models 等计费 POST 之外已核实的只读路才允许连接级自动重试；
  // chat POST 一律关重试（保守策略），避免重发产生双倍计费/副作用。
  const RETRYABLE = /ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|socket connection was closed|fetch failed/i
  void RETRYABLE // 保留给将来只读 GET 出口复用；chat POST 路径绝不进入重试分支
  const MAX_FETCH_ATTEMPTS = 1 // chat POST：绝不连接级自动重试
  // 首帧总预算的起点：响应头 + 首帧共用这一条时钟（宿主 17s 耐心，见 firstFrameDeadlineMs）。
  const startedAt = Date.now()
  for (let attempt = 1; ; attempt++) {
    try {
      if (debugFile()) {
        debugLog(
          `fetch attempt=${attempt} url=${chatUrl.split("?")[0]} bodyBytes=${JSON.stringify(upstream).length} ` +
            `stream=${JSON.stringify(upstream).includes('"stream":true')} ` +
            `headers=${Object.keys(headers).join(",")} cookieLen=${String(headers.cookie ?? "").length} ` +
            `signalAborted=${Boolean(signal?.aborted)}`,
        )
      }
      // 独立响应头 deadline：Bun 经代理偶发「连上但不给头且吞 signal」，不能无限等。
      res = await awaitResponseHead(
        httpFetch(chatUrl, {
          method: "POST",
          // ⚠ 不要加 connection: close —— 实测它对 ECONNRESET 没有帮助，
          //   却让 node:https 的 keepAlive agent 失效、每次请求多一次 TLS 握手
          //   （2026-12-02 用户实测「很久不出字」，一部分就是每次重握手的开销）。
          headers,
          body: JSON.stringify(upstream),
          signal,
        }),
        headDeadlineMs(),
      )
      debugUpstreamResponse(res, "", "headers")
      break
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") {
        return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
      }
      debugLog(`fetch threw attempt=${attempt} name=${err?.name} code=${err?.code ?? ""} msg=${redactDebug(String(err?.message ?? err)).slice(0, 300)}`)
      // 响应头 deadline 命中：上游连头都没回，明确 504 语义（宿主按 timeout 处理，不是静默拒绝）。
      // 绝不重发 POST（请求可能已到上游，重发=双倍计费），与 net.mjs SAFE_RETRY 同律。
      if (err?.code === "upstream_head_timeout") {
        return errorResponse(504, `TokenHub 上游在 ${headDeadlineMs()}ms 内没有返回响应头（建连成功，等待响应超时）。`, {
          code: "upstream_timeout",
        })
      }
      // chat POST 不重试：任何网络错误都直接 502，把决定权交回宿主/用户。
      return errorResponse(502, redactUrl(`连接 TokenHub 上游失败（attempt=${attempt}/${MAX_FETCH_ATTEMPTS} · build=r4）：${err?.message ?? err}`), {
        code: "upstream_unreachable",
      })
    }
  }

  if (!res || typeof res !== "object") {
    return errorResponse(502, "上游没有返回响应对象。", { code: "upstream_unreachable" })
  }

  // 上游正常路径恒 200；真出现非 2xx 时按分流表处理
  if (res.ok === false) {
    const text = await safeText(res)
    debugUpstreamResponse(res, text, "non2xx")
    // 状态行上的 429（少数网关会正常用状态码）：先换道，换无可换再透 429
    if (Number(res.status) === 429) {
      await penalizeLane(state, cred, agent, retryAfterSecOf(res, text))
      return {
        [ROTATE]: true,
        text,
        httpStatus: 429,
        retryAfterSec: retryAfterSecOf(res, text),
        message: "TokenHub: 上游限流（rate limit），请按 Retry-After 后再试。",
      }
    }
    return failureResponse(text, {
      httpStatus: Number(res.status) || 0,
      onRateLimit: () => penalizeLane(state, cred, agent),
      retryAfterSec: retryAfterSecOf(res, text),
      retryHint: Number(res.status) === 429,
    })
  }

  const peeked = await (async () => {
    const control = {}
    const frameBudget = firstFrameDeadlineMs()
    const remaining = frameBudget > 0 ? frameBudget - (Date.now() - startedAt) : 0
    try {
      return frameBudget > 0
        ? await withDeadline(peekBody(res, control), Math.max(1, remaining), "等待上游首帧")
        : await peekBody(res, control)
    } catch (err) {
      // 放开这条上游连接（reader 还挂着就是泄漏），再回明确错误；绝不重发 POST。
      control.cancelUpstream?.()
      if (signal?.aborted || err?.name === "AbortError") {
        return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
      }
      if (err?.code === "upstream_timeout") {
        debugLog(`first-frame deadline hit after ${Date.now() - startedAt}ms (budget=${frameBudget}ms)`)
        return errorResponse(504, `TokenHub 上游在 ${frameBudget}ms 内没有吐出第一帧（响应头已到，正文未到）。`, {
          code: "upstream_timeout",
        })
      }
      return errorResponse(502, redactUrl(`读取上游首帧失败：${err?.message ?? err}`), { code: "upstream_unreachable" })
    }
  })()
  if (peeked instanceof Response) return peeked
  debugUpstreamResponse(res, peeked.head, "peek")
  // 首帧没等到（上游只给了头）：**不能**当空响应，直接放行给 wire —— 它会先发 role 帧，
  // 宿主一收到帧就不再算「没回答」；真要一直没正文，还有空闲看门狗兜底。
  const slowBody = peeked.timedOut === true && !String(peeked.head ?? "").trim()
  const kind = slowBody ? "sse" : headKind(peeked.head) // "undecided" 已在 peekBody 内读完，正常不会出现
  const onRateLimit = () => penalizeLane(state, cred, agent)
  const promptTokens = estimateMessagesTokens(prepared.body.messages)

  if (kind === "empty") {
    return errorResponse(502, "TokenHub 返回了空响应（不是 SSE 流）。可能是上游故障或凭据被静默拒绝。", {
      code: "upstream_empty",
    })
  }

  if (kind === "json") {
    const text = await drainText(peeked)
    const payload = parseUpstreamText(text)
    // 极少数代理层会直出 JSON 补全体：有 choices 就原样透传
    // ⚠ 但**客户端要流式时**不能回裸 JSON —— 上游忽略了 stream 参数（真机实测偶发），
    //   magpie 宿主按 SSE 读会一帧都解析不出，报 `no answer in Ns`。转成单 chunk + [DONE]。
    if (payload && typeof payload === "object" && Array.isArray(payload.choices)) {
      if (prepared.stream) {
        debugLog(`upstream ignored stream=true: JSON completion converted to SSE (choices=${payload.choices.length})`)
        const headers = {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          ...actionHeaders(payload.action ? String(payload.action).toLowerCase() : actionOf(text), text),
        }
        return new Response(completionToSse(payload, { model: prepared.model, includeUsage: prepared.includeUsage }), {
          status: 200,
          headers,
        })
      }
      return jsonResponse(200, payload, actionHeaders(actionOf(text), text))
    }
    // HTTP 200 + body code:429 —— 上游「打满 10 次/分」的唯一信号（假绿信封）。
    // 这里必须在 failureResponse 之前判：换了 agent 立刻能再打，比罚 60 秒快得多。
    // ⚠ isRateLimit 吃的是**上游原始 payload/文本**（它内部自己 normalize），
    //   不要先 classifyUpstream 再判 —— 归一后的错误对象里没有 code/httpStatus 字段。
    if (safeCall(() => isQuotaExhausted(payload ?? text), false)) {
      return errorResponse(429, "TokenHub: 账号额度或余额已用完（本月 hunyuan_ai 额度为账号级单池）。", {
        code: "quota_exhausted",
        type: "quota_exhausted",
        retryAfterSec: 3600,
      })
    }
    if (safeCall(() => isRateLimit(payload ?? text), false)) {
      await penalizeLane(state, cred, agent, retryAfterSecOf(res, text))
      return {
        [ROTATE]: true,
        text,
        httpStatus: 429,
        retryAfterSec: retryAfterSecOf(res, text),
        message: "TokenHub: 上游限流（rate limit），请按 Retry-After 后再试。",
      }
    }
    return failureResponse(text, { httpStatus: Number(res.status) || 0, onRateLimit, retryAfterSec: retryAfterSecOf(res, text) })
  }

  if (kind === "html") {
    const text = await drainText(peeked)
    // 登录页 = cookie 链路的 skey 失效。必须回到 401 + X-Magpie-Sign-In: expired，
    // 否则卡片只显示「非 SSE 响应」，用户不知道要重新登录。
    if (isLoginPage(text)) {
      return errorResponse(401, "TokenHub: 上游返回了登录页，登录态已失效，请重新登录。", {
        code: "sign_in_expired",
        type: "authentication_error",
        signIn: "expired",
      })
    }
    return failureResponse(text, {
      httpStatus: 0,
      onRateLimit,
      retryAfterSec: retryAfterSecOf(res, text),
    })
  }

  if (kind !== "sse") {
    const text = await drainText(peeked)
    return failureResponse(text, { httpStatus: Number(res.status) || 0, onRateLimit, retryAfterSec: retryAfterSecOf(res, text) })
  }

  // 首帧就能定性的错误必须在**返回 Response 之前**归一（红队 rt-stream D2）。
  // 流式响应一旦开写，错误只能以「断流」出现：magpie 看不到 429 就不会换道、
  // 看不到 401 就不会提示重登 —— 同一份上游响应在流式/非流式下分流不一致。
  const early = peeked.head.length <= 4096 ? earlyFailureOf(peeked.head) : null
  if (early?.code === "quota_exhausted") {
    return errorResponse(429, early.message, {
      code: "quota_exhausted",
      type: "quota_exhausted",
      retryAfterSec: 3600,
    })
  }
  if (early?.status === 429) {
    await penalizeLane(state, cred, agent, retryAfterSecOf(res, early.text))
    return {
      [ROTATE]: true,
      text: early.text,
      httpStatus: 429,
      retryAfterSec: retryAfterSecOf(res, early.text),
      message: "TokenHub: 上游限流（rate limit），请按 Retry-After 后再试。",
    }
  }
  if (early?.status === 401) {
    return errorResponse(401, early.message, {
      type: "authentication_error",
      code: "sign_in_expired",
      signIn: "expired",
    })
  }

  const headerAction = String(res.headers?.get?.("x-orcaterm-action") ?? "").trim().toLowerCase()
  const action = /^(ask|review|done)$/.test(headerAction) ? headerAction : actionOf(peeked.head)
  const extra = actionHeaders(action, peeked.head)

  // wire 的 onAction 是从「上游响应对象的 headers」上读的（见 wire.notifyAction），
  // 所以这里把「偷看过的字节流 + 意图头」重新包成一个 Response 交给它。
  const upstreamResponse = new Response(replayStream(peeked), {
    headers: action ? { "x-orcaterm-action": action } : {},
  })

  if (prepared.stream) {
    let sse
    try {
      sse = translateSse(upstreamResponse, {
        model: prepared.model,
        includeUsage: prepared.includeUsage,
        idleMs: state.idleMs,
        promptTokens,
        emitReasoning: prepared.thinking !== false,
      })
    } catch (err) {
      return errorResponse(502, redactUrl(`翻译上游 SSE 失败：${err?.message ?? err}`), { code: "wire_error" })
    }
    const payload = typeof sse === "string" ? sse : sse.pipeThrough(new TextEncoderStream())
    return new Response(payload, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...extra,
      },
    })
  }

  let completion
  try {
    completion = await collectCompletion(upstreamResponse, {
      model: prepared.model,
      promptTokens,
      emitReasoning: prepared.thinking !== false,
    })
  } catch (err) {
    if (signal?.aborted) return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
    // collectCompletion 在「空流 / 只有结束标记 / 流里 [ERROR]」时会带 statusCode 抛出来，
    // 那就是归一后的上游错误：按分流表走，别一律压成 502 把 401/429 的信息丢掉。
    const status = Number(err?.statusCode)
    if (Number.isFinite(status) && status !== 502 && status >= 400 && status <= 599) {
      const signIn = err?.signIn === "expired" ? "expired" : undefined
      const status429 = status === 429
      // 额度耗尽：终局，不轮换（换 agent 不会恢复月度额度）。
      if (err?.type === "quota_exhausted" || err?.code === "quota_exhausted") {
        return errorResponse(429, String(err?.message ?? err), {
          code: "quota_exhausted",
          type: "quota_exhausted",
          retryAfterSec: 3600,
        })
      }
      // 非流式聚合阶段的 429：此刻**还没往客户端写任何字节**，所以仍然可以换道
      if (status429) {
        const retryAfterSec = retryAfterSecOf(res, String(err?.message ?? err))
        await penalizeLane(state, cred, agent, retryAfterSec)
        return {
          [ROTATE]: true,
          text: String(err?.message ?? err),
          httpStatus: 429,
          retryAfterSec,
          message: String(err?.message ?? err),
        }
      }
      return errorResponse(status, redactUrl(String(err?.message ?? err)), {
        code: signIn ? "sign_in_expired" : "upstream_error",
        type: typeof err?.type === "string" ? err.type : undefined,
        signIn,
      })
    }
    return errorResponse(502, redactUrl(`聚合上游 SSE 失败：${err?.message ?? err}`), { code: "wire_error" })
  }

  if (!hasVisibleContent(completion)) {
    return errorResponse(502, "上游流里没有任何正文（空回复）。这类响应通常是凭据被拒或上游故障，请查看 magpie 日志。", {
      code: "upstream_empty",
    })
  }

  const completionAction =
    typeof completion?.action === "string" ? String(completion.action).toLowerCase() : action
  return jsonResponse(
    200,
    completion,
    actionHeaders(completionAction, completion?.choices?.[0]?.message?.content ?? ""),
  )
}

/**
 * 最小间隔：`options.minIntervalMs` → `ORCATERM_MIN_INTERVAL_MS` → SPEC 默认 6000ms。
 * 显式 0 表示不节流（单元测试用），不是"没配"。
 */
function resolveMinInterval(options = {}) {
  const raw = options?.minIntervalMs
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return envNumber("TOKENHUB_MIN_INTERVAL_MS") ?? envNumber("ORCATERM_MIN_INTERVAL_MS") ?? MIN_REQUEST_INTERVAL_MS
}

/**
 * loader 钩子 —— **只有一种形状**：宿主契约。
 *
 *   const { baseURL, apiKey, fetch } = await loaderHook(input, options)(getAuth)
 *
 * 为什么只留这一种：两份线上跑通的实现都是它（_audit/1111 loader.mjs:682-696、
 * _audit/ref-orcaterm index.mjs:2271-2272），SPEC §4 早先写的 `async (args) => Response`
 * 是猜的形状，已废弃。两套语义并存会让装配层二选一、读代码的人二选一，
 * 所以「按请求体发一次聊天」这件事被收成内部函数 `chatFetch`，`fetch` 只是它的薄包装。
 *
 * `apiKey` 是占位：上游只认 cookie / Bearer，但这个字段不能为空，否则宿主会当成
 * 「没配 key」的 provider。
 */
export function loaderHook(input = {}, options = {}) {
  const minIntervalMs = resolveMinInterval(options)
  setTransportPreference(options.transportPrefer)
  const state = {
    minIntervalMs,
    pacer: createPacer({ minIntervalMs, penaltyMs: PENALTY_MS }),
    rateCooldowns: loadRateCooldowns(),
    sessionMode: options.sessionMode === "reuse" ? "reuse" : "fresh",
    sessions: new Map(),
    remoteImages: options.remoteImages !== false,
    defaultAgent: AGENTS.includes(String(options.lane ?? "").toLowerCase())
      ? String(options.lane).toLowerCase()
      : DEFAULT_AGENT,
    maxPreSendWaitMs: Number(options.maxPreSendWaitMs) || MAX_PRE_SEND_WAIT_MS,
    idleMs: Number(options.idleMs) > 0 ? Number(options.idleMs) : idleMs(),
  }

  return async (getAuth) => {
    // 宿主一定传函数（auth.getAuth 的返回）；直调场景可能给对象或什么都不给，
    // 这里容忍但不改变语义：**凭据来源只有一个**，拿不到就按未登录处理。
    const authSource =
      typeof getAuth === "function"
        ? getAuth
        : async () => getAuth ?? input?.auth ?? input?.creds ?? input?.getAuth?.() ?? null

    /**
     * 一次聊天请求：OpenAI 请求体进，标准 Response 出。
     * 这是热路径的**唯一**入口，`fetch` 只负责把 (target, init) 拆成请求体。
     */
    const chatFetch = async (reqBody, signal) => {
      // getAuth 抛错 = 未登录（不能让异常冒到宿主的 SDK 里，那会被当成插件崩了）
      let auth = null
      try {
        auth = (await authSource()) ?? null
      } catch {
        auth = null
      }
      // ⚠ 外层兜底：handleChat 内部任何未捕获的异常（尤其是读上游首包时 socket 被
      //   上游 RST 掉的 ECONNRESET）都会以 reject 的形式冒到宿主 SDK —— 在 Bun 里那
      //   直接是一个**未处理的 promise 拒绝**，插件宿主整个退出（2026-12-14 实测：
      //   `magpie provider test tokenhub` → `the plugin host quit: exit status 1`，
      //   trace 只有 node:_http_client destroyRequestOnSocketNT / socket hang up）。
      //   这里一律转成 502 信封，宿主看到的是「这次请求失败」，不是「插件崩了」。
      try {
        return await handleChat(reqBody && typeof reqBody === "object" ? reqBody : {}, auth, { ...state, signal })
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") {
          return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
        }
        const msg = String(err?.message ?? err ?? "未知错误")
        debugLog(`chatFetch threw name=${err?.name} msg=${redactDebug(msg).slice(0, 300)}`)
        const signIn = err?.signIn === "expired" ? "expired" : undefined
        return errorResponse(502, `TokenHub 请求失败：${msg.slice(0, 300)}`, {
          code: /socket hang up|ECONNRESET|other side closed/i.test(msg) ? "upstream_reset" : "upstream_error",
          ...(signIn ? { signIn } : {}),
        })
      }
    }

    return {
      baseURL: BASE_V1,
      apiKey: "tokenhub",
      // target 被忽略：本插件只有一个出口（CHAT_URL，见 context.mjs）
      fetch: (target, init) => chatFetch(parseInitBody(init?.body), init?.signal ?? target?.signal),
    }
  }
}

// 供测试引用（不是钩子）
export const _internal = { PENALTY_MS, UPSTREAM_ORIGIN }
