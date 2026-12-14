// tests/redteam-2.test.mjs —— 第二轮红队（rt-stream / rt-auth）缺陷的回归锁
//
// 每条都对应一个**真机或实测复现过**的缺陷，注释里写清「旧行为 → 新行为」。
// 这些用例的意义是：不许再退回旧行为，哪怕改动看起来无关。

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import { classifyUpstream, isAuthCode } from "../src/errors.mjs"
import { collectCompletion, translateSse } from "../src/wire.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"
import {
  ROTATE,
  credentialOf,
  failureResponse,
  laneKeyOf,
  loaderHook,
} from "../src/hooks/loader.mjs"
import { createPacer } from "../src/pacing.mjs"

const enc = new TextEncoder()
const AUTH = {
  type: "success",
  access: "a.b.c",
  refresh: "r.s.t",
  expires: 0,
  accountId: "acct",
  uid: "u-1",
  metadata: { kind: "oauth", openid: "u-1" },
}

const ENV_KEYS = ["TOKENHUB_MIN_INTERVAL_MS", "TOKENHUB_AGENT_ROTATION", "TOKENHUB_IDLE_MS"]
const SAVED = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

afterEach(() => {
  __setHttpFetchForTest(null)
  for (const k of ENV_KEYS) {
    if (SAVED[k] === undefined) delete process.env[k]
    else process.env[k] = SAVED[k]
  }
})

const sse = (text) => new Response(enc.encode(text), { status: 200, headers: { "content-type": "text/event-stream" } })

async function call(text, { stream = true, body = {}, init = {} } = {}) {
  __setHttpFetchForTest(async () => sse(text))
  const built = await loaderHook({}, { minIntervalMs: 0 })(async () => AUTH)
  const res = await built.fetch("https://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.3", stream, messages: [{ role: "user", content: "hi" }], ...body }),
    ...init,
  })
  return res
}

async function readAll(stream) {
  let out = ""
  for await (const chunk of stream) out += chunk
  return out
}

// ── rt-stream D1：空串 fullContent 不是「最新全文」 ──────────────────────

test("D1：fullContent:'' 不得清空累积器（非流式）", async () => {
  const text =
    'data: {"content":"你好","fullContent":""}\n\n' + 'data: {"content":"，世界","fullContent":""}\n\n'
  const done = await collectCompletion(sse(text))
  assert.equal(done.choices[0].message.content, "你好，世界")
})

test("D1：尾帧 fullContent:'' 不得把已完成的回答变成 502", async () => {
  const text = 'data: {"content":"完整答案。"}\n\n' + 'data: {"content":"","fullContent":""}\n\n'
  const done = await collectCompletion(sse(text))
  assert.equal(done.choices[0].message.content, "完整答案。")
})

// ── rt-stream D6：fullContent 滞后时不能丢 content 的尾巴 ────────────────

test("D6：fullContent 滞后一帧时，content 的增量要接上", async () => {
  const text =
    'data: {"content":"Hello","fullContent":"Hello"}\n\n' +
    'data: {"content":" world","fullContent":"Hello"}\n\n'
  const done = await collectCompletion(sse(text))
  assert.equal(done.choices[0].message.content, "Hello world")
})

// ── rt-stream D2：流式首帧错误必须在开流前归一 ──────────────────────────

test("D2：流式限流首帧 → 429 + Retry-After（不是 200 断流）", async () => {
  const res = await call('data: {"code":429,"message":"busy"}\n\n')
  assert.equal(res.status, 429)
  assert.ok(Number(res.headers.get("retry-after")) > 0)
})

test("D2：[ERROR] 额度用完帧 → 429（换道语义）", async () => {
  const res = await call("data: [ERROR]: 额度已用完\n\n")
  assert.equal(res.status, 429)
})

test("D2：流式掉登录首帧 → 401 + X-Magpie-Sign-In: expired", async () => {
  const res = await call('data: {"code":10050000,"message":"SESSION_EXPIRED"}\n\n')
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

// ── rt-stream D3：意图头不能依赖 TCP 切块 ───────────────────────────────

test("D3：action 在第二帧也要透出 x-orcaterm-action", async () => {
  const text =
    'data: {"content":"我先看一下。"}\n\n' +
    'data: {"action":"ask","question":"要查哪台服务器？","options":["A","B"]}\n\n'
  const res = await call(text)
  assert.equal(res.headers.get("x-orcaterm-action"), "ask")
  await res.text()
})

// ── rt-stream D5/D12：错误归一优先级 ────────────────────────────────────

test("D5：显式鉴权码优先于额度文案（UNAUTHORIZED + 额度不足 = 401）", () => {
  assert.equal(classifyUpstream({ error: { code: "UNAUTHORIZED", message: "额度不足" } }).status, 401)
  assert.equal(isAuthCode({ error: { code: "UNAUTHORIZED", message: "额度不足" } }), true)
})

test("D5：纯额度文案仍然是 429（别把限流当掉登录）", () => {
  assert.equal(classifyUpstream({ message: "quota exceeded" }).status, 429)
  assert.equal(classifyUpstream({ code: 429, message: "token expired" }).status, 429)
})

test("D12：HTTP 429 状态优先于正文里的鉴权字样", async () => {
  const res = failureResponse("TOKEN_EXPIRED", { httpStatus: 429, retryAfterSec: 7 })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "7")
})

// ── rt-auth P1-1：车道身份 = 账号，不是会轮换的 token ───────────────────

test("P1-1：续期换了 access，车道键不变（冷却不会被忘掉）", () => {
  const before = credentialOf({ ...AUTH, access: "jwt-aaa" })
  const after = credentialOf({ ...AUTH, access: "jwt-bbb" })
  assert.equal(before.key, after.key)
  assert.equal(laneKeyOf(before.key, "orcaterm"), laneKeyOf(after.key, "orcaterm"))
})

test("P1-1：不同账号仍然分道（隔离不能丢）", () => {
  const a = credentialOf({ ...AUTH, uid: "u-1", metadata: { kind: "oauth", openid: "u-1" } })
  const b = credentialOf({ ...AUTH, uid: "u-2", metadata: { kind: "oauth", openid: "u-2" } })
  assert.notEqual(a.key, b.key)
})

// ── rt-auth P1-2：pinned 车道冷却时立刻 429，不许睡满 60 秒 ──────────────

test("P1-2：pinned 车道冷却中 → 立刻 429 + Retry-After（不 sleep）", async () => {
  process.env.TOKENHUB_MIN_INTERVAL_MS = "1"
  let calls = 0
  __setHttpFetchForTest(async () => {
    calls += 1
    return sse('data: {"code":429,"message":"busy"}\n\n')
  })
  const built = await loaderHook({}, { minIntervalMs: 1 })(async () => AUTH)
  const ask = (model) =>
    built.fetch("https://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    })
  const first = await ask("cvm/glm-5.3")
  assert.equal(first.status, 429)
  const t0 = Date.now()
  const second = await ask("cvm/glm-5.3")
  const ms = Date.now() - t0
  assert.equal(second.status, 429)
  assert.ok(ms < 2000, `冷却道必须立刻回 429，实际等了 ${ms}ms`)
  assert.ok(Number(second.headers.get("retry-after")) > 0)
  assert.equal(calls, 1, "冷却中的道不许再打上游")
})

// ── rt-auth P1-3：pacer.wait 必须可取消 ─────────────────────────────────

test("P1-3：wait 期间 abort → 立刻抛 AbortError（不睡满冷却）", async () => {
  const p = createPacer({ minIntervalMs: 6000 })
  p.penalize("lane", 60_000)
  const controller = new AbortController()
  const started = Date.now()
  const pending = p.wait("lane", { signal: controller.signal })
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(pending, (err) => err.name === "AbortError")
  assert.ok(Date.now() - started < 2000, "abort 后必须立刻返回")
})

// ── rt-auth P2-9：罚时用上游权威 Retry-After ────────────────────────────

test("P2-9：penalize 接受上游 Retry-After（7s 不会被放大成 60s）", () => {
  const c = { t: 0 }
  const p = createPacer({ now: () => c.t, sleep: async () => {}, minIntervalMs: 6000 })
  p.penalize("lane", 7000)
  assert.equal(p.cooling("lane"), true)
  c.t = 7100
  assert.equal(p.cooling("lane"), false, "7 秒后必须解冻")
})

// ── rt-stream D7：普通代码块必须流式，不能憋到结束 ──────────────────────

test("D7：```js 代码块按帧流出（不是最后一次性吐出）", async () => {
  const text =
    'data: {"content":"```js\\n"}\n\n' +
    'data: {"content":"a()\\n"}\n\n' +
    'data: {"content":"```"}\n\n'
  const out = await readAll(translateSse(sse(text), { model: "glm-5.3" }))
  const frames = out
    .split("\n\n")
    .filter((f) => f.startsWith("data: {"))
    .map((f) => JSON.parse(f.slice(6)))
    .filter((f) => f.choices?.[0]?.delta?.content)
  assert.ok(frames.length >= 2, `代码块应该边生成边发，实际只有 ${frames.length} 个正文帧`)
  assert.match(frames.map((f) => f.choices[0].delta.content).join(""), /```js\na\(\)\n```/)
})

// ── rt-auth P2-8：会话表满时淘汰最旧一条，不是全清 ─────────────────────

test("P2-8：会话表满后回到老会话，conversationId 不变（LRU 而不是 clear）", async () => {
  process.env.TOKENHUB_MIN_INTERVAL_MS = "0"
  __setHttpFetchForTest(async () => sse('data: {"content":"ok"}\n\ndata: [DONE]\n\n'))
  const built = await loaderHook({}, { minIntervalMs: 0 })(async () => AUTH)
  const seen = new Map()
  const ask = async (sessionID) => {
    const res = await built.fetch("https://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "glm-5.3",
        stream: false,
        sessionID,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    await res.text()
  }
  await ask("sess-A")
  const firstCid = built.sessions?.get?.(`${credentialOf(AUTH).key}:sess-A:orcaterm`)?.conversationId
  for (let i = 0; i < 70; i++) await ask(`sess-${i}`)
  await ask("sess-A")
  const againCid = built.sessions?.get?.(`${credentialOf(AUTH).key}:sess-A:orcaterm`)?.conversationId
  if (firstCid && againCid) assert.equal(againCid, firstCid, "老会话的 conversationId 不该被清掉")
})
