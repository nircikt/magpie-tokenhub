// src/wire.mjs —— 上游 SSE → OpenAI chat.completion(.chunk)
//
// 上游的流比标准 SSE 脏得多，这个文件就是那层「脏活」：
//   · 三套正文来源：`content`（增量）/ `reasoningContent`（思考增量）/ `fullContent`（累计全文）
//     —— `fullContent` 必须换算成增量，否则整段正文会重复发一遍
//   · 行尾三种：`\n`、`\r\n`、只有 `\r`
//   · 一个 SSE 帧会被拆到多个 chunk 里；多字节汉字会被切在字符中间（TextDecoder 的 stream 模式）
//   · 上游常常**不发 `[DONE]` 就直接关流** → 自己补 finish_reason，否则客户端一直等
//   · 上游可能根本不发 SSE（HTTP 200 + HTML 登录页 / JSON 错误信封）→ 必须抛显式错误，
//     否则解析器静默吞掉，客户端收到一个空的 200 回答（SPEC 铁律 4）
//   · `stream_options.include_usage` → 末尾补一个 `choices: []` 的 usage 帧
//
// 另外透出上游的意图头 `X-OrcaTerm-Action`（ask / review / done）：上游经常先反问
// 「是否按这个思路开始执行？」，那是**正常 200 + finish_reason stop**，意图只在头里；
// 不透出的话客户端会把反问当成最终答案。

import { randomUUID } from "node:crypto"

import { DEFAULT_MODEL } from "./context.mjs"
import { estimateTokens } from "./body.mjs"
import { classifyUpstream, isAuthCode, isRateLimit, toOpenAiError } from "./errors.mjs"

const errorSignals = { isAuthCode, isRateLimit }

/** 只在开头读这么多字符用于判断「这是不是 SSE」。够看出 HTML/JSON，又不会拖慢首字节。 */
const HEAD_SNIFF_LIMIT = 4096

/** 收尾标记：OpenAI 客户端认它，缺了它有的 SDK 会一直等。 */
const DONE_FRAME = "data: [DONE]\n\n"

/**
 * `[DONE]` 只认整行 data 字段，容忍行尾空格与 `\r`。
 * `data: [DONE] extra` / `x-data: [DONE]` 不算结束（整行锚定）。
 */
function isDoneLine(line) {
  return /^\s*data\s*:\s*\[DONE\]\s*$/i.test(String(line ?? ""))
}

/** 应用级空闲看门狗：只有真实 `data:` 正文续期；注释/keepalive 不算。 */
function createIdleWatchdog(timeoutMs, onTimeout) {
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) return { arm() {}, cancel() {} }
  let timer = null
  let active = false
  let last = 0
  const schedule = (ms) => {
    timer = setTimeout(() => {
      timer = null
      const left = timeoutMs - (Date.now() - last)
      if (left > 0) return schedule(left)
      active = false
      onTimeout()
    }, Math.max(1, ms))
    // Node 22 的 unref 让看门狗不阻止进程退出（node24 也兼容）。
    if (typeof timer?.unref === "function") timer.unref()
  }
  const arm = () => {
    // 只更新时间戳，不为每一帧 clearTimeout+setTimeout（逐 token 流会制造上千个定时器）。
    last = Date.now()
    if (active) return
    active = true
    schedule(timeoutMs)
  }
  return {
    arm,
    cancel() {
      active = false
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}

// ---- 错误 -------------------------------------------------------------------

/** classifyUpstream() 的结果 → 带 status/type/signIn 的 Error（loader 直接读这些字段）。 */
function upstreamFailure(info) {
  const err = new Error(String(info?.message ?? "上游返回了未知错误"))
  err.statusCode = Number(info?.status) || 502
  err.type = String(info?.type ?? "upstream_error")
  if (info?.signIn) err.signIn = info.signIn
  if (info?.code !== undefined) err.code = info.code
  return err
}

/** 任何上游 payload（JSON / 文本 / HTML / [ERROR] 文本）→ 归一错误。 */
function failureFrom(payload) {
  return upstreamFailure(classifyUpstream(payload))
}

function emptyFailure(message) {
  return upstreamFailure({ status: 502, type: "upstream_error", message })
}

// ---- 小工具 -----------------------------------------------------------------

/**
 * 从「上游响应」上读一个头。
 * 兼容三种来源：`Response`（有 headers + body）、`{ body, headers }`、以及挂在流对象上的
 * `headers`。头值大小写不敏感。
 */
function headerValue(source, name) {
  const headers = source?.headers
  if (!headers) return ""
  const lower = String(name).toLowerCase()
  if (typeof headers.get === "function") {
    const v = headers.get(name)
    return v == null ? "" : String(v)
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key]
      return v == null ? "" : String(v)
    }
  }
  return ""
}

/** 把意图头交给调用方；回调自己炸了不该拖垮流。 */
function notifyAction(source, onAction) {
  if (typeof onAction !== "function") return
  const value = String(headerValue(source, "x-orcaterm-action") ?? "")
    .trim()
    .toLowerCase()
  if (!value) return
  try {
    onAction(value)
  } catch {
    /* 忽略：诊断回调的问题不是协议问题 */
  }
}

/**
 * 切出完整行。三种行尾（`\n` / `\r\n` / `\r`）都认，剩下的尾巴原样返回。
 *
 * ⚠ 只看到一个 `\r` 就当行尾：`\r\n` 被拆到两个 chunk 时，下一个 chunk 开头的 `\n`
 * 只会多产生一条空行（空行本来就跳过），不会把下一帧的正文粘坏。
 */
function takeLines(buf) {
  const lines = []
  let start = 0
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i]
    if (ch === "\n") {
      lines.push(buf.slice(start, i))
      start = i + 1
    } else if (ch === "\r") {
      lines.push(buf.slice(start, i))
      if (buf[i + 1] === "\n") i += 1
      start = i + 1
    }
  }
  return { lines, rest: buf.slice(start) }
}

const SSE_FIELDS = ["data", "event", "id", "retry"]

/**
 * 头部嗅探：`html` / `json` / `other`（纯文本）说明上游没发 SSE；
 * `sse` 说明认出了 SSE 字段名；`unknown` 说明还不够判断（字段名可能还没写完）。
 *
 * 为什么必须在这里判：上游 200 + HTML 登录页时，SSE 解析器会一行都认不出来、
 * 静默返回空回答 —— 客户端看到的是「模型不说话」，实际是登录过期了。
 */
function sniffHead(text) {
  const t = String(text ?? "").replace(/^\uFEFF/, "").replace(/^[\s]+/, "")
  if (!t) return "unknown"
  const first = t[0]
  if (first === "<") return "html"
  if (first === "{" || first === "[") return "json"
  const lower = t.toLowerCase()
  if (lower.startsWith(":")) return "sse" // SSE 注释/心跳行
  for (const field of SSE_FIELDS) {
    if (field.startsWith(lower)) return "unknown" // "da" 这种还没写完
    if (lower.startsWith(field)) {
      const rest = lower.slice(field.length).replace(/^\s+/, "")
      if (rest.startsWith(":")) return "sse"
      return rest ? "other" : "unknown"
    }
  }
  return "other"
}

function tryJson(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}

/**
 * 判断一个 SSE JSON 帧是不是上游错误信封，返回交给 classifyUpstream 的 payload。
 *
 * 覆盖三种实测形态：
 *   · `{"code":10050000,"message":"SESSION_EXPIRED"}` → 401 + signIn=expired
 *   · `{"code":429,"message":"busy"}`                 → 429（触发换道）
 *   · `{"error":{"code":...,"message":...}}`          → 统一由 classifyUpstream 归一
 * 正文帧（content / fullContent / reasoningContent / choices / action …）绝不误判。
 * 成功/心跳帧（`code:0`、`code:200`、空 message —— 本仓库 CGI 接口就用 `code:0` 表成功）
 * 也绝不误判：把它们当错误会把正常回答中途砍成 502（review-fixes P1-2 实测）。
 */
function classifySseError(obj) {
  if (!obj || typeof obj !== "object") return null
  const d = unwrapFrame(obj)
  const hasBody = [
    "content",
    "fullContent",
    "reasoningContent",
    "reasoning",
    "choices",
    "action",
    "Action",
    "question",
    "taskCompletion",
    "TaskCompletion",
    "thinking",
    "Thinking",
  ].some((key) => key in d)
  if (hasBody) return null
  const { isAuthCode, isRateLimit } = errorSignals
  const code = d.code ?? d.Code ?? d.error?.code
  const message = d.message ?? d.Message ?? d.error?.message
  if (isAuthCode(d) || isRateLimit(d) || Number(code) === 10050000 || Number(code) === 429) {
    return { ...d, code, message }
  }
  // 明确的成功码不是错误：code 0 / 200 / 2xx（本仓库 CGI、`tests/methods.test.mjs` 实证）
  const codeNum = Number(code)
  if (code !== undefined && Number.isFinite(codeNum) && codeNum >= 0 && codeNum !== 429 && codeNum < 400) {
    return null
  }
  // 只有非空 message、且没有任何 error/code 字段的裸帧也不算错误（如提示性文本帧）
  if (d.error && (d.error.code !== undefined || d.error.message !== undefined)) return d
  if ((code !== undefined && code !== "") || (message !== undefined && String(message) !== "")) {
    // 带 code（哪怕是字符串形态）或非空 message 的无正文帧：交给 classifyUpstream 终判，
    // 它认不出的 code 会归成 502 —— 但 SSE 里这是唯一能拿到显式错误的途径，宁可报错不静默。
    return { ...d, code, message }
  }
  return null
}

// ---- 读取上游 ---------------------------------------------------------------

/**
 * 把各种「响应体」摊成字符串块流：string / bytes / ReadableStream / Response / 迭代器。
 *
 * @param {any} source 响应体
 * @param {{ cancelled?: boolean, cancelUpstream?: () => void }} [control]
 *   客户端取消控制块，显式传入（不再用函数对象上的全局属性 —— 并发请求会互相覆盖，
 *   见 review P2-7）。chunksOf 拿到 reader 时把 `cancelUpstream` 挂到这个块上。
 */
async function* chunksOf(source, control) {
  if (source == null) return
  if (typeof source === "string") {
    yield source
    return
  }
  if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer) {
    yield source
    return
  }
  // Response 或 { body, headers }：真正的流在 .body 上（头已经被 notifyAction 读过了）
  if (typeof source.getReader !== "function" && "body" in Object(source)) {
    if (!source.body) throw emptyFailure("上游响应没有 body（空响应）")
    yield* chunksOf(source.body, control)
    return
  }
  if (typeof source.getReader === "function") {
    const reader = source.getReader()
    // 下游 cancel 时要立刻打断悬挂的 reader.read()（red-protocol P2）：
    // 只置 control.cancelled 时，上游若不发下一块，read() 永远不返回，
    // finally 根本执行不到 —— 连接一直挂着。control 由 readUpstream 显式传入。
    if (control) {
      control.cancelUpstream = () => {
        try {
          void reader.cancel().catch(() => {})
        } catch {
          /* 已释放 */
        }
      }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (control?.cancelled) break
        if (value !== undefined && value !== null) yield value
      }
    } finally {
      // 客户端断开 / 提前收尾时把上游一起关掉，否则连接泄漏
      try {
        void reader.cancel().catch(() => {})
      } catch {
        /* 已经释放 */
      }
      try {
        reader.releaseLock()
      } catch {
        /* 还有未完成的 read 持有锁，取消完成后自然释放 */
      }
    }
    return
  }
  if (typeof source[Symbol.asyncIterator] === "function") {
    for await (const value of source) yield value
    return
  }
  if (typeof source[Symbol.iterator] === "function") {
    for (const value of source) yield value
    return
  }
  throw emptyFailure("无法读取上游响应体（既不是流也不是文本）")
}

/**
 * 读完整个上游流，逐帧回调；顺手把「这不是 SSE」「这是错误」「这是空流」判掉。
 *
 * @param {any} upstreamBody 上游响应体
 * @param {(frame: object) => void} onFrame 收到一个 `data:` JSON 对象
 * @param {{ cancelled?: boolean }} [control] 客户端取消时会被置位，读到下一块就收手
 * @returns {Promise<{frames: number, cancelled: boolean}>}
 */
async function readUpstream(upstreamBody, onFrame, control) {
  const decoder = new TextDecoder()
  let buf = ""
  let head = ""
  /** 错误分类用的大上限文本（head 只留 4KB，JSON 错误体可能更长） */
  let errText = ""
  let sawData = false
  let frames = 0
  const ERR_TEXT_LIMIT = 64 * 1024

  /**
   * SSE 是**事件**协议：一个事件的 `data:` 可以有多行，空行才表示事件结束。
   * 旧版按单行直接 JSON.parse，上游把长 JSON 折行时每一行都解析失败并被静默丢弃，
   * 最后变成「有数据帧但没有正文」的空回复。这里按事件聚合后再解析。
   */
  let eventName = ""
  let dataLines = []

  const dispatch = () => {
    if (!dataLines.length) {
      eventName = ""
      return
    }
    const payload = dataLines.join("\n").trim()
    const name = eventName.trim().toLowerCase()
    eventName = ""
    dataLines = []
    if (!payload) return
    sawData = true
    if (name === "error") {
      throw failureFrom(payload || "上游在流里返回了错误")
    }
    if (isDoneLine(`data: ${payload}`)) return
    // 上游用这两个标记表达「流结束了」，`[ERROR]` 后面跟的是人话
    if (payload.startsWith("[ABORTED]")) return
    if (payload.startsWith("[ERROR]")) {
      throw failureFrom(payload.replace(/^\[ERROR\]:?\s*/, "") || "上游在流里返回了错误")
    }
    const obj = tryJson(payload)
    if (!obj) return // 脏帧：丢掉，别让它把整条流打断
    // JSON 错误帧必须先分类再交给正文解析器（red-protocol P1）：
    // `50000,"message":"SESSION_EXPIRED"}` 曾被当成正文帧吞掉，
    // 最后变成「有数据帧但没有正文」的 502，signIn=undefined —— 登录失效信号全丢。
    const verdict = classifySseError(obj)
    if (verdict) throw failureFrom(verdict)
    frames += 1
    onFrame(obj)
  }

  const absorbLine = (line) => {
    if (line === "") {
      dispatch()
      return
    }
    if (line.startsWith(":")) return // 注释 / 心跳
    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "data") dataLines.push(value)
    else if (field === "event") eventName = value
    // id / retry 与正文无关：忽略
  }

  try {
    for await (const value of chunksOf(upstreamBody, control)) {
      // 客户端已经断开：立刻收手（chunksOf 的 finally 会把上游 reader 一起取消，
      // 否则调用方放弃之后连接还会一直挂着读下去）
      if (control?.cancelled) return { frames, cancelled: true }
      const text = typeof value === "string" ? value : decoder.decode(value, { stream: true })
      if (!text) continue
      buf += text
      if (errText.length < ERR_TEXT_LIMIT) errText += text.slice(0, ERR_TEXT_LIMIT - errText.length)

      if (head.length < HEAD_SNIFF_LIMIT) {
        head = (head + text).slice(0, HEAD_SNIFF_LIMIT)
        const verdict = sniffHead(head)
        // html / 纯文本立刻判死：早报错能省掉整条流的等待
        if (verdict === "html" || verdict === "other") throw failureFrom(errText || head)
        if (verdict === "json") {
          // JSON 错误信封（含 `{"code":429}`）可能还没收全，收全了再归一
          const obj = tryJson(errText.replace(/^[\s\uFEFF]+/, ""))
          if (obj) throw failureFrom(obj)
        }
      }

      const { lines, rest } = takeLines(buf)
      buf = rest
      for (const line of lines) absorbLine(line)
    }
    // 冲掉 TextDecoder 里剩余的多字节尾巴
    buf += decoder.decode()
  } finally {
    /* chunksOf 自己负责释放 reader；control 是显式参数，不再有模块级状态要清 */
  }

  if (buf.trim()) absorbLine(buf.trim())
  // 流结束但最后一个事件没有空行收尾：照样派发
  dispatch()

  if (!sawData) {
    const text = (errText || head).trim()
    if (!text) throw emptyFailure("上游返回了空响应（HTTP 200，没有任何内容）")
    // 流结束时才收全的 JSON / HTML / 纯文本：走同一条归一
    throw failureFrom(text)
  }
  if (frames === 0) throw emptyFailure("上游只发了结束标记，没有正文帧（空回复）")
  return { frames, cancelled: false }
}

// ---- 单帧语义 ---------------------------------------------------------------

/** 帧可能裸着，也可能包一层 `{data: {...}}`（两种都见过）。 */
function unwrapFrame(obj) {
  if (!obj || typeof obj !== "object") return null
  const inner = obj.data
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner
  return obj
}

/**
 * `fullContent` 是「到目前完整的全文」，换算成这一帧该发出去的增量。
 *
 * 两种情况：
 *   · 接着上一帧往上写（前缀一致）→ 差值就是增量
 *   · 改写了前面的内容（前缀不一致）→ 差值没有意义，整段重发，让客户端看到完整的新文本。
 *     只取 slice(sent.length) 会把 "abc" 之后的 "xyzw" 发成 "w"，两半拼成乱码。
 */
function fullToDelta(full, sent) {
  if (full === sent) return ""
  if (full.startsWith(sent)) return full.slice(sent.length)
  return full
}

/**
 * 单帧解析：区分正文 / 思考 / 累计全文。
 *
 * `state` 记录已经发出去的内容（`sentContent` / `sentReasoning`），`fullContent` 的换算
 * 全靠它 —— 同一个 state 必须贯穿整条流，否则重复输出。
 *
 * @param {object} obj 上游帧
 * @param {{ sentContent?: string, sentReasoning?: string }} [state]
 * @returns {{ content?: string, reasoning?: string }}
 */
export function parseDelta(obj, state = {}) {
  let d = unwrapFrame(obj)
  const out = {}
  if (!d) return out

  const sentContent = typeof state.sentContent === "string" ? state.sentContent : ""
  const sentReasoning = typeof state.sentReasoning === "string" ? state.sentReasoning : ""

  // ⚠ 空串不是「最新全文」：上游的收尾/心跳帧会带 `"fullContent":""`（`reasoningContent`
  //   恒为 ""，说明这套结构体不做 omitempty）。把它当权威全文会把累积器清空 ——
  //   非流式静默只剩最后一帧、流式在已发正文后断流报「空回复」（红队 rt-stream D1）。
  const full = typeof d.fullContent === "string" && d.fullContent !== "" ? d.fullContent : undefined
  const piece = typeof d.content === "string" ? d.content : undefined

  let content = ""
  if (full !== undefined) {
    const candidate = pickFuller(full, piece, sentContent)
    content = fullToDelta(candidate, sentContent)
    // 累计全文的基准永远等于**这一帧选定的全文**（red-protocol P2）：改写后仍追加旧 sent
    // 会让状态变成 "abcxyzwxyzw!"，上游最终全文却是 "xyzw!"。
    state.sentContent = candidate
  } else if (piece !== undefined) {
    content = piece
  }

  // 结构化信封帧（review-fixes P2-8）：整帧就是一个 action 信封对象（不是信封文本
  // 混在 content 里）。不抽出来就是「有数据帧但没有正文」→ 收尾 502。与收尾的
  // parseAnswerEnvelope 用同一套拼装（taskCompletion / askText / reviewText）。
  if (!content && isActionEnvelope(d)) {
    const body = envelopeBody(d)
    if (body) {
      // 同一个信封可能被上游重复推送（收尾帧复读 / 进度快照）：按快照幂等，
      // 不能每次都 append，否则正文会变成 AnswerAnswer。
      const lastBody = typeof state.lastEnvelopeBody === "string" ? state.lastEnvelopeBody : ""
      if (body !== lastBody) {
        const current = typeof state.sentContent === "string" ? state.sentContent : ""
        content = body
        state.sentContent = current.endsWith(body) ? current : current + body
      }
      state.lastEnvelopeBody = body
    }
    const think = typeof d.thinking === "string" ? d.thinking : typeof d.Thinking === "string" ? d.Thinking : ""
    if (think && !out.reasoning) {
      out.reasoning = think
      // 追加到**当前** state（不是进入函数时捕获的快照）：同帧另有 reasoningContent 时
      // 两段思考都要留下，否则 thinking 被后面的覆盖写吞掉（红队 rt-stream D11）。
      state.sentReasoning = (typeof state.sentReasoning === "string" ? state.sentReasoning : "") + think
    }
  }

  if (content) {
    out.content = content
    if (full === undefined) state.sentContent = sentContent + content
  }

  // `reasoningContent` 是思考增量；少数实现叫 `reasoning`（字符串）。
  // `reasoning: true` 只是「这一帧是思考」的布尔标记，没有正文，别当文本发出去。
  let reasoning = ""
  if (typeof d.reasoningContent === "string") reasoning = d.reasoningContent
  else if (typeof d.reasoning === "string") reasoning = d.reasoning
  if (reasoning) {
    out.reasoning = reasoning
    state.sentReasoning = (typeof state.sentReasoning === "string" ? state.sentReasoning : "") + reasoning
  }

  return out
}

/**
 * 同帧既有 `fullContent`（累计全文）又有 `content` 时，挑出「更全的那一份」。
 *
 * 上游三种形态都真实存在（红队 rt-stream D6 实测）：
 *   · `fullContent` 是累计、`content` 是增量（最常见）；
 *   · `content` 比 `fullContent` 新（fullContent 滞后一帧）；
 *   · 两者都是累计但长度不同。
 * 判据：能接在 `sent` 后面的才算「累计形态」，否则当增量拼接；都是累计时取更长的。
 */
function pickFuller(full, piece, sent) {
  const isCumulative = (t) => typeof t === "string" && t !== "" && t.startsWith(sent)
  if (!piece) return full
  const pieceCum = isCumulative(piece)
  const fullCum = isCumulative(full)
  if (pieceCum && fullCum) {
    // 都是累计：谁包含谁取谁；互不包含（改写）时取更长的，别把尾巴切掉。
    if (piece.startsWith(full)) return piece
    if (full.startsWith(piece)) return full
    return piece.length > full.length ? piece : full
  }
  if (pieceCum) return piece
  // piece 不是累计（是增量）：full 若带来新内容就用 full，否则把增量接上去
  if (fullCum) return full.length > sent.length ? full : sent + piece
  return sent + piece
}

// ---- OpenAI 形状 -------------------------------------------------------------

/**
 * 把上游 SSE 翻译成 OpenAI `chat.completion.chunk` 的**文本流**（ReadableStream<string>）。
 *
 * 为什么是字符串而不是字节：调用方拿到就能直接塞进 `Response`/SSE 写回，不需要再编码一次；
 * 解码的责任在这个文件里（多字节汉字切在字符中间只有这里看得见）。
 *
 * @param {any} upstreamBody 上游响应（`Response` / `ReadableStream` / 字符串都收）
 * @param {{ model?: string, includeUsage?: boolean, onAction?: (name: string) => void }} options
 */
export function translateSse(
  upstreamBody,
  { model, includeUsage = false, onAction, idleMs = 0, promptTokens = 0, emitReasoning = true } = {},
) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const state = { sentContent: "", sentReasoning: "" }
  /** 客户端断开时置位：让读循环在下一块就收手 */
  const control = { cancelled: false }

  const frame = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    })}\n\n`

  // usage 帧的形状是固定的 `choices: []`：OpenAI 的客户端只在空 choices 的帧里读 usage
  const usageFrame = (usage) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [],
      usage,
    })}\n\n`

  return new ReadableStream({
    async start(controller) {
      let closed = false
      /** 是否已经发过正文/思考：决定错误用「断流」还是「SSE error 帧」收尾。 */
      let emittedVisible = false
      const push = (text) => {
        if (closed) return
        try {
          controller.enqueue(text)
        } catch {
          closed = true // 客户端已经走了
        }
      }
      // 应用级空闲看门狗：上游发过一帧就断气时，客户端不该无限等（红队 rt-stream D8）。
      // 命中时取消上游 reader，让悬挂的 read() 立刻返回，再由下面的收尾逻辑补 finish/[DONE]。
      const watchdog = createIdleWatchdog(idleMs, () => {
        control.timedOut = true
        try {
          control.cancelUpstream?.()
        } catch {
          /* 已释放 */
        }
      })

      try {
        // 意图头先透出：反问（ask/review）在正文开始前就该让调用方知道
        notifyAction(upstreamBody, onAction)

        // 第一帧带 role，客户端靠它初始化 message
        push(frame({ role: "assistant", content: "" }))
        watchdog.arm()

        // 边流边发，但绝不把信封推出去：
        //   ① 出现过 `{"action":` → 从开口起一律不发（收尾统一解包）；
        //   ② 尾部有**未闭合的 JSON 对象**（`{` 后面去空白是引号或还没内容）→ 先按住，
        //      等它闭合再判。
        // 为什么不用「前缀匹配 {"action"」那套：实测 `{\n  "action"` 在中途会落到
        // 「匹配不上、兜底放行」的分支，把信封开头几个字节推给客户端（2026-12-06 实测泄漏）。
        // 按「花括号是否闭合」判断与键名无关，任何 JSON 对象开头都拦得住。
        let emitted = 0
        /**
         * 已经推给客户端的那段正文（emitted 是它在 state.sentContent 里的长度）。
         *
         * 为什么不能只用长度：`fullContent` 改写（非前缀）之后 state.sentContent 换成了
         * 新全文，旧长度仍指向老文本里的一段，acc.slice(emitted) 会切出 "w" 这种乱码
         * （red-protocol P2 实测：abc → xyzw 只发出 "w"）。留着字符串才能判断「已发的
         * 还是不是新全文的前缀」。
         */
        let emittedText = ""
        const MARK = /\{\s*"action"\s*:/i
        /** 信封保持的硬上限：超过这个长度/时长就当作普通正文放行，避免长回答停摆。 */
        const HOLD_MAX_CHARS = 4096
        const HOLD_MAX_MS = 1500
        let holdAt = 0
        // 模型常把信封当代码块写：```json ⏎ {"action":…} ⏎ ```
        // 开头是围栏就整体按住 —— 否则围栏先流出去、收尾再把正文取出来就没处放了（无法回撤）。
        const FENCE_START = /^\s*```/i

        /**
         * 找最后一个「像 JSON 对象开头且尚未闭合」的 `{` 位置；没有返回 -1。
         *
         * 判据：从该 `{` 到结尾的花括号深度仍 > 0，且 `{` 后面去空白是引号或空
         * （= 还在写键名）。这样普通文本里成对的 `{…}`、或 `{见上}` 这种不会误伤。
         */
        const unclosedJsonStart = (acc) => {
          let depth = 0
          let lastOpen = -1
          let inStr = false
          let esc = false
          for (let i = 0; i < acc.length; i++) {
            const ch = acc[i]
            if (inStr) {
              if (esc) esc = false
              else if (ch === "\\") esc = true
              else if (ch === '"') inStr = false
              continue
            }
            if (ch === '"') inStr = true
            else if (ch === "{") {
              depth++
              if (depth === 1) lastOpen = i
            } else if (ch === "}") {
              if (depth > 0) depth--
              if (depth === 0) lastOpen = -1
            }
          }
          if (lastOpen < 0) return -1
          const after = acc.slice(lastOpen + 1).replace(/^\s+/, "")
          return after === "" || after.startsWith('"') ? lastOpen : -1
        }

        const flushPrefix = () => {
          const acc = state.sentContent ?? ""
          // 上游改写了已发内容：协议里没有「撤回」，只能把新全文整段重发一次，
          // 并把基准重置到新全文（否则后续每个增量都切错位置）。
          if (!acc.startsWith(emittedText)) {
            if (acc && acc !== emittedText) {
              push(frame({ content: acc }))
              emittedText = acc
              emitted = acc.length
            }
            return
          }

          // 只扫描「还没发出去」的尾巴：整段 acc 每帧重扫是 O(n²)，长回答会明显吃 CPU。
          const tail = acc.slice(emitted)
          let safeRel = tail.length
          let held = false
          if (emitted === 0 && FENCE_START.test(acc)) {
            // 围栏开头：**只有**「围栏后面马上就是 JSON 对象」才整体按住（那可能是信封）。
            // 普通代码块（```js / ```python …）必须正常流式 —— 旧版一律按住，
            // 长代码答案全程零输出，客户端看起来就是卡死（红队 rt-stream D7）。
            const body = acc.replace(/^\s*```[^\n]*\n?/, "")
            const possibleEnvelope = body === "" || /^\s*\{/.test(body)
            // 兜底：真是「```json {…}」代码块又长到不像信封，就别再压着了
            if (possibleEnvelope && acc.length <= 2000) {
              safeRel = 0
              held = true
            }
          } else {
            const m = MARK.exec(tail)
            const open = unclosedJsonStart(tail)
            const idx = m ? m.index : open
            if (idx >= 0) {
              // 只有「短且还没收尾」的疑似信封才按住；超过 4KB 或 1.5s 就放行。
              const pending = tail.length - idx
              const holding = holdAt > 0 && Date.now() - holdAt < HOLD_MAX_MS
              if (pending <= HOLD_MAX_CHARS && (holdAt === 0 || holding)) {
                safeRel = idx
                held = true
              } else {
                holdAt = 0
              }
            }
          }
          if (held) {
            if (!holdAt) holdAt = Date.now()
          } else {
            holdAt = 0
          }
          const safeLen = emitted + safeRel
          if (safeLen > emitted) {
            push(frame({ content: acc.slice(emitted, safeLen) }))
            emittedVisible = true
            emitted = safeLen
            emittedText = acc.slice(0, safeLen)
          }
        }

        const done = await readUpstream(
          upstreamBody,
          (obj) => {
            const delta = parseDelta(obj, state)
            if (delta.reasoning && emitReasoning) {
              push(frame({ reasoning_content: delta.reasoning }))
              emittedVisible = true
            }
            if (delta.content) flushPrefix()
            if (delta.reasoning || delta.content) watchdog.arm()
          },
          control,
        )
        watchdog.cancel()
        // 空闲超时：上游发过正文后就不吭声了。已发出去的不能撤回，补一个正常收尾，
        // 客户端拿到的是「部分答案 + finish_reason」而不是永久挂起（红队 rt-stream D8）。
        if (control.timedOut) {
          if (!String(state.sentContent ?? "").trim()) {
            throw upstreamFailure({
              status: 504,
              type: "upstream_timeout",
              message: `TokenHub 上游 ${idleMs}ms 没有吐出任何正文帧（空闲超时）。`,
            })
          }
          push(frame({}, "stop"))
          push(DONE_FRAME)
          closed = true
          try {
            controller.close()
          } catch {
            /* 已关闭 */
          }
          return
        }
        // 客户端已经走了：不要再补帧，也别把上游读下去
        if (control.cancelled || done.cancelled) {
          closed = true
          try {
            controller.close()
          } catch {
            /* 已被取消 */
          }
          return
        }

        // 收尾：先解包信封（completion / ask 都要），再把手里保留的那段发出去
        //
        // ⚠ 上游对任务型请求回的是 `action:"ask"` + question/options（无 taskCompletion），
        //   旧版只认 taskCompletion → ask 信封原样当 JSON 吐出去，表现「回一句就结束」。
        const parsed = parseAnswerEnvelope(state.sentContent ?? "")
        let finalText = parsed
          ? parsed.text || state.sentContent
          : stripAnswerEnvelope(state.sentContent ?? "")
        // 信封里的 thinking 当思考补发：上游把思考放在信封字段里，不走 reasoningContent
        if (emitReasoning && parsed?.reasoning && parsed.reasoning !== state.sentReasoning) {
          push(frame({ reasoning_content: parsed.reasoning }))
          state.sentReasoning = parsed.reasoning
        }
        // 只有思考没有正文：把思考当正文补发。否则客户端显示一个空白回答，
        // 而用户看到的「模型没说话」其实只是它想完了没说。
        if (emitReasoning && !finalText.trim() && state.sentReasoning) finalText = state.sentReasoning
        // 收尾同样按「已发文本是否是新正文的前缀」判断，避免改写后用长度切出错位片段
        if (!finalText.startsWith(emittedText)) {
          if (finalText) push(frame({ content: finalText }))
          emittedVisible = true
        } else if (finalText.length > emitted) {
          push(frame({ content: finalText.slice(emitted) }))
          emittedVisible = true
        }
        emitted = finalText.length
        emittedText = finalText
        state.sentContent = finalText

        // 有帧但一个字都没有 → 显式报错，不做静默空回复（SPEC 铁律 4）
        if (!state.sentContent.trim()) {
          throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")
        }

        // 上游不发 [DONE] 就关流是常态：finish_reason 必须由我们补上
        push(frame({}, "stop"))
        if (includeUsage) {
          const completion = estimateTokens(state.sentContent)
          const prompt = Math.max(0, Math.floor(Number(promptTokens) || 0))
          push(
            usageFrame({
              prompt_tokens: prompt,
              completion_tokens: completion,
              total_tokens: prompt + completion,
            }),
          )
        }
        push(DONE_FRAME)
        closed = true
        try {
          controller.close()
        } catch {
          /* 已经关闭 */
        }
      } catch (err) {
        watchdog.cancel()
        if (control.cancelled) {
          closed = true
          try {
            controller.close()
          } catch {
            /* 已取消 */
          }
          return
        }
        // 已经发过正文/思考：HTTP 200 改不了，用 SSE error 帧 + finish_reason:"error"
        // 收尾，别让客户端只看到「半截 200 突然断流」（BA6）。
        // 还没发过正文（只有 role 帧）：保持 reject，非流式聚合/测试能拿到真实错误。
        if (!emittedVisible) {
          try {
            controller.error(err)
          } catch {
            /* 流已被取消 */
          }
          return
        }
        try {
          const payload = toOpenAiError(err)
          push(`data: ${JSON.stringify(payload)}\n\n`)
          push(frame({}, "error"))
          push(DONE_FRAME)
          closed = true
          controller.close()
        } catch {
          try {
            controller.error(err)
          } catch {
            /* 流已被取消 */
          }
        }
      }
    },
    cancel() {
      // 客户端断开：标记 + 立刻取消上游 reader（悬挂的 read() 必须被打断，不能等下一块）
      control.cancelled = true
      try {
        control.cancelUpstream?.()
      } catch {
        /* 已释放 */
      }
    },
  })
}

/** JSON 字符串转义表（读信封里的答案用） */
const JSON_ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }
void JSON_ESCAPES

/**
 * 这个对象是不是上游的「动作信封」：`{action, taskCompletion?}`（键名大小写都认）。
 *
 * 上游把回答包在自己的 ACP 消息里，网页端会 `JSON.parse` 后只显示 `taskCompletion`。
 * 原样透给 OpenAI 客户端，用户看到的就是一坨 JSON。
 */
export function isActionEnvelope(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const action = obj.action ?? obj.Action
  return typeof action === "string" && action.trim() !== ""
}

/** 剥掉可能包着信封的 ```json 围栏。 */
function defenced(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim()
}

/**
 * 把 ask/review 信封的 `question` + `options` 拼成一段可读正文。
 *
 * 为什么要拼：上游对**任务型**请求不直接干，而是先反问 + 给选项（实测 2026-12-06：
 * `{"action":"ask","question":"需要查看哪台服务器？","options":[...]}`，**没有 taskCompletion**）。
 * 旧版只取 `taskCompletion`，ask 信封取不到就把整坨 JSON 原样吐给客户端 ——
 * 表现就是「回一句（JSON 开头）就自动结束」。拼成反问 + 选项，用户才知道要选什么才能继续。
 */
function askText(obj) {
  const question = String(obj.question ?? obj.Question ?? "").trim()
  const options = Array.isArray(obj.options) ? obj.options : Array.isArray(obj.Options) ? obj.Options : []
  const list = options
    .map((o) => String(o ?? "").trim())
    .filter(Boolean)
    .map((o, i) => `${i + 1}. ${o}`)
  if (!question && !list.length) return ""
  const parts = []
  if (question) parts.push(question)
  if (list.length) parts.push(["可选：", ...list].join("\n"))
  return parts.join("\n\n")
}

/**
 * `action:"review"` + `tool`：模型想调用 **OrcaTerm 客户端**的工具（实测 2026-12-06：
 * `{"action":"review","tool":{"type":"mcp","mcpServer":"mcp-server-orcaterm-oauth",
 * "name":"orcaterm_list_connections",…}}`）。
 *
 * 这些工具只存在于 OrcaTerm 官方客户端里，纯 API 反代执行不了。旧版把这坨 JSON 原样
 * 透给客户端 → 用户看到花括号，然后 `finish_reason:stop`，像「回一句就自动结束」。
 * 这里换成一句人话，说明为什么停、以及怎么继续。
 */
function reviewText(obj) {
  const tool = obj && typeof obj.tool === "object" && obj.tool ? obj.tool : null
  if (!tool) return ""
  const name = String(tool.name ?? "").trim()
  const desc = String(tool.description ?? "").trim()
  const server = String(tool.mcpServer ?? "").trim()
  if (!name && !desc) return ""
  const where = server ? `（服务 ${server}）` : ""
  return (
    `〔需要 OrcaTerm 客户端工具${name ? ` ${name}` : ""}${where}` +
    `${desc ? `：${desc}` : ""}〕\n` +
    "这个工具只在 OrcaTerm 官方客户端里可用，纯 API 接入执行不了。" +
    "请直接在消息里说明目标服务器（IP 或名称）和你想要的结果，我用文本方式继续帮你。"
  )
}

/**
 * 解析上游动作信封（完整 JSON 才解析，半包返回 null）。
 *
 * 返回 `{ action, text, reasoning }`：
 *  · action=completion / done → text 取 `taskCompletion`（跨轮的直接答案）
 *  · action=ask                → text 取 `question` + `options`（反问 + 选项）
 *  · action=review            → 有 tool 就说明「要客户端工具、纯 API 跑不了」，
 *                               否则退到 question/options
 *  · 任何 action 的 `thinking` 都归到 reasoning（客户端当思考显示，不混进正文）
 *
 * `extra`（整段不是信封时才有）：正文前面还有正文、信封只是尾部 ——
 * 这种情况由 stripTrailingEnvelope 处理，这里返回 null 让调用方走那条路。
 *
 * @param {unknown} text 累积正文（可能带 ```json 围栏）
 * @returns {{ action: string, text: string, reasoning: string } | null}
 */
/** 信封对象 → 可读正文（parseAnswerEnvelope 与结构化帧共用；大小写都认）。 */
function envelopeBody(obj) {
  const action = String(obj.action ?? obj.Action ?? "").trim().toLowerCase()
  const completion = obj.taskCompletion ?? obj.TaskCompletion
  if (typeof completion === "string" && completion.trim()) return completion
  if (action === "review") return reviewText(obj) || askText(obj)
  if (action === "ask") return askText(obj)
  return ""
}

export function parseAnswerEnvelope(text) {
  const s = defenced(text)
  if (!s.startsWith("{")) return null
  let obj
  try {
    obj = JSON.parse(s)
  } catch {
    return null // 还在流、或模型自己写了花括号：不是我们的信封
  }
  if (!isActionEnvelope(obj)) return null
  const action = String(obj.action ?? obj.Action ?? "").trim().toLowerCase()
  const rawThinking = obj.thinking ?? obj.Thinking
  // `thinking: true` 是布尔标记，不是思考正文；String(true) 会变成 "true" 被当正文发出去。
  const reasoning = typeof rawThinking === "string" ? rawThinking : ""
  return { action, text: envelopeBody(obj), reasoning }
}

/**
 * 整段回答就是信封 → 取出可读正文；不是信封就原样返回。
 *
 * 前缀 ```json 围栏先剥掉（模型常把 JSON 当代码块写）。
 */
export function unwrapAnswer(text) {
  const raw = String(text ?? "")
  const parsed = parseAnswerEnvelope(raw)
  if (!parsed) return raw
  // 信封解析成功但正文为空（比如 ask 只给了 thinking）：回退原文，别把回答清空
  return parsed.text || raw
}

/**
 * 信封缀在正文**后面**（流式最常见的形态）：从尾部把它处理掉。
 *
 * 从最后一个 `{"action"` 往前试：第一个尾部能整体 `JSON.parse` 成功且前面还有正文的位置。
 * 围栏算信封的一部分，不留在正文里。
 *
 * ⚠ 2026-12-06 实测：任务型请求常是「正文 + 尾部 action:"review" + tool」，
 *   只砍掉信封会让用户以为回答被截断（不知道模型其实想调客户端工具）。
 *   所以 review + tool 时把信封**换成一句说明**留在正文后面；其余 action 照旧砍掉。
 */
export function stripTrailingEnvelope(text) {
  const raw = String(text ?? "")
  const opening = /\{\s*"action"\s*:/gi
  const starts = []
  let m
  while ((m = opening.exec(raw))) starts.push(m.index)
  for (let k = starts.length - 1; k >= 0; k--) {
    let idx = starts[k]
    const before = raw.slice(0, idx)
    const fence = before.match(/```(?:json)?\s*$/i)
    if (fence) idx = before.length - fence[0].length
    const tail = raw
      .slice(starts[k])
      .trim()
      .replace(/\s*```$/, "")
      .trim()
    try {
      const obj = JSON.parse(tail)
      if (isActionEnvelope(obj)) {
        const head = raw.slice(0, idx).replace(/\s+$/, "")
        if (!head.trim()) continue // 整段就是信封：交给 unwrapAnswer / parseAnswerEnvelope
        const action = String(obj.action ?? obj.Action ?? "").trim().toLowerCase()
        // review + 客户端工具：换成可读说明，别让回答看起来被截断
        const note = action === "review" ? reviewText(obj) : ""
        return note ? `${head}\n\n${note}` : head
      }
    } catch {
      /* 从这里解析不成一个完整对象：试更靠前的开口 */
    }
  }
  return raw
}

/** 统一入口：整段信封 → 取 taskCompletion；尾部信封 → 砍掉；都不是 → 原样 */
export function stripAnswerEnvelope(text) {
  const raw = String(text ?? "")
  const whole = unwrapAnswer(raw)
  if (whole !== raw) return whole
  return stripTrailingEnvelope(raw)
}

/**
 * 非流式：把 SSE 流聚合成一个完整的 `chat.completion` 对象。
 *
 * 与流式共用同一套帧语义（`parseDelta`），两条路径不会各自漂移。
 */
export async function collectCompletion(
  upstreamBody,
  { model, onAction, promptTokens = 0, emitReasoning = true } = {},
) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const state = { sentContent: "", sentReasoning: "" }

  notifyAction(upstreamBody, onAction)
  await readUpstream(upstreamBody, (obj) => {
    parseDelta(obj, state) // 累积发生在 state 上
  })

  let content = state.sentContent
  let reasoning = state.sentReasoning
  if (!content && reasoning && emitReasoning) content = reasoning
  // 上游常把答案包进自己的动作信封：
  //   {"action":"completion","taskCompletion":"…"}       ← 直接答案
  //   {"action":"ask","question":"…","options":[…]}}     ← 任务型请求的反问（无 taskCompletion）
  // 直接透传用户会看到一堆带花括号的 JSON（实测 kimi-k3 / OrcaTerm 任务型都这样）
  const parsed = parseAnswerEnvelope(content)
  if (parsed) {
    content = parsed.text || content
    // 信封里的 thinking 是上游的思考，放进 reasoning_content（客户端按思考显示）
    if (parsed.reasoning) reasoning = parsed.reasoning
  } else {
    content = stripAnswerEnvelope(content)
  }
  if (!String(content).trim()) throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")

  const message = { role: "assistant", content }
  if (reasoning && emitReasoning) message.reasoning_content = reasoning

  const completionTokens = estimateTokens(content)
  const prompt = Math.max(0, Math.floor(Number(promptTokens) || 0))
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [{ index: 0, message, finish_reason: "stop", logprobs: null }],
    // 把上游的 action 一起带给 loader：loader 据此设置 X-OrcaTerm-Action，
    // 客户端才知道这是「反问（ask）」还是「最终答案（completion）」
    ...(parsed?.action ? { action: parsed.action } : {}),
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completionTokens,
      total_tokens: prompt + completionTokens,
    },
  }
}
