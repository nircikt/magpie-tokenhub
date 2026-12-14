// src/tools.mjs —— 四个**只读**诊断工具（ magpie tool 钩子形状，见 contract.md §3.5 / §P5 ）
//
// tool 字段挂在插件工厂返回值上，与 config / auth / provider 并列；入口仍然只有一个工厂。
// 宿主限时 55s；这里四个工具全部同步或近同步完成，且**绝不把异常抛给宿主**：
// 最外层 try/catch 兜底成 { ok:false, error }。
//
// 凭据铁律：tokenhub_status 只报告环境变量「有没有 / 多长」，绝不输出任何值；
// tokenhub_agents 输出 chatUrlFor 时抹掉查询串（csrfCode 是凭据派生物）。

import {
  AGENTS,
  DEFAULT_AGENT,
  MIN_REQUEST_INTERVAL_MS,
  VISION_MODEL_IDS,
  modelSpecs,
  chatUrlFor,
} from "./context.mjs"
import { rotationEnabled, envAny } from "./hooks/loader.mjs"
import { usageHook } from "./hooks/usage.mjs"

const EMPTY_ARGS = {
  type: "object",
  properties: {},
  additionalProperties: false,
}

/** `URL` 查询串抹除：只保留 pathname 之前的部分，绝不外泄 csrfCode 等凭据派生参数。 */
function safeUrl(url) {
  const text = String(url ?? "")
  try {
    const u = new URL(text)
    return `${u.origin}${u.pathname}`
  } catch {
    return text.split("?")[0]
  }
}

/** 环境变量报告：只写有无与长度，值本身一个字节都不进返回值。 */
function envReport(primary, legacy) {
  const raw = envAny(primary, legacy)
  if (raw === undefined || String(raw).trim() === "") return { set: false, length: 0 }
  return { set: true, length: String(raw).length }
}

/** 与 loader.resolveMinInterval 同一优先级：options → TOKENHUB_ → ORCATERM_ → 默认。 */
function resolveMinInterval(options = {}) {
  const raw = options?.minIntervalMs
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return n
  }
  const fromEnv = (name) => {
    const raw = String(process.env[name] ?? "").trim()
    if (!raw) return undefined
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  return fromEnv("TOKENHUB_MIN_INTERVAL_MS") ?? fromEnv("ORCATERM_MIN_INTERVAL_MS") ?? MIN_REQUEST_INTERVAL_MS
}

function mergedOptions(input, options) {
  return { ...(options || {}), ...(input?.options || {}), ...(input?.magpie?.options || {}) }
}

/** 工具执行器统一外壳：可 JSON 序列化、永不抛、永不接收 ctx.abort 之外的隐式状态。 */
function safeExecute(name, fn) {
  return async (_args, ctx = {}) => {
    try {
      if (ctx?.abort?.aborted) return { ok: false, error: "aborted", tool: name }
      return await fn(ctx)
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err), tool: name }
    }
  }
}

/**
 * tool 钩子工厂。
 *
 * 四个短名 key（宿主自动加前缀，别自己写全名）：
 *   tokenhub_models / tokenhub_agents / tokenhub_status / tokenhub_quota
 */
export function toolsHook(input, options) {
  const merged = mergedOptions(input, options)

  return {
    tokenhub_models: {
      description:
        "列出 TokenHub 当前可用的 9 个模型。返回 {ok, models:[{id,name,thinking,context,vision}], count}；id 是发往上游的 wire id，thinking 表示是否支持深度思考，context 是声明的上下文 token 数，vision 表示是否实测支持图片输入。",
      args: EMPTY_ARGS,
      execute: safeExecute("tokenhub_models", async () => ({
        ok: true,
        count: modelSpecs().length,
        models: modelSpecs().map((spec) => ({
          id: spec.id,
          name: spec.name,
          thinking: Boolean(spec.thinking),
          context: spec.context,
          vision: VISION_MODEL_IDS.has(spec.id),
        })),
      })),
    },

    tokenhub_agents: {
      description:
        "列出 TokenHub 四条产品线 agent（orcaterm/ssl/cvm/lighthouse）及默认 agent、429 换道开关与每条线的 chat URL。返回 {ok, agents, defaultAgent, rotationEnabled, urls}；urls 已抹掉查询串（csrfCode 是凭据派生物，不会输出）。多 agent 轮转只是限流换道，不是多份额度。",
      args: EMPTY_ARGS,
      execute: safeExecute("tokenhub_agents", async () => ({
        ok: true,
        agents: [...AGENTS],
        defaultAgent: DEFAULT_AGENT,
        rotationEnabled: rotationEnabled(),
        urls: Object.fromEntries(AGENTS.map((agent) => [agent, safeUrl(chatUrlFor(agent))])),
        note: "四条产品线共用一个 hunyuan_ai 额度池；换道只绕开 10 次/分/agent 的限流。",
      })),
    },

    tokenhub_status: {
      description:
        "查看 TokenHub 插件生效的非敏感运行状态：provider id、TOKENHUB_*/ORCATERM_* 环境变量的别名解析结果（只报告是否设置与字符长度，绝不输出凭据值）、最小请求间隔与最大并发数。返回 {ok, provider, env, minIntervalMs, maxConcurrency}。",
      args: EMPTY_ARGS,
      execute: safeExecute("tokenhub_status", async () => ({
        ok: true,
        provider: "tokenhub",
        env: {
          agent: envReport("AGENT", "AGENT"),
          contextTokens: envReport("CONTEXT_TOKENS", "CONTEXT_TOKENS"),
          trimChars: envReport("TRIM_CHARS", "TRIM_CHARS"),
          agentRotation: envReport("AGENT_ROTATION", "AGENT_ROTATION"),
          minIntervalMs: envReport("MIN_INTERVAL_MS", "MIN_INTERVAL_MS"),
          debugFile: envReport("DEBUG_FILE", "DEBUG_FILE"),
          toolsBridge: envReport("TOOLS_BRIDGE", "TOOLS_BRIDGE"),
        },
        minIntervalMs: resolveMinInterval(merged),
        maxConcurrency: 4,
      })),
    },

    tokenhub_quota: {
      description:
        "读取 TokenHub 的 hunyuan_ai（AI 问答）额度窗口：1000 次/月池、10 次/分/agent。返回 usage 钩子的 {windows:[...]}；未登录时返回 {ok:false,reason:'not_signed_in'}，不抛异常。",
      args: EMPTY_ARGS,
      execute: safeExecute("tokenhub_quota", async (ctx) => {
        const getAuth = ctx?.getAuth ?? input?.magpie?.account ?? input?.getAuth
        if (typeof getAuth !== "function") return { ok: false, reason: "not_signed_in" }
        const auth = await getAuth()
        if (!auth || typeof auth !== "object" || (!auth.access && !auth.key && !auth.refresh)) {
          return { ok: false, reason: "not_signed_in" }
        }
        const usage = await usageHook()(getAuth, { id: "tokenhub" }, { signal: ctx.abort })
        return { ok: true, feature: "hunyuan_ai", ...usage }
      }),
    },
  }
}
