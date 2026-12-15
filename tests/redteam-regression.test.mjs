// tests/redteam-regression.test.mjs —— 红队回归（8 个修复点，尽量打真实模块）
//
// 这个文件不重写业务逻辑：所有断言都走 src/ 的导出（loader / wire / pacing / config / context），
// 上游一律用 `__setHttpFetchForTest` 注入（与 tests/loader.test.mjs、tests/rotation.test.mjs 同一套 mock 方式）。
//
// 覆盖的 8 个点：
//   1. 状态行 429（"Too busy" + Retry-After: 7）四条道全失败 → 429 + retry-after=7（不是 502）
//   2. 换道后下一请求不被坏道 60 秒拖住（pacer 语义 + 轮转跳过顺序）
//   3. headKind("d")=undecided / 'data: …'=sse；逐字节 chunk 走 loader 得 200（不是 502）
//   4. SSE JSON 错误帧：SESSION_EXPIRED → 401 + signIn=expired；{"code":429} → 换道 → 429
//   5. fullContent 改写：state.sentContent 与最终正文都是 "xyzw!"（不是 abcxyzwxyzw!）
//   6. 下游取消立刻取消上游 reader（不等下一块数据）
//   7. staticModels() 的 api.id === apiId；config 钩子保留并归一用户带的 api.id
//   8. rotationEnabled 空白主名回退旧名；MAX_CONCURRENCY 默认 1、上限 4
//
// 跑法：node --test --test-force-exit tests/redteam-regression.test.mjs

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import {
  headKind,
  laneKeyOf,
  loaderHook,
  rotationEnabled,
} from "../src/hooks/loader.mjs"
import { collectCompletion, parseDelta, translateSse } from "../src/wire.mjs"
import { createPacer } from "../src/pacing.mjs"
import { AGENTS, chatUrlFor, staticModels } from "../src/context.mjs"
import { configHook } from "../src/hooks/config.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"

// 节流默认 6000ms：单元测试必须关掉，否则同账号第二个请求会真睡 6 秒。
// （第 2 点要测「不被冷却道拖住」，那一组自己显式传 minIntervalMs: 1，见下。）
process.env.TOKENHUB_MIN_INTERVAL_MS = "0"

const DECOY_URL = "https://placeholder.invalid/v1/chat/completions"

const COOKIE_CREDS = {
  type: "success",
  access: "uin=o777; skey=deadbeef",
  refresh: "uin=o777; skey=deadbeef",
  expires: 0,
  accountId: "控制台号",
  uid: "o777",
  metadata: { kind: "cookie", uin: "o777", skey: "deadbeef" },
}

/** 非流式请求：聚合路径短、断言直观；流式另有专门的用例（第 5、6 点）。 */
const BASIC_ARGS = { model: "glm", messages: [{ role: "user", content: "hi" }], stream: false }

const frameText = (obj) => `data: ${JSON.stringify(obj)}\n\n`

// ── 通用桩 ────────────────────────────────────────────────────────────

/** 注入 httpFetch（插件出站唯一入口）；返回记录下来的调用。 */
function mockFetch(handler) {
  const calls = []
  __setHttpFetchForTest(async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init, calls.length - 1)
  })
  return calls
}

function sseResponse(text) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** 上游正常的一条道：一帧正文 + 结束标记 */
const SSE_OK = frameText({ content: "ok" }) + "data: [DONE]\n\n"

/** URL 上的 name= 就是「这次打的是哪条产品线道」 */
function agentOfUrl(url) {
  return new URL(url).searchParams.get("name")
}

/** 每个用例结束都摘掉注入，避免串到下一个用例 */
afterEach(() => {
  __setHttpFetchForTest(null)
  delete process.env.TOKENHUB_AGENT_ROTATION
  delete process.env.ORCATERM_AGENT_ROTATION
})

/** 临时改环境变量，跑完原样恢复（环境是进程级的，漏恢复会串到别的用例） */
async function withEnv(vars, run) {
  const saved = new Map()
  for (const key of Object.keys(vars)) saved.set(key, [Object.hasOwn(process.env, key), process.env[key]])
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, [had, value]] of saved) {
      if (had) process.env[key] = value
      else delete process.env[key]
    }
  }
}

/** 同一个 loader 实例连打多次（共用一份 pacer / 会话表，轮转状态才会累积） */
function makeSender(options = { minIntervalMs: 0 }, creds = COOKIE_CREDS) {
  const hook = loaderHook({}, options)
  return async (args = BASIC_ARGS, init = {}) => {
    const descriptor = await hook(async () => creds)
    return descriptor.fetch(DECOY_URL, { method: "POST", signal: init.signal, body: JSON.stringify(args) })
  }
}

/** 假时钟 + 「睡着就把表拨快」的 sleep（同 tests/pacing.test.mjs 的写法） */
function fakeClock(start = 1_000_000) {
  let t = start
  const naps = []
  return {
    now: () => t,
    sleep: async (ms) => {
      naps.push(ms)
      t += ms
    },
    get time() {
      return t
    },
    naps,
  }
}

// ══ 1. 状态行 429（"Too busy" + Retry-After: 7）四条道全失败 ══════════════
//
// 旧实现把 ROTATE 信号里的 httpStatus 丢了，最后靠「正文里有没有 rate limit 字样」猜，
// "Too busy" 这种普通文案猜不出来 → 降成 502，Retry-After 头一起丢。
// 宿主看到 502 只会重试同一个号，不会换号。

test("① 四条道都是 HTTP 429 Too busy（Retry-After: 7）→ 最终 429 + retry-after=7，不是 502", async () => {
  const calls = mockFetch(
    () =>
      new Response("Too busy", {
        status: 429,
        headers: { "content-type": "text/plain", "retry-after": "7" },
      }),
  )

  const res = await makeSender()(BASIC_ARGS)

  assert.equal(calls.length, AGENTS.length, "四条道各打一次，不多打")
  assert.equal(res.status, 429, "状态行 429 必须锁死 429，不能被正文猜成 502")
  assert.notEqual(res.status, 502)
  assert.equal(res.headers.get("retry-after"), "7", "上游权威 Retry-After 必须透传，不能被罚成 60")

  const payload = await res.json()
  assert.equal(payload.error.type, "rate_limit_error")
  assert.equal(res.headers.get("x-tokenhub-agents-tried"), AGENTS.join(","))
})

// ══ 2. 换道后下一请求不被坏道 60 秒拖住 ═══════════════════════════════════
//
// 旧实现每次都从默认道（orcaterm）开始，而 `pacer.wait()` 会先睡满冷却 ——
// 上一请求刚被限流的道把下一请求拖住一分钟，尽管 ssl 立刻可用。
//
// 修复后的顺序方案（也是本组用例钉的东西）：
//   · `pacer.cooling(lane)` / `pacer.eligibleIn(lane)` 是**只读查询**（不扣令牌、不制造配额）；
//   · 轮转外壳在**发送之前**按 `AGENTS` 顺序找第一条 `!cooling()` 的道，作为本次首选；
//   · 因此「刚被罚的道」会被排到后面，`wait()` 根本不会在它上面睡。
//
// 两段验证：
//   (a) pacer 语义：冷却道 cooling()=true / eligibleIn()=60000，健康道 0 且一次 sleep 都没有；
//   (b) loader 顺序：orcaterm 恒 429、ssl 恒成功；第二次请求必须**先**打 ssl（不是先睡 60s）。

test("②(a) pacer：冷却道 cooling()=true / eligibleIn()=60000，健康道 0 且零 sleep", async () => {
  const clock = fakeClock()
  const pacer = createPacer({ now: clock.now, sleep: clock.sleep, penaltyMs: 60_000 })

  const laneOrcaterm = laneKeyOf("acct", "orcaterm")
  const laneSsl = laneKeyOf("acct", "ssl")

  // 第一请求在 orcaterm 上撞 429 → loader 会罚这条道（这里直接调等价动作）
  pacer.penalize(laneOrcaterm)

  assert.equal(pacer.cooling(laneOrcaterm), true, "被罚的车道必须报告「正在冷却」")
  assert.equal(pacer.cooling(laneSsl), false, "同账号的另一条道不该被连坐")
  assert.equal(pacer.eligibleIn(laneOrcaterm), 60_000, "冷却道要等满 60s")
  assert.equal(pacer.eligibleIn(laneSsl), 0, "健康道现在就能发 —— 这就是跳过它的依据")

  // 健康道立刻放行：一次 sleep 都不该发生（旧行为会先睡 60000）
  await pacer.wait(laneSsl)
  assert.equal(clock.naps.length, 0, "健康道不该产生任何等待")

  // 对照：真去打冷却道就得等满 60s —— 这正是轮转要跳过的代价
  await pacer.wait(laneOrcaterm)
  assert.equal(clock.naps.length, 1)
  assert.ok(clock.naps[0] >= 59_000, `冷却道应等约 60s，实际 ${clock.naps[0]}ms`)
})

test("②(b) loader：orcaterm 恒 429 / ssl 恒成功 → 第二次请求直接打 ssl，不等冷却", async () => {
  // minIntervalMs: 1 —— 让 pacer.wait() 真的被调用（闸没关），
  // 但只有冷却道才会睡 60000ms；健康道的桶是满的，wait() 立即返回。
  const send = makeSender({ minIntervalMs: 1 })

  const calls = mockFetch((url, init, i) =>
    i === 0
      ? new Response("Too busy", { status: 429, headers: { "retry-after": "7" } })
      : sseResponse(SSE_OK),
  )

  // 第一次：orcaterm 429 → 换到 ssl 成功（orcaterm 车道被罚 60s）
  const first = await send()
  assert.equal(first.status, 200)
  await first.text()
  assert.deepEqual(
    calls.map((c) => agentOfUrl(c.url)),
    ["orcaterm", "ssl"],
    "第一次应先在 orcaterm 撞墙、再换 ssl",
  )

  // 第二次：必须跳过仍在冷却的 orcaterm，直接打 ssl，且不能真的睡 60s
  const startedAt = Date.now()
  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("第二个请求被冷却道拖住了（>3s）")), 3000)
    timer.unref?.()
  })
  const second = await Promise.race([send(), timeout])
  const elapsedMs = Date.now() - startedAt

  assert.equal(second.status, 200)
  await second.text()
  assert.equal(calls.length, 3, "第二次只该打一条道（ssl），不该再去碰 orcaterm")
  assert.equal(agentOfUrl(calls[2].url), "ssl", "第二次请求必须首选健康道 ssl")
  assert.ok(elapsedMs < 2000, `第二次请求不该等冷却，实际 ${elapsedMs}ms`)
})

// ══ 3. 单字节 chunk 的 SSE 前缀不能被判成「纯文本」════════════════════════
//
// TCP 可能把 `data:` 拆成 `d` + `ata: …`。旧实现把 `d` 判成 text → 整条正常流被当错误正文，
// 返回 502。现在 headKind 对「可能是字段名开头但没写完」的片段判 undecided，peekBody 再读几字节。

test("③ headKind：'d' 是 undecided（不是 text），'data: …' 是 sse", () => {
  assert.equal(headKind("d"), "undecided")
  assert.equal(headKind("da"), "undecided")
  assert.equal(headKind("dat"), "undecided")
  assert.equal(headKind("e"), "undecided")
  assert.equal(headKind('data: {"content":"ok"}'), "sse")
  assert.equal(headKind("event: message"), "sse")
  // 真正的纯文本仍然是 text（别把 undecided 放宽成「什么都收」）
  assert.equal(headKind("Too busy"), "text")
})

test("③ loader：逐字节 chunk ['d', 'ata: {\"content\":\"ok\"}\\n\\n'] → 正常 200（不是 502）", async () => {
  const encoder = new TextEncoder()
  const parts = ["d", 'ata: {"content":"ok"}\n\n']

  mockFetch(() => {
    let at = 0
    const body = new ReadableStream({
      pull(controller) {
        if (at >= parts.length) {
          controller.close()
          return
        }
        controller.enqueue(encoder.encode(parts[at++]))
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  })

  const res = await makeSender()(BASIC_ARGS)

  assert.equal(res.status, 200, "正常 SSE 被拆成单字节 chunk 时不能降级成 502")
  const payload = await res.json()
  assert.equal(payload.choices[0].message.content, "ok")
})

// ══ 4. SSE 里的 JSON 错误帧必须先分类，不能被当成正文帧吞掉 ═══════════════
//
// 旧实现：`data: {"code":10050000,"message":"SESSION_EXPIRED"}` 被当正文帧跳过，
// 最后变成「有数据帧但没有正文」的 502，signIn 信号全丢（用户看不到「请重新登录」）。

test("④ collectCompletion：SSE 里的 SESSION_EXPIRED 帧 → 抛 statusCode=401 + signIn=expired", async () => {
  const body = frameText({ code: 10050000, message: "SESSION_EXPIRED" })

  await assert.rejects(
    () => collectCompletion(body),
    (err) => {
      assert.equal(err.statusCode, 401, "登录失效码必须归一成 401，不是 502")
      assert.equal(err.signIn, "expired", "必须带上 signIn=expired（宿主据此提示重新登录）")
      assert.equal(err.type, "authentication_error")
      return true
    },
  )
})

test("④ loader：SSE 里的 {\"code\":429,\"message\":\"busy\"} 帧 → 换道，最终归一成 429", async () => {
  const calls = mockFetch(() => sseResponse(frameText({ code: 429, message: "busy" })))

  const res = await makeSender()(BASIC_ARGS)

  assert.equal(res.status, 429, "SSE 里的限流帧必须归一成 429（宿主才会换号）")
  assert.equal(calls.length, AGENTS.length, "四条道都会被试过（每条的帧都是 429）")
  const payload = await res.json()
  assert.equal(payload.error.type, "rate_limit_error")
})

// ══ 5. fullContent 改写（abc → xyzw → xyzw!）══════════════════════════════
//
// 旧实现用「长度」当已发基准：abc 之后 state 变成 abcxyzw，再追加 xyzw! →
// abcxyzwxyzw!，最后整段发出去就是乱码。现在基准恒等于最新全文本身。

test("⑤ parseDelta：三次 fullContent 改写后 state.sentContent === 'xyzw!'", () => {
  const state = {}
  assert.deepEqual(parseDelta({ fullContent: "abc" }, state), { content: "abc" })
  assert.equal(state.sentContent, "abc")

  // 非前缀改写：整段重发（增量没有意义）
  assert.deepEqual(parseDelta({ fullContent: "xyzw" }, state), { content: "xyzw" })
  assert.equal(state.sentContent, "xyzw", "基准必须换成新全文，不能是 abcxyzw")

  // 继续追加：差值只有 "!"
  assert.deepEqual(parseDelta({ fullContent: "xyzw!" }, state), { content: "!" })
  assert.equal(state.sentContent, "xyzw!", "最终基准必须是 xyzw!，不是 abcxyzwxyzw!")
})

test("⑤ 最终正文是 'xyzw!'：流式不吐出损坏增量，非流式聚合精确等于 xyzw!", async () => {
  const body = frameText({ fullContent: "abc" }) + frameText({ fullContent: "xyzw" }) + frameText({ fullContent: "xyzw!" })

  // 非流式：聚合结果就是上游最终全文
  const done = await collectCompletion(body)
  assert.equal(done.choices[0].message.content, "xyzw!", "聚合正文必须精确等于 xyzw!")

  // 流式：逐帧增量拼起来。⚠ 流式协议没有「撤回」，改写时只能把新全文整段重发，
  // 所以客户端看到的拼接是 abc + xyzw + ! —— 这里钉的是「不出现损坏的增量」：
  //   · 没有把改写后的差值算成 "w"（旧 bug：slice(sent.length) 错位）；
  //   · 不出现 abcxyzwxyzw! 这种基准错乱造成的重复；
  //   · 最后一帧一定是收尾的 "!"，最终状态等于 xyzw!。
  const frames = []
  const stream = translateSse(body)
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let raw = ""
  for (;;) {
    const { done: finished, value } = await reader.read()
    if (finished) break
    raw += typeof value === "string" ? value : decoder.decode(value, { stream: true })
  }
  for (const block of raw.split("\n\n")) {
    const line = block.trim()
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    frames.push(JSON.parse(payload))
  }
  // 只取真正带正文的增量帧（收尾帧是 finish_reason: stop + 空 delta）
  const contents = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").filter((text) => text !== "")
  assert.equal(contents.at(-1), "!", "最后一个正文增量必须是收尾的 '!'")
  assert.ok(!contents.includes("w"), `不该出现错位切片 "w"，实际 ${JSON.stringify(contents)}`)
  const joined = contents.join("")
  assert.ok(joined.endsWith("xyzw!"), `流式拼接必须以 xyzw! 结尾，实际 ${JSON.stringify(joined)}`)
  assert.ok(!joined.includes("xyzwxyzw"), `不该出现重复拼接，实际 ${JSON.stringify(joined)}`)
  assert.ok(!joined.includes("abcxyzwxyzw"), `不该出现基准错乱，实际 ${JSON.stringify(joined)}`)
})

// ══ 6. 下游取消立刻取消上游 reader ═════════════════════════════════════════
//
// 旧实现只置 control.cancelled，而读循环正挂在 reader.read() 上：
// 上游不发下一块，read() 永不返回，finally 执行不到 → 连接一直挂着。

test("⑥ 下游 cancel：上游永不发数据也必须在取消时被 cancel（不等下一块）", async () => {
  let cancelCount = 0
  /** 永不 enqueue、永不 close 的上游：read() 会一直挂着 */
  const upstream = new ReadableStream({
    pull() {
      /* 什么都不做：模拟上游长时间不发数据 */
    },
    cancel() {
      cancelCount += 1
    },
  })

  const reader = translateSse(upstream).getReader()
  await reader.read() // 初始 role 帧：此时读循环已挂在上游的 read() 上

  await reader.cancel()

  // 给 cancel 的传播留一点时间（不追求精确的 10ms，只要求「已经发生」）
  for (let i = 0; i < 20 && cancelCount === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(cancelCount >= 1, "下游取消后上游 reader 必须被取消（否则连接泄漏）")
})

// ══ 7. 模型表的 api.id（宿主 0.1.5560 起读 api.id，漏了就把展示名当 wire id）══

test("⑦ staticModels：每个模型的 api.id === apiId，且都是 wire id（带命名空间）", () => {
  const models = staticModels()
  const keys = Object.keys(models)
  assert.ok(keys.length > 0, "没人登录时模型表也必须有内容")

  for (const [key, model] of Object.entries(models)) {
    assert.equal(model.id, key, `键必须是展示名（${key}）`)
    assert.ok(model.apiId, `${key} 缺 apiId`)
    assert.equal(model.api?.id, model.apiId, `${key} 的 api.id 必须等于 apiId（wire id）`)
    assert.match(model.apiId, /^(?:TokenHub|Hunyuan3)\//, `${key} 的 apiId 必须是带命名空间的 wire id`)
  }
})

test("⑦ config 钩子：用户带的 api.id 被保留并归一到 wire id", async () => {
  const cfg = {
    provider: {
      tokenhub: {
        models: {
          // 键是别名、api.id 也是别名 → 归一成展示名条目 + wire id
          glm: { api: { id: "glm" }, limit: { context: 1234 } },
          // 默认表外的手工条目 → 原样保留（不改成别的模型）
          "my-model": { api: { id: "Vendor/custom-1" } },
        },
      },
    },
  }

  await configHook()(cfg)
  const models = cfg.provider.tokenhub.models

  const glm = models["GLM-5.3 0.69x"]
  assert.ok(glm, "别名条目必须归一成展示名键")
  assert.equal(glm.apiId, "TokenHub/glm-5.3")
  assert.equal(glm.api.id, "TokenHub/glm-5.3", "api.id 必须是 wire id，不是别名")
  assert.equal(glm.limit.context, 1234, "用户改过的字段不能被默认值冲掉")

  const custom = models["my-model"]
  assert.ok(custom, "默认表外的条目必须保留")
  assert.equal(custom.api.id, "Vendor/custom-1", "用户带的 api.id 必须原样保留")
  assert.equal(custom.apiId, "Vendor/custom-1")
})

// ══ 8. rotationEnabled 的空白主名 / MAX_CONCURRENCY 的默认与上限 ══════════
//
// 两处都用「主名 trim 后非空才采用，否则回退旧名」的 envAlias 语义：
// 旧实现用 `??`，空白主名被当成有效值，老配置（ORCATERM_*）静默失效。

test("⑧ rotationEnabled：主名是空白时回退旧名 ORCATERM_AGENT_ROTATION", async () => {
  await withEnv({ TOKENHUB_AGENT_ROTATION: "   ", ORCATERM_AGENT_ROTATION: "0" }, () => {
    assert.equal(rotationEnabled(), false, "空白主名不能压制旧名")
  })

  await withEnv({ TOKENHUB_AGENT_ROTATION: "   ", ORCATERM_AGENT_ROTATION: "off" }, () => {
    assert.equal(rotationEnabled(), false)
  })

  // 主名非空时以主名为准
  await withEnv({ TOKENHUB_AGENT_ROTATION: "yes", ORCATERM_AGENT_ROTATION: "0" }, () => {
    assert.equal(rotationEnabled(), true)
  })

  // 两个都没设 → 默认开
  await withEnv({ TOKENHUB_AGENT_ROTATION: undefined, ORCATERM_AGENT_ROTATION: undefined }, () => {
    assert.equal(rotationEnabled(), true)
  })
})

/** MAX_CONCURRENCY 是模块加载期常量：改环境后必须带 cachebuster 重新 import 才能重算 */
let contextImportSeq = 0
async function freshContext() {
  contextImportSeq += 1
  return import(new URL(`../src/context.mjs?redteam=${contextImportSeq}`, import.meta.url).href)
}

test("⑧ MAX_CONCURRENCY：默认 1，显式 2..4 放开，超过 4 夹到 4，非法值回退 1", async () => {
  await withEnv({ TOKENHUB_MAX_CONCURRENCY: undefined, ORCATERM_MAX_CONCURRENCY: undefined }, async () => {
    assert.equal((await freshContext()).MAX_CONCURRENCY, 1, "默认必须是 1（上游并发会 ECONNRESET）")
  })

  for (const [value, expected] of [
    ["2", 2],
    ["4", 4],
    ["9", 4],
    ["100", 4],
    ["0", 1],
    ["-3", 1],
    ["abc", 1],
  ]) {
    await withEnv({ TOKENHUB_MAX_CONCURRENCY: value, ORCATERM_MAX_CONCURRENCY: undefined }, async () => {
      assert.equal((await freshContext()).MAX_CONCURRENCY, expected, `TOKENHUB_MAX_CONCURRENCY=${value}`)
    })
  }

  // 空白主名回退旧名（老配置照旧生效）
  await withEnv({ TOKENHUB_MAX_CONCURRENCY: "   ", ORCATERM_MAX_CONCURRENCY: "3" }, async () => {
    assert.equal((await freshContext()).MAX_CONCURRENCY, 3, "空白主名不能压制旧名")
  })
})

// 兜底：每个用例都必须打的是真实车道 URL（chatUrlFor 的 name= 决定换道）
test("⑧ 轮转打的 URL 就是 chatUrlFor(agent)（换道 = 换 name=，不是换 host）", () => {
  for (const agent of AGENTS) {
    const url = new URL(chatUrlFor(agent))
    assert.equal(url.searchParams.get("name"), agent)
    assert.equal(url.origin, new URL(chatUrlFor("orcaterm")).origin)
  }
})
