// tests/usage.test.mjs —— 额度钩子（纯单元，不联网）
//
// 守四条：
//   1. 有凭据时查询 DescribeUserBillingStatus，返回真实 hunyuan_ai 窗口
//   2. 请求任何一步失败都回退 text 窗口，不把异常抛给宿主
//   3. 未登录返回同一个说明窗口
//   4. parseBilling / billingHeaders / csrfCode 作为纯函数仍然正确

import { afterEach, test } from "node:test"
import { __setHttpFetchForTest } from "../src/net.mjs"
import assert from "node:assert/strict"

import { billingEndpoint, billingHeaders, csrfCode, parseBilling, usageHook, QUOTA_DISPLAY } from "../src/hooks/usage.mjs"
import { CAPI_URL, OAUTH_BASE } from "../src/context.mjs"

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  __setHttpFetchForTest(null)
})

/** 造一份 BillingStatus 响应 */
function billingResponse(stats, extra = {}) {
  return { data: { Response: { usageStats: stats, ...extra } } }
}

const COOKIE_CREDS = {
  type: "success",
  access: "uin=o1234567890; skey=AbCdEf123456",
  refresh: "uin=o1234567890; skey=AbCdEf123456",
  expires: 0,
  accountId: "控制台号",
  uid: "o1234567890",
  metadata: { kind: "cookie", uin: "o1234567890", skey: "AbCdEf123456" },
}

const OAUTH_CREDS = {
  type: "success",
  access: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  refresh: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  expires: 0,
  accountId: "扫码号",
  uid: "openid-1",
  metadata: { kind: "oauth", openid: "openid-1" },
}

// ── 钩子契约 ───────────────────────────────────────────────────────────────

test("usageHook：查不到时返回 { windows: [...] } 的 text 窗口，display 说明倍率计费", async () => {
  const report = await usageHook()(null)
  assert.deepEqual(Object.keys(report), ["windows"], "必须是 { windows: [...] } 形状（裸数组会被当成没配额度）")
  const windows = report.windows
  assert.equal(windows.length, 2, "额度窗 + 额度延迟说明")
  const w = windows.find((x) => x.name === "AI 问答")
  assert.equal(w.display, QUOTA_DISPLAY)
  assert.match(w.display, /倍率/)
  assert.equal(w.name, "AI 问答")
  // aside: true = 纯文字窗格；没有 limit / unit —— 有就会渲染成「x / y」的数字进度条
  assert.equal(w.aside, true)
  assert.equal(w.limit, undefined)
  assert.equal(w.unit, undefined)
  assert.ok(windows.some((x) => x.name === "额度说明" && /延迟/.test(x.display)))
})

test("usageHook：有凭据时返回真实 hunyuan_ai 额度窗口", async () => {
  const seen = []
  const report = await usageHook({
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      return new Response(
        JSON.stringify(billingResponse([{ feature: "hunyuan_ai", quotaLimit: "1000", quotaUsed: "230" }])),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    },
  })(COOKIE_CREDS)
  assert.equal(seen.length, 1, "有凭据才查询")
  assert.equal(seen[0].init.method, "POST")
  assert.deepEqual(report.windows[0], { name: "AI 问答", used: 230, remaining: 770, limit: 1000, unit: "次" })
})

test("usage：额度 ≥80% 时追加预警窗格", async () => {
  const report = await usageHook({
    fetchImpl: async () =>
      new Response(
        JSON.stringify(billingResponse([{ feature: "hunyuan_ai", quotaLimit: "1000", quotaUsed: "900" }])),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  })(COOKIE_CREDS)
  assert.ok(report.windows.some((w) => w.name === "额度预警" && /80%/.test(w.display)))
})

test("usageHook：请求抛错 / 读 body 抛错 / 非 200 都回退静态窗口", async () => {
  for (const fetchImpl of [
    async () => { throw new Error("socket hang up") },
    async () => ({ ok: true, text: async () => { throw new Error("read failed") } }),
    async () => new Response("{}", { status: 503 }),
  ]) {
    const report = await usageHook({ fetchImpl })(COOKIE_CREDS)
    assert.equal(report.windows[0].display, QUOTA_DISPLAY)
    assert.equal(report.windows[0].aside, true)
  }
})

test("usageHook：未登录 / 空参 / 非对象 → 同一个窗口（产品事实，不依赖账号）", async () => {
  const check = (report) => {
    assert.deepEqual(report.windows[0], { name: "AI 问答", display: QUOTA_DISPLAY, aside: true })
    assert.equal(report.windows[1].name, "额度说明")
  }
  check(await usageHook()(null))
  check(await usageHook()(undefined))
  check(await usageHook()({ type: "success" }))
  check(await usageHook()("nope"))
})

test("usageHook：入参是 getAuth() 函数也认", async () => {
  let called = 0
  const windows = await usageHook({
    fetchImpl: async () => new Response("{}", { status: 200 }),
  })(async () => {
    called += 1
    return COOKIE_CREDS
  })
  assert.equal(called, 1)
  assert.equal(windows.windows[0].display, QUOTA_DISPLAY)
})

test("usageHook：getAuth() 抛错也不影响（凭据来源与钩子解耦）", async () => {
  const report = await usageHook()(async () => {
    throw new Error("not signed in")
  })
  assert.equal(report.windows[0].display, QUOTA_DISPLAY)
})

// ── 上游契约的纯函数（描述 DescribeUserBillingStatus 的形状，恢复真实查询时的积木）──────

test("parseBilling：只取 hunyuan_ai，单位「次」", () => {
  const [w] = parseBilling(
    billingResponse([
      { feature: "session_share", quotaLimit: "999", quotaUsed: "1" },
      { feature: "hunyuan_ai", quotaLimit: "100", quotaUsed: "20" },
    ]),
  )
  assert.deepEqual(w, { name: "AI 问答", used: 20, remaining: 80, limit: 100, unit: "次" })
})

test("parseBilling：quotaLimit 不是有限数 → 不收（宁可空也不编上限）", () => {
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaLimit: "abc", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(null), [])
  assert.deepEqual(parseBilling({}), [])
})

test("parseBilling：没有 hunyuan_ai 这条 → 空数组（不拿别的 feature 充数）", () => {
  assert.deepEqual(parseBilling(billingResponse([{ feature: "session_share", quotaLimit: 10, quotaUsed: 3 }])), [])
})

test("parseBilling：用超了 remaining 也不为负", () => {
  const [window] = parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaLimit: 10, quotaUsed: 13 }]))
  assert.equal(window.used, 13)
  assert.equal(window.remaining, 0)
  assert.equal(window.unit, "次")
})

test("billingEndpoint/billingHeaders：链路决定域名与凭据位置", () => {
  const cookie = { kind: "cookie", token: "", uin: "o1", skey: "s1", p_uin: "", p_skey: "" }
  const oauth = { kind: "oauth", token: "tok", uin: "", skey: "", p_uin: "", p_skey: "" }

  assert.ok(billingEndpoint(cookie, 1).startsWith(CAPI_URL))
  assert.ok(billingEndpoint(cookie, 1).endsWith("&t=1"))
  assert.ok(billingEndpoint(oauth, 1).startsWith(`${OAUTH_BASE}/cgi/api`))
  assert.equal(billingHeaders(cookie, 1).cookie, "uin=o1; skey=s1")
  assert.equal(billingHeaders(oauth, 1).cookie, "ot_session=tok")
  assert.equal(billingHeaders(oauth, 1)["x-csrfcode"], undefined) // JWT 链路不需要 csrf
})

test("csrfCode：djb2 低 31 位（十进制字符串）", () => {
  assert.equal(csrfCode(""), "")
  assert.match(csrfCode("AbCdEf123456"), /^\d+$/)
  assert.equal(csrfCode("abc"), csrfCode("abc"))
})

test("usage：运行配置窗格展示 sessionMode / 并发 / 车道 / 远程图片", async () => {
  const hook = usageHook({
    sessionMode: "fresh",
    maxConcurrency: 2,
    lane: "ssl",
    remoteImages: false,
    fetchImpl: async () => {
      throw new Error("offline")
    },
  })
  const out = await hook(async () => null)
  const config = out.windows.find((w) => w.name === "运行配置")
  assert.ok(config, "必须有运行配置窗格")
  assert.match(config.display, /fresh/)
  assert.match(config.display, /并发 2/)
  assert.match(config.display, /ssl/)
  assert.match(config.display, /远程图片 off/)
  assert.equal(config.aside, true)
})
