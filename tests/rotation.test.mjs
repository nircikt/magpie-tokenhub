// tests/rotation.test.mjs —— TokenHub 独有维度：多 agent（产品线）与 429 换道轮转
//
// 守的是三件事：
//   1. 模型 id 前缀能选道（`ssl/glm-5.3`），且不会把 magpie 路由前缀
//      （`tokenhub/TokenHub/glm-5.3`）或具名空间段（`TokenHub/…`）误认成 agent。
//   2. 节流车道是「账号|agent」，四条道各自 10 次/分 —— 这是「协议最快」的来源。
//   3. 撞 429 时自动换道；显式指定 agent（pinned）或关掉开关时绝不换道；
//      全部撞墙才把 429 透给宿主，并带上诊断头。
//
// ⚠ 上游限流是 HTTP 200 + `{"code":429}` 的假绿信封，所以用例一律用 200 构造。

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import {
  ROTATE,
  laneKeyOf,
  loaderHook,
  prepareChat,
  rotationEnabled,
} from "../src/hooks/loader.mjs"
import {
  AGENTS,
  DEFAULT_AGENT,
  chatUrlFor,
  agentFor,
  newConversationId,
  splitAgentModel,
} from "../src/context.mjs"
import { csrfCode } from "../src/login/cookie.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"

// 节流默认 6000ms；单元测试必须关掉，否则第二个请求会真睡 6 秒
process.env.TOKENHUB_MIN_INTERVAL_MS = "0"

const COOKIE_CREDS = {
  type: "success",
  access: "uin=o777; skey=deadbeef",
  refresh: "uin=o777; skey=deadbeef",
  expires: 0,
  accountId: "控制台号",
  uid: "o777",
  metadata: { kind: "cookie", uin: "o777", skey: "deadbeef" },
}

const SSE_BASIC =
  `data: ${JSON.stringify({ content: "你好" })}\n\n` +
  "data: [DONE]\n\n"

/** 上游限流的真实形状：HTTP 200 + JSON 信封 */
const RATE_LIMIT_BODY = JSON.stringify({ code: 429, message: "Rate limit exceeded: chat-rpm" })

const DECOY_URL = "https://placeholder.invalid/v1/chat/completions"

function mockFetch(handler) {
  const calls = []
  __setHttpFetchForTest(async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init, calls.length - 1)
  })
  return calls
}

function sseResponse(text = SSE_BASIC) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function rateLimitResponse() {
  return new Response(RATE_LIMIT_BODY, { status: 200, headers: { "content-type": "application/json" } })
}

function authEnvelopeResponse() {
  return new Response(JSON.stringify({ code: 500, message: "NEED_UIN_AND_SKEY" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

async function callOnce(args, creds = COOKIE_CREDS) {
  const hook = loaderHook({}, { minIntervalMs: 0 })
  const descriptor = await hook(async () => creds)
  return descriptor.fetch(DECOY_URL, { method: "POST", body: JSON.stringify(args) })
}

/** URL 里的 name= 参数就是「这次打的是哪条产品线道」 */
function agentOfUrl(url) {
  return new URL(url).searchParams.get("name")
}

afterEach(() => {
  __setHttpFetchForTest(null)
  delete process.env.TOKENHUB_AGENT_ROTATION
  delete process.env.TOKENHUB_TOOLS_BRIDGE
})

// ── 1. agent 维度：前缀解析 ────────────────────────────────────────────

test("context：AGENTS 是四条实测过的产品线，默认道是 orcaterm", () => {
  assert.deepEqual([...AGENTS], ["orcaterm", "ssl", "cvm", "lighthouse"])
  assert.equal(DEFAULT_AGENT, "orcaterm")
  assert.equal(AGENTS[0], DEFAULT_AGENT)
})

test("splitAgentModel：显式前缀选道，具名空间与 provider 前缀都不会被误认成 agent", () => {
  // 显式前缀
  assert.deepEqual(splitAgentModel("ssl/glm-5.3"), { agent: "ssl", id: "glm-5.3" })
  assert.deepEqual(splitAgentModel("cvm/TokenHub/kimi-k3"), { agent: "cvm", id: "TokenHub/kimi-k3" })
  // 具名空间段不是 agent
  assert.deepEqual(splitAgentModel("TokenHub/glm-5.3"), { agent: "", id: "TokenHub/glm-5.3" })
  // magpie 路由会带 provider 前缀：tokenhub 不在 AGENTS 里，第二段 TokenHub 也不是
  assert.deepEqual(splitAgentModel("tokenhub/TokenHub/glm-5.3"), {
    agent: "",
    id: "tokenhub/TokenHub/glm-5.3",
  })
  // 未知前缀不当 agent（原样交给 canonicalModelId，让上游明确拒绝）
  assert.deepEqual(splitAgentModel("windows/glm-5.3"), { agent: "", id: "windows/glm-5.3" })
  assert.deepEqual(splitAgentModel(""), { agent: "", id: "" })
})

test("agentFor：没写前缀就用默认道，未知前缀也回退默认（不猜）", () => {
  assert.equal(agentFor("glm-5.3"), DEFAULT_AGENT)
  assert.equal(agentFor("lighthouse/TokenHub/hy3"), "lighthouse")
  assert.equal(agentFor("windows/glm-5.3"), DEFAULT_AGENT)
})

test("chatUrlFor：每条道的 URL 只差 name=，其余参数一个都不能少", () => {
  for (const agent of AGENTS) {
    const url = new URL(chatUrlFor(agent))
    assert.equal(url.origin, "https://lightai.cloud.tencent.com")
    assert.equal(url.pathname, "/assistant/chat")
    assert.equal(url.searchParams.get("name"), agent)
    assert.equal(url.searchParams.get("mode"), "0")
    assert.equal(url.searchParams.get("sseresume"), "true")
    assert.equal(url.searchParams.get("csrfCode"), "") // 空值也要带，由 loader 现算现填
  }
})

test("newConversationId：cid 尾缀随 agent 走，非法 agent 回退默认", () => {
  for (const agent of AGENTS) {
    assert.match(newConversationId(agent), new RegExp(`^cid-[0-9a-f-]{36}-${agent}$`))
  }
  assert.match(newConversationId("windows"), new RegExp(`-orcaterm$`))
  assert.match(newConversationId(), new RegExp(`-orcaterm$`))
  // 换道必须换 cid：两条产品线共用一个 cid 会把上下文串到一起
  assert.notEqual(newConversationId("ssl"), newConversationId("ssl"))
})

test("prepareChat：前缀选道并置 pinned，模型仍归一成 wire id", () => {
  const pinned = prepareChat({ model: "ssl/glm", messages: [] })
  assert.equal(pinned.agent, "ssl")
  assert.equal(pinned.pinned, true)
  assert.equal(pinned.model, "TokenHub/glm-5.3")

  const auto = prepareChat({ model: "glm", messages: [] })
  assert.equal(auto.agent, DEFAULT_AGENT)
  assert.equal(auto.pinned, false)

  // provider 前缀不算指定 agent：仍然自动轮转
  const routed = prepareChat({ model: "tokenhub/TokenHub/kimi-k3", messages: [] })
  assert.equal(routed.agent, DEFAULT_AGENT)
  assert.equal(routed.pinned, false)
  assert.equal(routed.model, "TokenHub/kimi-k3")
})

// ── 2. 节流车道 ─────────────────────────────────────────────────────────

test("laneKeyOf：车道键是「账号|agent」，不是只按账号", () => {
  assert.equal(laneKeyOf("k1", "ssl"), "k1|ssl")
  assert.equal(laneKeyOf("k1", DEFAULT_AGENT), "k1|orcaterm")
  assert.notEqual(laneKeyOf("k1", "ssl"), laneKeyOf("k1", "cvm"))
  assert.notEqual(laneKeyOf("k1", "ssl"), laneKeyOf("k2", "ssl"))
  // 没给 agent 时落默认道（不能变成 "k1|undefined"）
  assert.equal(laneKeyOf("k1"), "k1|orcaterm")
})

test("rotationEnabled：默认开，0/false/off 关，垃圾值当开", () => {
  assert.equal(rotationEnabled(), true)
  for (const off of ["0", "false", "off", " OFF "]) {
    process.env.TOKENHUB_AGENT_ROTATION = off
    assert.equal(rotationEnabled(), false, `TOKENHUB_AGENT_ROTATION=${off} 应该关掉轮转`)
  }
  process.env.TOKENHUB_AGENT_ROTATION = "yes"
  assert.equal(rotationEnabled(), true)
})

test("ROTATE 是跨模块可取的符号（测试与实现拿同一个）", () => {
  assert.equal(ROTATE, Symbol.for("magpie-tokenhub.rotate-agent"))
})

// ── 3. 轮转行为（端到端，mock 上游）────────────────────────────────────

test("轮转：第一条道 429 → 立刻换下一条道拿到 200", async () => {
  const calls = mockFetch((url, init, i) => (i === 0 ? rateLimitResponse() : sseResponse()))

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }], stream: true })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2, "应该只换一次道就成功")
  assert.equal(agentOfUrl(calls[0].url), "orcaterm")
  assert.equal(agentOfUrl(calls[1].url), "ssl")

  // 换道之后 conversationId 的尾缀必须跟着换（否则两条产品线的上下文会串）
  const first = JSON.parse(calls[0].init.body)
  const second = JSON.parse(calls[1].init.body)
  assert.match(first.conversationId, /-orcaterm$/)
  assert.match(second.conversationId, /-ssl$/)
  assert.notEqual(first.conversationId, second.conversationId)
  // 每次请求都是新的 input.id（uuid v4），x-seqid 与它同值
  assert.notEqual(first.input.id, second.input.id)
  assert.equal(calls[1].init.headers["x-seqid"], second.input.id)
  // 模型归一结果在两条道上必须一致
  assert.equal(second.user.setting.model, "TokenHub/glm-5.3")
})

test("轮转：cookie 链路每条道都带自己的 csrfCode（skey 派生，与 agent 无关）", async () => {
  const calls = mockFetch((url, init, i) => (i === 0 ? rateLimitResponse() : sseResponse()))
  await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }] })
  const expected = `csrfCode=${csrfCode("deadbeef")}`
  for (const c of calls) assert.ok(c.url.includes(expected), `URL 必须带 ${expected}`)
})

test("轮转：四条道全撞墙才透 429，并带诊断头与 Retry-After", async () => {
  const calls = mockFetch(() => rateLimitResponse())

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }] })
  assert.equal(res.status, 429)
  assert.equal(calls.length, AGENTS.length, "四条道各打一次，不多打")
  assert.deepEqual(
    calls.map((c) => agentOfUrl(c.url)),
    [...AGENTS],
    "轮转顺序必须与 AGENTS 声明顺序一致",
  )
  assert.ok(Number(res.headers.get("retry-after")) >= 1, "429 必须带 Retry-After，否则宿主会反复打同一个号")
  assert.equal(res.headers.get("x-tokenhub-agents-tried"), AGENTS.join(","))
  assert.equal(res.headers.get("x-tokenhub-agent"), AGENTS[AGENTS.length - 1])

  const payload = await res.json()
  assert.equal(payload.error.type, "rate_limit_error")
  // 错误文案里绝不能出现 csrfCode（它是 skey 派生的凭据）
  assert.ok(!JSON.stringify(payload).includes("csrfCode="))
})

test("轮转：显式指定 agent（pinned）时绝不换道", async () => {
  const calls = mockFetch(() => rateLimitResponse())

  const res = await callOnce({ model: "cvm/glm", messages: [{ role: "user", content: "hi" }] })
  assert.equal(res.status, 429)
  assert.equal(calls.length, 1, "用户指定了产品线，就不能替他换道")
  assert.equal(agentOfUrl(calls[0].url), "cvm")
  assert.equal(res.headers.get("x-tokenhub-agents-tried"), "cvm")
})

test("轮转：TOKENHUB_AGENT_ROTATION=0 时只打首选道", async () => {
  process.env.TOKENHUB_AGENT_ROTATION = "0"
  const calls = mockFetch(() => rateLimitResponse())

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }] })
  assert.equal(res.status, 429)
  assert.equal(calls.length, 1)
  assert.equal(agentOfUrl(calls[0].url), DEFAULT_AGENT)
})

test("轮转：401 信封不换道（换道解决不了登录失效，还会白烧三条道的配额）", async () => {
  const calls = mockFetch(() => authEnvelopeResponse())

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }] })
  assert.equal(res.status, 401)
  assert.equal(calls.length, 1)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("轮转：上游 500 信封不换道（不是限流，换道只会重复失败）", async () => {
  const calls = mockFetch(
    () => new Response(JSON.stringify({ code: 500, message: "internal" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  )

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }] })
  assert.equal(calls.length, 1)
  assert.equal(res.status, 502)
})

test("轮转：状态行上的真 429（少数网关会正常用状态码）同样换道", async () => {
  const calls = mockFetch((url, init, i) =>
    i === 0
      ? new Response(RATE_LIMIT_BODY, { status: 429, headers: { "content-type": "application/json" } })
      : sseResponse(),
  )

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }] })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal(agentOfUrl(calls[1].url), "ssl")
})

test("轮转：非流式聚合阶段的 429 也能换道（此刻还没往客户端写任何字节）", async () => {
  const calls = mockFetch((url, init, i) =>
    i === 0
      ? new Response(`data: ${RATE_LIMIT_BODY}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      : sseResponse(),
  )

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }], stream: false })
  assert.equal(calls.length, 2, "非流式聚合出的 429 应该换道重试")
  assert.equal(agentOfUrl(calls[1].url), "ssl")
  assert.equal(res.status, 200)
})

test("轮转：换道不会重复计费——被限流那次不产生正文，成功那次只写一遍", async () => {
  const calls = mockFetch((url, init, i) => (i === 0 ? rateLimitResponse() : sseResponse()))

  const res = await callOnce({ model: "glm", messages: [{ role: "user", content: "hi" }], stream: false })
  assert.equal(res.status, 200)
  const payload = await res.json()
  assert.equal(payload.choices.length, 1)
  assert.equal(payload.choices[0].message.content, "你好")
  assert.equal(calls.length, 2)
})
