// src/errors.mjs —— 上游错误的归一化
//
// 这个 provider 的错误几乎都**不在 HTTP 状态码里**（SPEC §1.2）：
//
//   HTTP 200 + {"code":500,"message":"NEED_UIN_AND_SKEY"}      ← 没登录
//   HTTP 200 + {"code":500,"message":"VERIFY_SKEY_UIN_FAILED"}  ← 票是假的/过期
//   HTTP 200 + {"code":429,"message":"Rate limit exceeded: chat-rpm"}  ← 打满 10 次/分钟
//   HTTP 200 + `data: [ERROR]: …`（流里）                        ← 额度用完 / 模型不可用
//
// 所以只看 status 的健康检查必然假绿；必须把 body 归一成 `{status, type, message, signIn}`，
// 让 loader 能决定：换号（429）、标记需要重登（401）、还是当上游故障（502）。

/** 登录失效的特征串。上游用 code 500 配这些 message，没有任何别的信号。 */
const AUTH_TOKENS =
  /NEED_UIN_AND_SKEY|VERIFY_SKEY_UIN_FAILED|VERIFY_LOGIN_FAILED|VERIFY_USER_FAILED|NOT_LOGIN|LOGIN_EXPIRED|UNAUTHORIZED/i

/**
 * 「票据无效/过期」类终局码只在**非限流**上下文里算鉴权失败。
 * 429 信封里的 invalid/expired 说的是 rate-limit ticket / 上游网关窗口，
 * 把它标成 sign_in_expired 会让宿主把还能用的账号踢下线。
 * 判据集中在 isAuthFailure 一处，loader / HTTP200 envelope 共用，避免口径漂移。
 */

/** 登录失效的专用 code（部分接口用它，不带特征串）。 */
const AUTH_CODE = 10050000

/**
 * 终局认证码：真凭据过期后 OAuthRefreshToken / OAuthIssueAccessToken 的稳定返回。
 * 只在**非限流**上下文里算鉴权失败：429 信封里的 invalid/expired 说的是 rate-limit ticket /
 * 网关窗口，把还能用的账号标成 sign_in_expired 会把账号踢下线。
 * 用精确 token 边界（前后非字母数字下划线），避免把 429 / rate limit 误标成 expired。
 */
const TERMINAL_AUTH_CODES = new Set([
  "SESSION_EXPIRED",
  "INVALID_REFRESH_TOKEN",
  "OAUTH_SESSION_REQUIRED",
  "TOKEN_EXPIRED",
])
const TERMINAL_AUTH_RE = /(?:^|[^A-Za-z0-9_])(SESSION_EXPIRED|INVALID_REFRESH_TOKEN|OAUTH_SESSION_REQUIRED|TOKEN_EXPIRED)(?=$|[^A-Za-z0-9_])/gi

/**
 * 终局认证码判定（大小写不敏感，认 code / message / URL / JSON 文本里的码）。
 * 导出给 loader / HTTP200 envelope 共用，杜绝三处各写正则造成口径漂移（AC4/AN1）。
 */
export function isAuthCode(payload) {
  const f = normalize(payload)
  if (Number(f.httpStatus) === 429 || Number(f.code) === 429) return false
  // 显式鉴权**码**优先于额度/限流**文案**：`{"error":{"code":"UNAUTHORIZED","message":"额度不足"}}`
  // 是掉登录，不是限流。旧版先看 RATE_TOKENS 就 return false，结果账号永远不会被标
  // sign_in_expired，只会被反复罚车道（红队 rt-stream D5）。
  const codeText = String(f.codeText ?? "")
  if (Number(f.code) === AUTH_CODE) return true
  if (codeText && AUTH_TOKENS.test(codeText)) return true
  TERMINAL_AUTH_RE.lastIndex = 0
  let mc
  while (codeText && (mc = TERMINAL_AUTH_RE.exec(codeText))) {
    if (TERMINAL_AUTH_CODES.has(mc[1].toUpperCase())) return true
  }
  // 只有「文案」层面的鉴权字样才让限流文案否决（429 票据里的 invalid/expired 不是掉登录）
  if (RATE_TOKENS.test(f.combined)) return false
  if (AUTH_TOKENS.test(f.combined)) return true
  TERMINAL_AUTH_RE.lastIndex = 0
  let m
  while ((m = TERMINAL_AUTH_RE.exec(f.combined))) {
    if (TERMINAL_AUTH_CODES.has(m[1].toUpperCase())) return true
  }
  return false
}

/**
 * 真正的「分钟级限流」特征串。
 *
 * ⚠ 这里**不能**放裸 `quota|额度|insufficient|allowance`：
 *   · 本月额度用完不是「换个 agent 车道就能恢复」，轮换只会白打 4 次；
 *   · `insufficient permission` 是鉴权/权限问题，不是限流。
 * 额度耗尽由 isQuotaExhausted() 单独识别，走终局 429（不轮换、不罚车道）。
 */
const RATE_TOKENS =
  /rate.?limit|too.?many|throttl|频繁|限流|quota (?:exceeded|exhausted)|额度已用完|次数已用完|本月额度已/i

/**
 * 账号级额度/余额耗尽（月度池、余额不足）。
 *
 * 与分钟限流的区别：恢复时间是「下个月/充值后」，轮换 agent 没有任何意义。
 * 只认明确短语，不用裸 `insufficient`（避免把 `insufficient permission` 当额度）。
 */
const QUOTA_EXHAUSTED_TOKENS =
  /(?:本月|当月|月度|monthly|month)[^。；;\n]{0,24}(?:额度|quota)[^。；;\n]{0,16}(?:用完|耗尽|不足|超出|exceed|reached|limit)|(?:额度|quota|次数|余额)[^。；;\n]{0,12}(?:已用完|已耗尽|用完|耗尽|余额不足|不足|exceeded|exhausted)|insufficient (?:quota|balance|credit)/i

/** 账号额度/余额是否已经耗尽（终局；不换道）。 */
export function isQuotaExhausted(payload) {
  const f = normalize(payload)
  return QUOTA_EXHAUSTED_TOKENS.test(f.combined)
}

/**
 * 把 URL 的查询串抹掉（SPEC 铁律 6）。
 *
 * 上游的错误信息里会带完整 URL，而 TokenHub 上游（OrcaTerm 产品线）的 `csrfCode` 是
 * skey 的 djb2 派生值 —— 一条被贴进日志/界面的错误信息就等于泄漏了派生凭据。
 */
export function redactUrl(text) {
  return String(text ?? "").replace(/https?:\/\/[^\s"'）)】]+/g, (m) => {
    const q = m.indexOf("?")
    return q < 0 ? m : `${m.slice(0, q)}?…`
  })
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== "") return v
  }
  return undefined
}

function decodeBytes(view) {
  try {
    if (view instanceof Uint8Array) return new TextDecoder().decode(view)
    if (view instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(view))
    if (ArrayBuffer.isView(view)) {
      return new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    }
  } catch {
    /* 解不出来就当没有 */
  }
  return ""
}

function safeJson(value) {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

/**
 * 各种 payload → {code, message, text, httpStatus, looksHtml}。
 *
 * 认的形状：JSON 串、纯文本、HTML、`{code, message}`、`{error: {...}}`、
 * 腾讯云信封 `{Response: {Error: {Code, Message}}}`、Uint8Array、Error 对象。
 */
function normalize(payload) {
  let obj = null
  let text = ""
  let httpStatus = 0

  if (payload == null) {
    // 空 payload：上游什么都没给
  } else if (typeof payload === "string") {
    text = payload
  } else if (ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer) {
    text = decodeBytes(payload)
  } else if (payload instanceof Error) {
    obj = {
      code: payload.code,
      message: payload.message,
      status: payload.statusCode ?? payload.status,
    }
  } else if (typeof payload === "object") {
    obj = payload
  } else {
    text = String(payload)
  }

  let code
  let message

  if (obj) {
    const isErrObject = typeof obj.error === "object" && obj.error ? obj.error : null
    const respErr = obj.Response?.Error ?? obj.data?.Response?.Error ?? null
    httpStatus = Number(firstDefined(obj.statusCode, obj.httpStatus, obj.status, 0)) || 0
    code = firstDefined(obj.code, obj.Code, isErrObject?.code, respErr?.Code)
    message = firstDefined(
      obj.message,
      obj.msg,
      obj.Message,
      obj.detail,
      isErrObject?.message,
      typeof obj.error === "string" ? obj.error : undefined,
      respErr?.Message,
      respErr?.Code,
    )
    // 原始 JSON 也留一份：有些错误把关键信息埋在嵌套字段里，正则兜底要能扫到
    text = text || safeJson(obj)
  }

  const codeText = code === undefined || code === null ? "" : String(code)
  const messageText = message === undefined || message === null ? "" : String(message)
  const combined = `${codeText} ${messageText} ${text}`

  return {
    code,
    codeText,
    messageText,
    text,
    combined,
    httpStatus,
    looksHtml: /<(?:!doctype|html|head|body|div|p|title|form|script)\b/i.test(text),
  }
}

/** 归一后的错误文本：去标签、压空白、抹查询串、截断。 */
function cleanMessage(raw) {
  let s = String(raw ?? "")
  if (/<\/?[a-z!]/i.test(s)) {
    s = s
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]*>/g, " ")
  }
  s = s.replace(/\s+/g, " ").trim()
  return redactUrl(s).slice(0, 300)
}

/**
 * HTTP 200 + body `code: 429` —— 这就是「打满 10 次/分钟」的唯一信号。
 * 也认状态行上的 429（少数网关会正常用状态码）与额度类文案。
 */
export function isRateLimit(payload) {
  const f = normalize(payload)
  if (Number(f.code) === 429) return true
  if (Number(f.httpStatus) === 429) return true
  return RATE_TOKENS.test(f.combined)
}

/** 登录态失效：旧特征串 / code 10050000 / 四个终局认证码（统一走 isAuthCode）。 */
export function isAuthFailure(payload) {
  // 优先级全部收在 isAuthCode 里：显式鉴权**码**（UNAUTHORIZED / SESSION_EXPIRED /
  // 10050000）压过额度文案；只有「文案层面」的鉴权字样才会被限流文案否决。
  // 旧实现这里先 `if (isRateLimit(payload)) return false`，于是
  // `{"code":"UNAUTHORIZED","message":"额度不足"}` 被归成 429，账号永远标不上
  // sign_in_expired（红队 rt-stream D5）。
  return isAuthCode(payload)
}

/**
 * HTML 登录页：cookie 链路的 skey 失效时，上游常常回 200 + 腾讯云登录页，
 * 而不是 JSON 错误。必须识别成 401 + sign_in_expired，否则用户只看到「非 SSE」。
 *
 * 只认明确的登录页特征（表单/passport/登录标题），不把普通网关 HTML 当登录页。
 */
export function isLoginPage(payload) {
  const f = normalize(payload)
  if (!f.looksHtml) return false
  return /<(?:form|input)[^>]*(?:passwd|password|login|account)|passport\.|cloud\.tencent\.com\/login|登录腾讯云|账号登录|微信扫码登录|请(?:先)?登录|登录[^<]{0,8}控制台/i.test(
    f.text,
  )
}

/**
 * 上游 JSON / 纯文本 / 429 信封 / HTML 登录页 → 归一错误。
 *
 * 判定顺序有讲究：先看登录（`NEED_UIN_AND_SKEY` 里也含 "SKEY"，但绝不可能是限流），
 * 再看限流，最后落到 502 —— 502 让 magpie 换号重试而不是把这个号标成「要重登」。
 */
export function classifyUpstream(payload) {
  const f = normalize(payload)
  const cleaned = cleanMessage(f.messageText || f.text)
  const lookedHtml = f.looksHtml
  const fallback = lookedHtml
    ? "上游返回了非 SSE 响应（疑似网关或登录页拦截；上游正常时应为 text/event-stream）"
    : f.httpStatus
      ? `上游返回了无法识别的错误（HTTP ${f.httpStatus}）`
      : "上游返回了空响应"
  // 归一后的 message 必须能被运维读懂：说清「上游原话」+「它给的 code」。
  // code 单独存在的错误（比如只有 `{"code":500}`）如果只留原话，界面上就只有 "internal"。
  const withCode = (text) => {
    const code = String(f.codeText ?? "").trim()
    if (!code || !text) return text
    return text.includes(code) ? text : `${text}（上游 code ${code}）`
  }
  const message = cleaned ? withCode(cleaned) : fallback

  if (isAuthFailure(payload)) {
    return { status: 401, type: "authentication_error", message, signIn: "expired" }
  }
  if (isQuotaExhausted(payload)) {
    return { status: 429, type: "quota_exhausted", code: "quota_exhausted", message }
  }
  if (isRateLimit(payload)) {
    return { status: 429, type: "rate_limit_error", message }
  }
  if (lookedHtml) {
    // HTML 时必须带上「这是非 SSE」这句：否则界面上只剩登录页里的一句话，
    // 没人能看出问题出在拦截而不是模型
    return { status: 502, type: "upstream_error", message: `${fallback}：${cleaned || "（无可读文本）"}` }
  }
  return { status: 502, type: "upstream_error", message }
}

const TYPE_BY_STATUS = (status) => {
  if (status === 401 || status === 403) return "authentication_error"
  if (status === 429) return "rate_limit_error"
  if (status >= 400 && status < 500) return "invalid_request_error"
  return "upstream_error"
}

/**
 * 归一错误（或任何 Error）→ OpenAI 的 `{error: {message, type, code}}`。
 *
 * `signIn` 不放进 body：magpie 读的是 `x-magpie-sign-in` 响应头（loader 负责设置），
 * 塞进 body 反而会让客户端把「重新登录」当成普通错误文本展示。
 */
export function toOpenAiError(err) {
  const status = Number(firstDefined(err?.statusCode, err?.status, 502)) || 502
  const type = String(firstDefined(err?.type, TYPE_BY_STATUS(status)))
  const raw = err instanceof Error ? err.message : firstDefined(err?.message, err)
  let message = redactUrl(String(raw ?? "").trim())
  if (!message) message = "上游返回了未知错误"
  if (!/^tokenhub\b/i.test(message)) message = `TokenHub: ${message}`
  // code 优先用上游自己的 code（429 / VERIFY_SKEY_UIN_FAILED / …），没有才用我们的状态码
  const code = firstDefined(err?.code, status)
  return { error: { message, type, code } }
}
