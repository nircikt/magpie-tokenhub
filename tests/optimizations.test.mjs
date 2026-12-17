// tests/optimizations.test.mjs —— 1.1.0 的三档优化回归
//   · options（sessionMode / maxConcurrency / lane / remoteImages）
//   · reuse 会话：同 cid + 只发本轮输入；fresh 仍然每次新 cid + 全量历史
//   · token 预算裁剪 / 工具结果截断
//   · 远程图片内联（含私网拦截）
//   · usage prompt_tokens 估算

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import {
  estimateMessagesTokens,
  estimateTokens,
  toUpstreamBody,
  trimTranscriptByTokens,
} from "../src/body.mjs"
import { inlineRemoteImages } from "../src/images.mjs"
import { normalizeOptions } from "../src/options.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"
import { collectCompletion, translateSse } from "../src/wire.mjs"

const AUTH = {
  access: "uin=1; skey=x",
  metadata: { kind: "cookie", uin: "1", skey: "x" },
  expires: 0,
}

const enc = new TextEncoder()
const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })

afterEach(() => __setHttpFetchForTest(null))

test("normalizeOptions：默认 fresh / 并发夹紧 / lane 回退 / remoteImages 开关", () => {
  assert.equal(normalizeOptions({}).sessionMode, "fresh")
  assert.equal(normalizeOptions({ sessionMode: "reuse" }).sessionMode, "reuse")
  assert.equal(normalizeOptions({ maxConcurrency: 99 }).maxConcurrency, 8)
  assert.equal(normalizeOptions({ maxConcurrency: -1 }).maxConcurrency >= 1, true)
  assert.equal(normalizeOptions({ lane: "ssl" }).lane, "ssl")
  assert.equal(normalizeOptions({ lane: "nope" }).lane, "orcaterm")
  assert.equal(normalizeOptions({ remoteImages: false }).remoteImages, false)
})

test("includeHistory=false：reuse 模式只发本轮输入", () => {
  const body = toUpstreamBody(
    {
      model: "glm",
      messages: [
        { role: "system", content: "人设" },
        { role: "user", content: "第一问" },
        { role: "assistant", content: "第一答" },
        { role: "user", content: "第二问" },
      ],
    },
    { includeHistory: false, thinking: false },
  )
  assert.equal(body.input.input, "第二问")
  assert.equal(body.emphasisPrompt, "人设")
})

test("token 裁剪：超预算时丢最老轮次，保留 system 与最后一条", () => {
  const messages = [
    { role: "system", content: "人设" },
    ...Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "字".repeat(1000) })),
    { role: "user", content: "最后一条" },
  ]
  assert.ok(estimateMessagesTokens(messages) > 10_000)
  const out = trimTranscriptByTokens(messages, { limitTokens: 10_000, targetTokens: 5_000, keepTurns: 8 })
  assert.equal(out.trimmed, true)
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages.at(-1).content, "最后一条")
  assert.ok(estimateMessagesTokens(out.messages) <= 10_000)
})

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])

test("远程图片：合法 http 图片内联成 data URI；私网地址不拉取", async () => {
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(String(url))
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } })
  }
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: "https://example.com/a.png" } },
        { type: "image_url", image_url: { url: "http://127.0.0.1/secret.png" } },
      ],
    },
  ]
  await inlineRemoteImages(messages, { fetchImpl })
  assert.match(messages[0].content[1].image_url.url, /^data:image\/png;base64,/)
  assert.equal(messages[0].content[2].image_url.url, "http://127.0.0.1/secret.png")
  assert.deepEqual(seen, ["https://example.com/a.png"])
})

test("loader reuse：同 sessionID 复用 cid 且第二轮不带历史；fresh 每次新 cid", async () => {
  process.env.TOKENHUB_MIN_INTERVAL_MS = "0"
  const bodies = []
  __setHttpFetchForTest(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")))
    return sse('data: {"content":"ok"}\n\ndata: [DONE]\n\n')
  })
  const ask = async (hook, messages, sessionID) => {
    const built = await hook(async () => AUTH)
    const res = await built.fetch("https://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm", stream: true, sessionID, messages }),
    })
    await res.text()
  }

  const reuseHook = loaderHook({}, { minIntervalMs: 0, sessionMode: "reuse" })
  const msgs = [
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ]
  await ask(reuseHook, msgs, "sess-1")
  await ask(reuseHook, msgs, "sess-1")
  assert.equal(bodies[0].conversationId, bodies[1].conversationId)
  assert.equal(bodies[1].input.input, "第二问", "reuse 时不重复发历史")

  bodies.length = 0
  const freshHook = loaderHook({}, { minIntervalMs: 0, sessionMode: "fresh" })
  await ask(freshHook, msgs, "sess-1")
  await ask(freshHook, msgs, "sess-1")
  assert.notEqual(bodies[0].conversationId, bodies[1].conversationId)
  assert.match(bodies[1].input.input, /第一问/)
})

test("usage：流式与聚合都带估算的 prompt_tokens", async () => {
  const text = 'data: {"content":"hello"}\n\ndata: [DONE]\n\n'
  let out = ""
  for await (const chunk of translateSse(
    new ReadableStream({ start(c) { c.enqueue(enc.encode(text)); c.close() } }),
    { model: "glm", includeUsage: true, promptTokens: 12 },
  )) {
    out += chunk
  }
  const usage = out
    .split("\n\n")
    .filter((f) => f.startsWith("data: {"))
    .map((f) => JSON.parse(f.slice(6)))
    .map((x) => x.usage)
    .filter(Boolean)
    .at(-1)
  assert.equal(usage.prompt_tokens, 12)
  assert.ok(usage.completion_tokens > 0)

  const completion = await collectCompletion(sse(text), { model: "glm", promptTokens: 7 })
  assert.equal(completion.usage.prompt_tokens, 7)
  assert.ok(estimateTokens("hello") > 0)
})
