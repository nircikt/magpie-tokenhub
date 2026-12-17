// src/pacing.mjs —— 按账号（key）分时间轴的出站节奏闸
//
// 上游限流是 **账号级 10 次/滚动分钟**（2026-12-18 实测：4 条 agent 车道不增加容量），
// 打满回的是 HTTP 200 + `{"code":429}`。
//
// ⚠ 2026-11-30 改了模型：早先是「固定 6 秒间隔」，实测这会白白拖慢——
//   magpie 的 `provider test` 连测两次，第二次光等闸就 6 秒，叠加上游 3~18 秒的
//   抖动，直接撞上宿主 24 秒超时（表现为 `no answer in 24s` 或 ECONNRESET）。
//   而上游真实语义是「每滚动分钟 10 次」，不是「每 6 秒一次」：突发 10 次是允许的。
//   所以改成**令牌桶**：容量 = 一分钟的配额（默认 10），每 `minIntervalMs` 回 1 个。
//
// 三条设计要点：
//   · **按 key 分时间轴**。A 号在等令牌时 B 号立刻就能走；一个号被限流不该把所有号拖慢。
//   · **取令牌是同步的**。JS 单线程保证原子：同一 key 的并发调用方按调用顺序扣减，
//     不会一起醒来一起发。桶空了才异步等，等到就立刻扣。
//   · **`penalize(key)` 后该 key 冷却**（默认 60s）并把桶清零 —— 429 之后继续按配额发，
//     等于持续撞墙。
//
// 可注入 `now` 与 `sleep`：测试用假时钟 + 记录型 sleep，完全不联网、不真睡。

import { MIN_REQUEST_INTERVAL_MS } from "./context.mjs"

/** 没有 key 的调用方落在这个桶（=「没有账号信息的那几个调用点」）。 */
const DEFAULT_KEY = "*"

/**
 * @param {{
 *   minIntervalMs?: number,   // 回一个令牌的间隔（默认 6000 = 每分钟 10 个）
 *   capacity?: number,        // 桶容量，默认按 minIntervalMs 推出「一分钟的配额」
 *   penaltyMs?: number,       // penalize() 之后该 key 的冷却时长（默认 60s）
 *   now?: () => number,       // 时钟；测试注入假时钟
 *   sleep?: (ms: number) => Promise<void>  // 睡眠；测试注入记录型假函数（默认 setTimeout）
 * }} [options]
 * @returns {{ wait(key?: string): Promise<void>, penalize(key?: string): void, tokens(key?: string): number }}
 */
export function createPacer({
  minIntervalMs = MIN_REQUEST_INTERVAL_MS,
  capacity,
  penaltyMs = 60_000,
  now = Date.now,
  sleep,
} = {}) {
  // 负数 / 非数一律当 0（= 关闭该闸），别让一个坏配置把所有请求卡死
  const gap = Number.isFinite(minIntervalMs) && minIntervalMs > 0 ? minIntervalMs : 0
  const cap =
    Number.isFinite(capacity) && capacity > 0
      ? Math.floor(capacity)
      : gap > 0
        ? Math.max(1, Math.round(60_000 / gap))
        : 1
  const penalty = Number.isFinite(penaltyMs) && penaltyMs > 0 ? penaltyMs : 0
  const clock = typeof now === "function" ? now : Date.now
  const nap =
    typeof sleep === "function" ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /**
   * 可取消的睡眠：客户端 abort 时立刻醒来，别把车道和并发槽白占一分钟
   * （红队 rt-auth P1-3：pinned 车道冷却中 abort，请求仍睡满 60s）。
   */
  const abortError = () => {
    const err = new Error("aborted")
    err.name = "AbortError"
    return err
  }
  const napWith = (ms, signal) => {
    if (signal?.aborted) return Promise.reject(abortError())
    if (typeof signal?.addEventListener !== "function") return nap(ms)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener?.("abort", onAbort)
        resolve()
      }, ms)
      const onAbort = () => {
        clearTimeout(timer)
        reject(abortError())
      }
      signal.addEventListener("abort", onAbort, { once: true })
    })
  }

  /**
   * 滚动窗口长度：上游限流是「**滚动** 1 分钟 10 次」，不是「桶容量 10 + 每秒回填」。
   * 纯令牌桶在第一个滚动分钟里会放行 20 次（开闸 10 次突发 + 回填 10 次），正好是配额
   * 的两倍 —— 429 是必然而不是意外（红队 rt-auth P2-5 实测 0–60s 放行 20 次）。
   */
  const windowMs = 60_000

  /** key → { tokens, at, coolUntil, sent: 窗口内的放行时刻 } */
  const lanes = new Map()

  const laneOf = (key) => {
    const k = String(key ?? "").trim() || DEFAULT_KEY
    let lane = lanes.get(k)
    if (!lane) {
      lane = { tokens: cap, at: clock(), coolUntil: 0, sent: [] }
      // 长期挂机 + 大量账号会让这个 map 慢慢长；超过上限时只回收「满桶且不在冷却」的桶
      // （不能清空：那等于给所有账号发新预算，正在冷却的号会立刻被再打一次）
      if (lanes.size >= 128) {
        const t = clock()
        for (const [other, l] of lanes) {
          if (l.coolUntil <= t && l.tokens >= cap && (l.sent?.length ?? 0) === 0) {
            lanes.delete(other)
            break
          }
        }
      }
      lanes.set(k, lane)
    }
    return lane
  }

  /** 按流逝时间补令牌（不补过容量上限） */
  const refill = (lane) => {
    const t = clock()
    if (gap > 0 && t > lane.at) {
      lane.tokens = Math.min(cap, lane.tokens + (t - lane.at) / gap)
      lane.at = t
    }
    return t
  }

  /** 丢掉已经滑出窗口的放行记录 */
  const prune = (lane, t) => {
    if (!Array.isArray(lane.sent)) lane.sent = []
    while (lane.sent.length && lane.sent[0] <= t - windowMs) lane.sent.shift()
    return lane.sent
  }

  return {
    /**
     * 出网前 await：拿到一个令牌才放行。返回的 Promise 只表示「可以发了」。
     *
     * 扣减是**同步**完成的，所以同一 tick 里并发发起的 N 个请求会依次扣掉 N 个令牌，
     * 桶空之后的那些才需要等。
     */
    async wait(key, { signal } = {}) {
      if (gap === 0) return // 闸关掉：直接放行
      const lane = laneOf(key)
      const pause = (ms) => (signal ? napWith(ms, signal) : nap(ms))
      for (;;) {
        if (signal?.aborted) throw abortError()
        const t = refill(lane)
        prune(lane, t)
        if (t < lane.coolUntil) {
          await pause(lane.coolUntil - t)
          continue
        }
        // 滚动窗口已满：等最早那条记录滑出窗口（不是等一个令牌 —— 那会放行 20 次/分钟）
        if (lane.sent.length >= cap) {
          const wait = lane.sent[0] + windowMs - t
          if (wait > 0) {
            await pause(wait)
            continue
          }
          prune(lane, clock())
          continue
        }
        if (lane.tokens >= 1) {
          lane.tokens -= 1 // 同步扣，见上
          lane.sent.push(t)
          return
        }
        // 桶空：等下一个令牌到账（不足一个就按比例等）
        await pause(Math.ceil((1 - lane.tokens) * gap))
      }
    },

    /**
     * 429 回来之后调用：本 key 冷却一段时间，并把桶清零（已欠的额度不会累积成突发）。
     * `ms` 可传上游权威的 Retry-After：上游说 7 秒就别自己罚 60 秒
     * （红队 rt-auth P2-9：7 秒窗口被放大成 60 秒不可用）。
     */
    penalize(key, ms) {
      const lane = laneOf(key)
      const dur = Number.isFinite(ms) && ms > 0 ? ms : penalty
      const until = clock() + dur
      if (until > lane.coolUntil) lane.coolUntil = until
      lane.tokens = 0
      // 权威 Retry-After 同时代表「上游的滚动窗口已经翻篇」：不清 sent 的话，
      // 窗口里已有的 10 条记录会让冷却结束后继续睡到最早记录滑出（7s 变 53s）。
      lane.sent = []
      lane.at = clock()
    },

    /** 诊断用：当前还剩多少令牌（测试断言用） */
    tokens(key) {
      const lane = laneOf(key)
      refill(lane)
      return lane.tokens
    },

    /**
     * 这条车道还要等多久才能发（毫秒，0 = 现在就能发）。
     *
     * 为什么需要它：轮转外壳要在**发送之前**挑一条健康的道。旧实现每次都从默认道开始，
     * 而 `wait()` 会先睡满冷却（默认 60s）—— 于是「上一请求刚被限流的道」把下一请求
     * 拖住一分钟，尽管别的道立刻可用（red-protocol 实测：第 2 次请求 sleep 了 60000ms）。
     * 有了这个只读查询，轮转可以按「最早可用」排序并跳过冷却中的道，不必先睡。
     *
     * 纯查询：不扣令牌、不改状态（`refill` 只是按流逝时间补算，等价于读时结算）。
     */
    eligibleIn(key) {
      if (gap === 0 && penalty === 0) return 0
      const lane = laneOf(key)
      const t = refill(lane)
      const coolWait = t < lane.coolUntil ? lane.coolUntil - t : 0
      // 桶里不足一个令牌时，补满一个还需要 (1 - tokens) * gap
      const tokenWait = lane.tokens >= 1 ? 0 : Math.ceil((1 - lane.tokens) * gap)
      const sent = prune(lane, t)
      const windowWait = sent.length >= cap ? Math.max(0, sent[0] + windowMs - t) : 0
      return Math.max(0, coolWait, tokenWait, windowWait)
    },

    /** 这条道是否正处在 429 冷却里（诊断 / 轮转跳过用） */
    cooling(key) {
      if (penalty === 0) return false
      const lane = laneOf(key)
      return refill(lane) < lane.coolUntil
    },

    /** 从持久化状态恢复账号冷却（重启后不立刻再撞 429）。 */
    setCooldown(key, until) {
      const at = Number(until)
      if (!Number.isFinite(at)) return
      const lane = laneOf(key)
      const t = clock()
      if (at <= t) return
      if (at > lane.coolUntil) lane.coolUntil = at
      lane.tokens = 0
      lane.at = t
    },
  }
}
