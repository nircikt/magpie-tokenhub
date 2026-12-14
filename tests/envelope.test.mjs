// tests/envelope.test.mjs —— 上游 ACP 动作信封的剥离
//
// 实测形态（kimi-k3 看图时）：
//   content 增量先把正文吐完，末尾再挂一个 {"action":"completion",…,"taskCompletion":"…"}
//   原样透给 OpenAI 客户端 = 用户看到带花括号的 JSON。
import assert from "node:assert/strict"
import { test } from "node:test"

import { isActionEnvelope, parseAnswerEnvelope, stripAnswerEnvelope, stripTrailingEnvelope, translateSse, unwrapAnswer } from "../src/wire.mjs"

const ENV_OBJ = (text) => `{"action":"completion","ph_1":"--","taskCompletion":${JSON.stringify(text)}}`

/** 直接读 ReadableStream（Response 会要求字节块，我们这里流的是字符串） */
async function readAll(stream) {
  const reader = stream.getReader()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += value
  }
  return out
}

test("isActionEnvelope：认 action（大小写都认），不认普通对象", () => {
  assert.equal(isActionEnvelope({ action: "completion" }), true)
  assert.equal(isActionEnvelope({ Action: "review" }), true)
  assert.equal(isActionEnvelope({ foo: "bar" }), false)
  assert.equal(isActionEnvelope([]), false)
  assert.equal(isActionEnvelope(null), false)
})

test("unwrapAnswer：整段是信封 → 取出 taskCompletion", () => {
  assert.equal(unwrapAnswer(ENV_OBJ("ORCA 42")), "ORCA 42")
  assert.equal(unwrapAnswer(`\`\`\`json\n${ENV_OBJ("ORCA 42")}\n\`\`\``), "ORCA 42")
  assert.equal(unwrapAnswer('{"Action":"completion","TaskCompletion":"n"}'), "n")
})

test("unwrapAnswer：不是信封就原样返回（模型自己写的花括号不能动）", () => {
  const prose = '{"name":"x"} 这是 JSON 示例'
  assert.equal(unwrapAnswer(prose), prose)
  assert.equal(unwrapAnswer("纯文本回答"), "纯文本回答")
})

test("stripTrailingEnvelope：正文 + 尾部信封 → 只留正文", () => {
  assert.equal(stripTrailingEnvelope(`ORCA 42${ENV_OBJ("ORCA 42")}`), "ORCA 42")
  assert.equal(stripTrailingEnvelope(`答案在这\n\`\`\`json\n${ENV_OBJ("x")}\n\`\`\``), "答案在这")
})

test("stripTrailingEnvelope：只有信封没有正文 → 不动（交给 unwrapAnswer）", () => {
  const only = ENV_OBJ("ORCA 42")
  assert.equal(stripTrailingEnvelope(only), only)
})

test("stripAnswerEnvelope：两条路都能走通", () => {
  assert.equal(stripAnswerEnvelope(ENV_OBJ("A")), "A")
  assert.equal(stripAnswerEnvelope(`B${ENV_OBJ("B")}`), "B")
  assert.equal(stripAnswerEnvelope("C"), "C")
})

/** 把若干 SSE 帧拼成一个 Response，模拟上游 */
function sseResponse(frames) {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n"
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("流式：正文后面的信封不会流给客户端（收尾时被砍掉）", async () => {
  const frames = [
    { content: "ORCA " },
    { content: "42" },
    { content: ENV_OBJ("ORCA 42") },
  ]
  const stream = translateSse(sseResponse(frames), { model: "kimi-k3" })
  const text = await readAll(stream)
  const chunks = text
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => {
      try {
        return JSON.parse(l.slice(6))?.choices?.[0]?.delta?.content ?? ""
      } catch {
        return ""
      }
    })
    .join("")
  assert.equal(chunks, "ORCA 42")
  assert.ok(!chunks.includes("taskCompletion"), "信封不能出现在流里")
})

test("流式：正文很短（少于保留窗口）也能完整发出去", async () => {
  const stream = translateSse(sseResponse([{ content: "hi" }]), { model: "kimi-k3" })
  const text = await readAll(stream)
  assert.ok(text.includes('"hi"'), "短回答不能因为保留窗口而丢字")
})

test("流式：围栏包着的信封也不会漏出来（模型爱把 JSON 当代码块写）", async () => {
  const frames = [
    { content: "```json\n" },
    { content: ENV_OBJ("ORCA 42") },
    { content: "\n```" },
  ]
  const out = await readAll(translateSse(sseResponse(frames), { model: "kimi-k3" }))
  const text = out
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => {
      try {
        return JSON.parse(l.slice(6))?.choices?.[0]?.delta?.content ?? ""
      } catch {
        return ""
      }
    })
    .join("")
  assert.equal(text, "ORCA 42", "围栏和信封都不能出现在输出里")
})

// ── 2026-12-06 实测回归：ask 信封（任务型请求的反问）────────────────────────
//
// 上游对任务型 prompt 回的是 `{"action":"ask","question":…,"options":[…]}`，
// **没有 taskCompletion**。旧版 unwrapAnswer 只认 taskCompletion → 返回原始 JSON，
// 客户端看到一坨花括号然后 finish_reason:stop，表现就是「回一句就自动结束」。

const ASK_OBJ = {
  action: "ask",
  thinking: "用户需要查看磁盘，先确认目标服务器。",
  question: "需要查看哪台服务器的磁盘使用情况？",
  options: ["列出我的服务器连接", "我有服务器 IP 或名称直接搜索"],
}

test("parseAnswerEnvelope：completion 取 taskCompletion，thinking 归 reasoning", () => {
  const r = parseAnswerEnvelope(ENV_OBJ("答案"))
  assert.equal(r.action, "completion")
  assert.equal(r.text, "答案")
  assert.equal(parseAnswerEnvelope("纯文本"), null)
  assert.equal(parseAnswerEnvelope('{"foo":1}'), null)
})

test("parseAnswerEnvelope：ask 信封拼出 question + options（不再吐 JSON）", () => {
  const r = parseAnswerEnvelope(JSON.stringify(ASK_OBJ))
  assert.equal(r.action, "ask")
  assert.match(r.text, /需要查看哪台服务器的磁盘使用情况？/)
  assert.match(r.text, /1\. 列出我的服务器连接/)
  assert.match(r.text, /2\. 我有服务器 IP 或名称直接搜索/)
  assert.equal(r.text.includes("action"), false, "正文里不能残留信封字段名")
  assert.match(r.reasoning, /先确认目标服务器/)
})

test("unwrapAnswer：ask 信封 → 可读反问（不是原始 JSON）", () => {
  const out = unwrapAnswer(JSON.stringify(ASK_OBJ))
  assert.ok(out.includes("需要查看哪台服务器"), "必须取出 question")
  assert.equal(out.trim().startsWith("{"), false, "不能是原始 JSON")
})

test("流式：ask 信封不会把 JSON 流给客户端，输出的是反问正文 + reasoning", async () => {
  const raw = JSON.stringify(ASK_OBJ)
  const frames = [{ content: raw.slice(0, 40) }, { content: raw.slice(40) }]
  const out = await readAll(translateSse(sseResponse(frames), { model: "deepseek-v4-flash" }))
  const parsed = out
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => {
      try {
        return JSON.parse(l.slice(6))?.choices?.[0]?.delta ?? {}
      } catch {
        return {}
      }
    })
  const content = parsed.map((d) => d.content ?? "").join("")
  const reasoning = parsed.map((d) => d.reasoning_content ?? "").join("")
  assert.ok(content.includes("需要查看哪台服务器"), "反问要作为正文发出")
  assert.equal(content.includes('"action"'), false, "信封字段名不能出现在正文里")
  assert.match(reasoning, /先确认目标服务器/, "thinking 要走 reasoning_content")
})
