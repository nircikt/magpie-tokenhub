// tests/head-deadline.test.mjs —— 响应头 deadline 回归（真机 502/no-answer 根因）
//
// 真机症状：`magpie provider test tokenhub` 偶发 `✗ no answer in 17s`，诊断日志里
// `fetch attempt` 有、但 `upstreamResponse tag=headers` 无 —— 卡在等响应头。Bun 宿主经
// 代理偶发「连上但不给头」并吞掉 signal。本测试确保 loader 有独立时钟兜底，且**不重发 POST**。

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import { loaderHook } from "../src/hooks/loader.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"

const ORIGINAL_DEADLINE = process.env.TOKENHUB_HEAD_DEADLINE_MS
const ORIGINAL_INTERVAL = process.env.TOKENHUB_MIN_INTERVAL_MS
const ORIGINAL_FRAME = process.env.TOKENHUB_FIRST_FRAME_DEADLINE_MS
process.env.TOKENHUB_MIN_INTERVAL_MS = "0"

afterEach(() => {
  __setHttpFetchForTest(null)
  if (ORIGINAL_DEADLINE === undefined) delete process.env.TOKENHUB_HEAD_DEADLINE_MS
  else process.env.TOKENHUB_HEAD_DEADLINE_MS = ORIGINAL_DEADLINE
  if (ORIGINAL_INTERVAL === undefined) delete process.env.TOKENHUB_MIN_INTERVAL_MS
  else process.env.TOKENHUB_MIN_INTERVAL_MS = ORIGINAL_INTERVAL
  if (ORIGINAL_FRAME === undefined) delete process.env.TOKENHUB_FIRST_FRAME_DEADLINE_MS
  else process.env.TOKENHUB_FIRST_FRAME_DEADLINE_MS = ORIGINAL_FRAME
})

const OAUTH = {
  type: "success",
  access: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  refresh: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  expires: 0,
  accountId: "扫码号",
  uid: "openid-1",
  metadata: { kind: "oauth", openid: "openid-1" },
}

async function chatOnce(body) {
  const hook = await loaderHook({}, { minIntervalMs: 0 })(async () => OAUTH)
  return hook.fetch("https://example.invalid/v1/chat/completions", { body: JSON.stringify(body) })
}

test("响应头挂起：独立 deadline 触发 504 upstream_timeout，只发一次 POST（不重发）", async () => {
  process.env.TOKENHUB_HEAD_DEADLINE_MS = "40"
  let calls = 0
  __setHttpFetchForTest(() => {
    calls += 1
    return new Promise(() => {}) // 永不 settle：模拟 Bun 经代理连上但不给头、且吞 signal
  })
  const res = await chatOnce({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], stream: false })
  assert.equal(res.status, 504, "挂起必须是明确超时，不能拖到宿主 17s 也不给答案")
  const payload = await res.json()
  assert.equal(payload.error.code, "upstream_timeout")
  assert.equal(calls, 1, "POST 绝不因超时重发（请求可能已到上游，重发会双倍计费）")
})

test("正常快速响应：deadline 不影响成功路径", async () => {
  process.env.TOKENHUB_HEAD_DEADLINE_MS = "40"
  let calls = 0
  const sse = `data: ${JSON.stringify({ content: "你好" })}\n\ndata: [DONE]\n\n`
  __setHttpFetchForTest(() => {
    calls += 1
    return Promise.resolve(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }))
  })
  const res = await chatOnce({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], stream: false })
  assert.equal(res.status, 200)
  const payload = await res.json()
  assert.match(payload.choices[0].message.content, /你好/)
  assert.equal(calls, 1)
})

test("stream:true 但上游忽略 stream 回 JSON completion：转成标准 SSE（no-answer 根因）", async () => {
  process.env.TOKENHUB_HEAD_DEADLINE_MS = "2000"
  const completion = {
    id: "chatcmpl-x",
    object: "chat.completion",
    created: 1797250000,
    model: "TokenHub/deepseek-v4-flash",
    choices: [{ index: 0, message: { role: "assistant", content: "你好呀" }, finish_reason: "stop" }],
    action: "completion",
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }
  __setHttpFetchForTest(() =>
    Promise.resolve(new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } })),
  )
  const res = await chatOnce({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], stream: true, stream_options: { include_usage: true } })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()
  assert.match(text, /^data: /)
  assert.ok(text.includes('"content":"你好呀"'), "正文必须进 chunk")
  assert.ok(text.includes("data: [DONE]"), "必须有结束帧")
  assert.ok(text.includes('"choices":[]'), "include_usage 时补 usage 帧")
})

test("响应头已到但首帧一直不来：首帧 deadline 触发 504，并放开上游 reader（不重发 POST）", async () => {
  process.env.TOKENHUB_HEAD_DEADLINE_MS = "5000"
  process.env.TOKENHUB_FIRST_FRAME_DEADLINE_MS = "60"
  let calls = 0
  let cancelled = false
  __setHttpFetchForTest(() => {
    calls += 1
    // 响应头立刻到，但 body 一个字节都不吐（真机「头到了正文不来」）
    const body = new ReadableStream({
      start() {},
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        cancelled = true
      },
    })
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  })
  const res = await chatOnce({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], stream: true })
  assert.equal(res.status, 504, "首帧不来必须是明确超时，不能拖到宿主放弃")
  const payload = await res.json()
  assert.equal(payload.error.code, "upstream_timeout")
  assert.equal(calls, 1, "首帧超时也绝不重发 POST")
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(cancelled, true, "超时后必须取消上游 reader，否则连接泄漏")
})

test("首帧 deadline 设 0 = 关闭：正常流不受影响", async () => {
  process.env.TOKENHUB_HEAD_DEADLINE_MS = "0"
  process.env.TOKENHUB_FIRST_FRAME_DEADLINE_MS = "0"
  const sse = `data: ${JSON.stringify({ content: "关掉时钟也照常出字" })}\n\ndata: [DONE]\n\n`
  __setHttpFetchForTest(() => Promise.resolve(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })))
  const res = await chatOnce({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], stream: false })
  assert.equal(res.status, 200)
  assert.match((await res.json()).choices[0].message.content, /照常出字/)
})