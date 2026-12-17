// src/options.mjs —— 运行时插件选项
//
// ⚠ Magpie 的 `magpie.options` 是**编辑器示例值**，不是运行时默认值；真正生效的是
//   `authHooks(input, options)` 里的 `options`（用户保存后的 `magpie plugin options`）。
//   所以这里只规范化运行时 options，缺省值仍由 env / 常量兜底。

import { AGENTS, DEFAULT_AGENT, MAX_CONCURRENCY } from "./context.mjs"

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

export function normalizeOptions(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const mode = String(src.sessionMode ?? "").trim().toLowerCase()
  const lane = String(src.lane ?? "").trim().toLowerCase()
  const transport = String(src.transportPrefer ?? "").trim().toLowerCase()
  const remote = src.remoteImages
  return {
    sessionMode: mode === "reuse" ? "reuse" : "fresh",
    maxConcurrency: clampInt(src.maxConcurrency, 1, 8, MAX_CONCURRENCY),
    // 默认开启，但只对支持视觉的模型；显式 false/0/"0"/"off" 关闭。
    remoteImages: !(remote === false || remote === 0 || remote === "0" || remote === "off" || remote === "false"),
    lane: AGENTS.includes(lane) ? lane : DEFAULT_AGENT,
    transportPrefer: transport === "direct" || transport === "proxy" ? transport : "",
    maxPreSendWaitMs: clampInt(src.maxPreSendWaitMs, 1000, 60000, 12_000),
  }
}
