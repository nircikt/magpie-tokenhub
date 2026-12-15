// src/context.mjs —— 静态事实层：常量 + 模型表 + 两种 models 形状
//
// 这里**不放任何网络代码**：只放「上游是什么」与「我们怎么称呼它」。
// 任何数值都来自实测或 SPEC，改之前先看 SPEC §1–§3；猜出来的值会静默走偏。
//
// ⚠ 一个文件里有两套 models 形状，它们**不能混**（HOOKS「十一之三」）：
//    · staticModels()    → config 钩子用，OpenCode `#quick` 形状：
//                          `modalities.input` 是**数组**，工具能力叫 `tool_call`（下划线）
//    · providerModels()  → provider.models 用，OpenCode `Model` 形状：
//                          `capabilities.input` 是**对象**，工具能力叫 `toolcall`（没下划线）
//    两个位置写混不会报错，只会让「能不能调工具 / 能不能收图」静默为假。

import { randomUUID } from "node:crypto"

export const PROVIDER = "tokenhub"

// 展示名 = magpie 卡片标题（也写进了 package.json 的 magpie.name，check.mjs 会比对）
export const PROVIDER_NAME = "TokenHub"

// magpie 内置 OpenAI SDK 的 id。留空 = 用 magpie 自带的兼容层，
// 不声明 `@ai-sdk/openai`：我们不上报 tokens，也不需要它帮忙拼 URL。
export const SDK = undefined

export const BASE_V1 = "https://lightai.cloud.tencent.com/assistant"

// ═══ agent（产品线）层 ═══════════════════════════════════════════════
//
// lightai 是腾讯多个产品线**共用**的后端；唯一区分它们的是 URL query 上的 `name=<agent>`。
// 额度池是账号级**单池**（`hunyuan_ai`，DescribeUserBillingStatus），但**限流是按 agent 各一条道**
// （10 次/分/agent，SPEC §3）—— 所以多 agent 的价值是「撞限流时立刻换道」，而不是多份额度。
//
// 每个 agent 都实测跑通过（出处见各产品线插件的 README「已知边界」/ CHANGELOG）：
//   · orcaterm  遨驰终端    —— 最完整的一条线（OAuth 续期 / cookie / usage / 宿主存活硬化都在这里验过）
//   · ssl       SSL 证书控制台
//   · cvm       云服务器 CVM
//   · lighthouse 轻量应用服务器
//
// 选择顺序 = AGENTS 数组顺序；默认取第一个（实测最久、回归用例最多）。
export const AGENTS = Object.freeze(["orcaterm", "ssl", "cvm", "lighthouse"])

/**
 * 环境变量别名：主名 trim 后非空才采用，否则回退旧名。
 * 空白主名不能压制旧名（`??` 会把 " " 当有效值，导致老配置静默失效）。
 */
function envAlias(primary, legacy) {
  const a = process.env[primary]
  if (a !== undefined && String(a).trim() !== "") return a
  return process.env[legacy]
}

/**
 * 默认 agent。可用 `TOKENHUB_AGENT` 覆盖成 AGENTS 里的任意一个（非法值回退默认）。
 */
export const DEFAULT_AGENT = (() => {
  const raw = String(envAlias("TOKENHUB_AGENT", "ORCATERM_AGENT") ?? "").trim().toLowerCase()
  return AGENTS.includes(raw) ? raw : AGENTS[0]
})()

/** agent → 完整对话 URL（`csrfCode=` 留空，cookie 链路由 loader 现算现填替换换）。 */
export const chatUrlFor = (agent) =>
  `${BASE_V1}/chat?name=${agent || DEFAULT_AGENT}&mode=0&csrfCode=&sseresume=true`

// ⚠ 参数一个都不能少：`csrfCode` 即使是空值也要带，`sseresume=true` 影响服务端会话恢复。
// 只写 name+mode 是残缺的形状（INTEGRATION §1.1，来自 ref-dsh-proxy 的实测）。
export const CHAT_URL = chatUrlFor(DEFAULT_AGENT)

/**
 * `<agent>/<modelId>` → `{ agent, id }`；没前缀时 agent 为空串（由调用方决定默认）。
 *
 * 必须防的坑：magpie 路由发过来的是 `<provider>/<modelId>`，即 `tokenhub/TokenHub/glm-5.3`。
 * 首段 `tokenhub` 是 provider 前缀，不是 agent；第二段 `TokenHub` 是**具名空间**。
 * 所以这里要求「首段命中 AGENTS」才算 agent 前缀 —— `TokenHub` / `Hunyuan3` 都不在 AGENTS 里，
 * 于是 `tokenhub/TokenHub/glm-5.3` 与 `TokenHub/glm-5.3` 一样返回 `{agent:"", id:原串}`，
 * 只有 `ssl/glm-5.3` / `cvm/TokenHub/glm-5.3` 这种才真的选到 agent。
 */
export function splitAgentModel(text) {
  const raw = typeof text === "string" ? text.trim() : ""
  if (!raw.includes("/")) return { agent: "", id: raw }
  const head = raw.slice(0, raw.indexOf("/")).toLowerCase()
  const rest = raw.slice(raw.indexOf("/") + 1)
  if (AGENTS.includes(head) && rest.trim()) return { agent: head, id: rest }
  return { agent: "", id: raw }
}

/** 模型 id → agent 名；没写前缀就用 `DEFAULT_AGENT`（未知 agent 同样回退默认，不猜）。 */
export function agentFor(modelId) {
  const { agent } = splitAgentModel(modelId)
  return AGENTS.includes(agent) ? agent : DEFAULT_AGENT
}

// 控制台侧的产品 API（额度 / OAuth 换票）。⚠ 它不接受任何多余 data 字段。
export const CAPI_URL = "https://api.orcaterm.cloud.tencent.com/cgi/api"

export const OAUTH_BASE = "https://orcaterm.com"
// OAuth 的 origin 与换票接口分开导出：`refresh` 要用它（2 小时到期，续期就是再调一次这个接口）
export const OAUTH_ORIGIN = "https://orcaterm.com"
export const OAUTH_ISSUE_URL = "https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken"

// 插件图标：64×64 PNG（腾讯蓝圆角底 + 白色 `>_`），316 字节。
//
// 为什么内联成 data URI：magpie 的图标字段只吃 data: 形式，插件不能靠相对路径读文件
// （打包进 plugins-src 后 cwd 不固定）。同样内容的 SVG 在 package.json 的 magpie.icon 里，
// 那个字段是给「已安装列表」用的；这里这份是 provider 卡片用的 PNG（≤1MB 限制）。
export const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMDAiIGhlaWdodD0iMTAwIiB2aWV3Qm94PSIwIDAgMTAwIDEwMCIgZmlsbD0ibm9uZSIgYXJpYS1sYWJlbD0iT3JjYVRlcm0iPgogIDxnIGZpbHRlcj0idXJsKCNmaWx0ZXIwX2lfOTkyNF8yNDk3NCkiPgogICAgPHBhdGggZD0iTTg2LjE2NjUgNTcuOTk5N0M3OC4xNjY1IDc1LjQ5OTcgNDguMTY2OCA3MC40OTk3IDMzLjE2NjggNjMuOTk5N0MyMC41NjEgNjYuMjUwNyAxNS4xNjY1IDcxLjk5OTcgMTUuMTY2NSA4MC45OTk3QzE1LjE2NjUgOTAuNDk5NyAyMS40MDI1IDk4LjM3NDkgMzAuNjY2NSA5OS40OTk3QzM5LjkzMDYgMTAwLjYyNCA1My4yNTYxIDk0LjAxODMgNjMuNjY2NSA4NS40OTk3QzcyLjY5OTIgNzguMTA0IDgzLjQ2NTMgNjcuOTA0MiA4Ni4xNjY1IDU3Ljk5OTdaIiBmaWxsPSJ1cmwoI3BhaW50MF9saW5lYXJfOTkyNF8yNDk3NCkiPjwvcGF0aD4KICA8L2c+CiAgPHBhdGggZD0iTTg1LjIwNzUgNjAuMjE2NUM4My41NzcxIDY0LjM4MzYgODAuNjQ1MyA2OC41NzM0IDc3LjEzNDMgNzIuNTUyNEM3Mi45ODY3IDc3LjI1MjggNjguMDQ3MSA4MS42NDM5IDYzLjUzNDcgODUuMzM4NUM1OC4zNDE3IDg5LjU4NzkgNTIuNDIzMSA5My4zNTgzIDQ2LjY1MTkgOTUuOTI1NEM0MC44NzYxIDk4LjQ5NDYgMzUuMjY5NyA5OS44NDgzIDMwLjY5MTkgOTkuMjkyNkMyMS41NDUzIDk4LjE4MjIgMTUuMzc0NSA5MC40MDc4IDE1LjM3NDUgODAuOTk5N0MxNS4zNzQ1IDc2LjU0NSAxNi43MDc3IDcyLjkxNTIgMTkuNTg0NSA3MC4xMTc4QzIyLjQ1OCA2Ny4zMjM2IDI2Ljg5MyA2NS4zMzkxIDMzLjE0MjEgNjQuMjE1NUM0MC42NjQgNjcuNDY0NyA1MS45MTIgNzAuMzMyOCA2Mi4yOTQ0IDcwLjIwNzdDNzEuODEzMSA3MC4wOTI5IDgwLjY2ODQgNjcuNDU3NiA4NS4yMDc1IDYwLjIxNjVaIiBzdHJva2U9InVybCgjcGFpbnQxX2xpbmVhcl85OTI0XzI0OTc0KSIgc3Ryb2tlLXdpZHRoPSIwLjQxNjY2NyI+PC9wYXRoPgogIDxwYXRoIGQ9Ik00Ni4yNjEyIDUuMzE4MjFDNTMuNzkyOSA5LjM0NDY5IDYyLjE0MTkgMTUuMTI5MyA3MC41Mjc4IDIyLjY1NTFDODguMDQ5NSAzOC4zNzk4IDg4LjkyNjEgNTEuMDMyMSA4NS45NzUxIDU3LjkxNzhDODMuMDE4MyA2NC44MTcxIDc1LjQwMTEgNjkuNDQwMyA2My43NDM3IDY5Ljc5MThDNTUuNDc5OCA3MC4wNDEgNDcuODU1MyA2OC41NDYgNDIuMjk1NCA2Ni45ODcyQzM5LjUxNjMgNjYuMjA4IDM3LjI1NDUgNjUuNDEyOSAzNS42ODggNjQuODEzM0MzNC45MDQ5IDY0LjUxMzYgMzQuMjk1MyA2NC4yNjI2IDMzLjg4MjMgNjQuMDg2OEMzMy44Njk4IDY0LjA4MTQgMzMuODU3NCA2NC4wNzU0IDMzLjg0NTIgNjQuMDcwMkMzMy45NjYxIDY0LjA0MzkgMzQuMTAzNCA2NC4wMTU3IDM0LjI1NTQgNjMuOTgxM0MzNC45MjYxIDYzLjgyOTMgMzUuODkwNSA2My41OTY1IDM3LjA2NTkgNjMuMjcxM0MzOS40MTYyIDYyLjYyMTEgNDIuNjEzMyA2MS42MDIzIDQ1Ljk5OTUgNjAuMTI4OEM1Mi43NjAyIDU3LjE4NjYgNjAuMzI2MyA1Mi40MDgzIDYzLjM1ODkgNDUuMDc5OUM2NS40ODU5IDM5LjkzOTUgNjQuNDYzNiAzMy4yNTA5IDYyLjE4NDEgMjcuMDY1M0M1OS45MDE5IDIwLjg3MjYgNTYuMzQwOSAxNS4xMzExIDUzLjMxOTggMTEuODU4MkM1MS4wMzA1IDkuMzc4MTYgNDguNzcyNCA3LjM3MTcyIDQ3LjA4NzQgNS45ODUyQzQ2Ljc5MzkgNS43NDM2NiA0Ni41MTczIDUuNTIxNDEgNDYuMjYxMiA1LjMxODIxWiIgZmlsbD0idXJsKCNwYWludDJfbGluZWFyXzk5MjRfMjQ5NzQpIiBzdHJva2U9InVybCgjcGFpbnQzX2xpbmVhcl85OTI0XzI0OTc0KSIgc3Ryb2tlLXdpZHRoPSIwLjQxNjY2NyI+PC9wYXRoPgogIDxnIGZpbHRlcj0idXJsKCNmaWx0ZXIxX2lfOTkyNF8yNDk3NCkiPgogICAgPHBhdGggZD0iTTU2LjE2NjUgNTRDNDkuMTcyMiA0MS41MTAxIDI5LjkxMjYgNDAuNzQ1NyAyMC42NjY2IDMxLjVDMTQuMzYzNiAyNS4xOTcxIDEzLjk2NTggMTYuNDAyNCAxNi42NjcgMTFDMTkuNTMxOSA1LjI3MDE2IDI1Ljg4MDIgMC45OTk5NjkgMzMuMDgzNSAwLjk5OTk2OUMzNS43ODQ3IDAuOTk5OTY5IDQxLjA4MzUgMS45OTk5NyA0NC4wODM1IDMuOTk5OTdDNTguMTY0OSAxMy4zODc2IDYyLjA2NTMgMjYuNzA1MyA2My42NjY1IDMyLjVDNjUuMjY3NyAzOC4yOTQ2IDY1LjE2NjUgNDcgNTYuMTY2NSA1NFoiIGZpbGw9InVybCgjcGFpbnQ0X2xpbmVhcl85OTI0XzI0OTc0KSI+PC9wYXRoPgogIDwvZz4KICA8cGF0aCBkPSJNMzMuMDgzNSAxLjIwNzk4QzM0LjQxMzUgMS4yMDc5OCAzNi4zOTY0IDEuNDU1MTcgMzguNDIxNCAxLjk1MjEyQzQwLjQ0ODIgMi40NDk1MyA0Mi40OTcxIDMuMTkzMDIgNDMuOTY4MyA0LjE3MzhDNTcuOTgzOCAxMy41MTc3IDYxLjg2NzEgMjYuNzcxNiA2My40NjUzIDMyLjU1NTZDNjUuMDM5NyAzOC4yNTM1IDY0Ljk1NDEgNDYuNzc5MiA1Ni4yMjUxIDUzLjY4NzVDNTIuNjYwOSA0Ny41MTExIDQ2LjEwNzYgNDQuMjE2IDM5LjM0MjMgNDEuMzQxOEMzNS45MTEzIDM5Ljg4NDEgMzIuNDMwNyAzOC41MzY0IDI5LjIyMjIgMzYuOTcyNkMyNi4wMTYxIDM1LjQxIDIzLjEwMTkgMzMuNjQwNCAyMC44MTQgMzEuMzUyNUMxNC41NzczIDI1LjExNTkgMTQuMTkwMSAxNi40MTg3IDE2Ljg1MyAxMS4wOTI3QzE5LjY4MzYgNS40MzE3MyAyNS45NjEyIDEuMjA3OTggMzMuMDgzNSAxLjIwNzk4WiIgc3Ryb2tlPSJ1cmwoI3BhaW50NV9saW5lYXJfOTkyNF8yNDk3NCkiIHN0cm9rZS13aWR0aD0iMC40MTY2NjciPjwvcGF0aD4KICA8ZGVmcz4KICAgIDxmaWx0ZXIgaWQ9ImZpbHRlcjBfaV85OTI0XzI0OTc0IiB4PSIxNS4xNjY1IiB5PSI1Ny45OTk3IiB3aWR0aD0iNzEiIGhlaWdodD0iNDMuNDI1OSIgZmlsdGVyVW5pdHM9InVzZXJTcGFjZU9uVXNlIiBjb2xvci1pbnRlcnBvbGF0aW9uLWZpbHRlcnM9InNSR0IiPgogICAgICA8ZmVGbG9vZCBmbG9vZC1vcGFjaXR5PSIwIiByZXN1bHQ9IkJhY2tncm91bmRJbWFnZUZpeCI+PC9mZUZsb29kPgogICAgICA8ZmVCbGVuZCBtb2RlPSJub3JtYWwiIGluPSJTb3VyY2VHcmFwaGljIiBpbjI9IkJhY2tncm91bmRJbWFnZUZpeCIgcmVzdWx0PSJzaGFwZSI+PC9mZUJsZW5kPgogICAgICA8ZmVDb2xvck1hdHJpeCBpbj0iU291cmNlQWxwaGEiIHR5cGU9Im1hdHJpeCIgdmFsdWVzPSIwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAxMjcgMCIgcmVzdWx0PSJoYXJkQWxwaGEiPjwvZmVDb2xvck1hdHJpeD4KICAgICAgPGZlT2Zmc2V0IGR5PSIxLjgwMDgzIj48L2ZlT2Zmc2V0PgogICAgICA8ZmVHYXVzc2lhbkJsdXIgc3RkRGV2aWF0aW9uPSIzLjYwMTY1Ij48L2ZlR2F1c3NpYW5CbHVyPgogICAgICA8ZmVDb21wb3NpdGUgaW4yPSJoYXJkQWxwaGEiIG9wZXJhdG9yPSJhcml0aG1ldGljIiBrMj0iLTEiIGszPSIxIj48L2ZlQ29tcG9zaXRlPgogICAgICA8ZmVDb2xvck1hdHJpeCB0eXBlPSJtYXRyaXgiIHZhbHVlcz0iMCAwIDAgMCAwLjEwOTgwNCAwIDAgMCAwIDAuMDk0MTE3NiAwIDAgMCAwIDAuMjM5MjE2IDAgMCAwIDAuMTIgMCI+PC9mZUNvbG9yTWF0cml4PgogICAgICA8ZmVCbGVuZCBtb2RlPSJub3JtYWwiIGluMj0ic2hhcGUiIHJlc3VsdD0iZWZmZWN0MV9pbm5lclNoYWRvd185OTI0XzI0OTc0Ij48L2ZlQmxlbmQ+CiAgICA8L2ZpbHRlcj4KICAgIDxmaWx0ZXIgaWQ9ImZpbHRlcjFfaV85OTI0XzI0OTc0IiB4PSIxMy4yODI3IiB5PSIwLjk5OTk2OSIgd2lkdGg9IjUxLjE3MTkiIGhlaWdodD0iNTMiIGZpbHRlclVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgY29sb3ItaW50ZXJwb2xhdGlvbi1maWx0ZXJzPSJzUkdCIj4KICAgICAgPGZlRmxvb2QgZmxvb2Qtb3BhY2l0eT0iMCIgcmVzdWx0PSJCYWNrZ3JvdW5kSW1hZ2VGaXgiPjwvZmVGbG9vZD4KICAgICAgPGZlQmxlbmQgbW9kZT0ibm9ybWFsIiBpbj0iU291cmNlR3JhcGhpYyIgaW4yPSJCYWNrZ3JvdW5kSW1hZ2VGaXgiIHJlc3VsdD0ic2hhcGUiPjwvZmVCbGVuZD4KICAgICAgPGZlQ29sb3JNYXRyaXggaW49IlNvdXJjZUFscGhhIiB0eXBlPSJtYXRyaXgiIHZhbHVlcz0iMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMTI3IDAiIHJlc3VsdD0iaGFyZEFscGhhIj48L2ZlQ29sb3JNYXRyaXg+CiAgICAgIDxmZU9mZnNldCBkeD0iLTEuODAwODMiPjwvZmVPZmZzZXQ+CiAgICAgIDxmZUdhdXNzaWFuQmx1ciBzdGREZXZpYXRpb249IjMuNjAxNjUiPjwvZmVHYXVzc2lhbkJsdXI+CiAgICAgIDxmZUNvbXBvc2l0ZSBpbjI9ImhhcmRBbHBoYSIgb3BlcmF0b3I9ImFyaXRobWV0aWMiIGsyPSItMSIgazM9IjEiPjwvZmVDb21wb3NpdGU+CiAgICAgIDxmZUNvbG9yTWF0cml4IHR5cGU9Im1hdHJpeCIgdmFsdWVzPSIwIDAgMCAwIDAuMDk0MTE3NiAwIDAgMCAwIDAuMTgwMzkyIDAgMCAwIDAgMC4xMjE1NjkgMCAwIDAgMC4xMiAwIj48L2ZlQ29sb3JNYXRyaXg+CiAgICAgIDxmZUJsZW5kIG1vZGU9Im5vcm1hbCIgaW4yPSJzaGFwZSIgcmVzdWx0PSJlZmZlY3QxX2lubmVyU2hhZG93Xzk5MjRfMjQ5NzQiPjwvZmVCbGVuZD4KICAgIDwvZmlsdGVyPgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJwYWludDBfbGluZWFyXzk5MjRfMjQ5NzQiIHgxPSIxLjYyNzg5IiB5MT0iMTA1Ljg3MSIgeDI9Ijg1LjI1NCIgeTI9IjU2LjAxMzkiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwLjA4MTE1NzIiIHN0b3AtY29sb3I9IiNGRUFFQ0IiPjwvc3RvcD4KICAgICAgPHN0b3Agb2Zmc2V0PSIwLjM1NTIwMiIgc3RvcC1jb2xvcj0iIzg4NzBGRiI+PC9zdG9wPgogICAgICA8c3RvcCBvZmZzZXQ9IjAuODU5Mzc1IiBzdG9wLWNvbG9yPSIjMUM3NEM3Ij48L3N0b3A+CiAgICA8L2xpbmVhckdyYWRpZW50PgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJwYWludDFfbGluZWFyXzk5MjRfMjQ5NzQiIHgxPSIxNS4xNjY1IiB5MT0iOTkuOTk5NyIgeDI9IjUwLjc1MjQiIHkyPSI1Ny45OTk3IiBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSI+CiAgICAgIDxzdG9wIHN0b3AtY29sb3I9IndoaXRlIiBzdG9wLW9wYWNpdHk9IjAuMzYiPjwvc3RvcD4KICAgICAgPHN0b3Agb2Zmc2V0PSIwLjYzODA5NCIgc3RvcC1jb2xvcj0id2hpdGUiIHN0b3Atb3BhY2l0eT0iMCI+PC9zdG9wPgogICAgPC9saW5lYXJHcmFkaWVudD4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0icGFpbnQyX2xpbmVhcl85OTI0XzI0OTc0IiB4MT0iODcuMTY2NSIgeTE9IjUwLjk5OTgiIHgyPSIzMy41MDkxIiB5Mj0iMTkuMjQ0IiBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSI+CiAgICAgIDxzdG9wIHN0b3AtY29sb3I9IiMxNzg0RUIiPjwvc3RvcD4KICAgICAgPHN0b3Agb2Zmc2V0PSIwLjIiIHN0b3AtY29sb3I9IiMzMzlDRkYiPjwvc3RvcD4KICAgICAgPHN0b3Agb2Zmc2V0PSIwLjY0NDQwNCIgc3RvcC1jb2xvcj0iIzMwRjdGRiI+PC9zdG9wPgogICAgPC9saW5lYXJHcmFkaWVudD4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0icGFpbnQzX2xpbmVhcl85OTI0XzI0OTc0IiB4MT0iODcuNTY4MiIgeTE9IjM3LjI3MDIiIHgyPSIzMy4yNDk1IiB5Mj0iMzcuMjcwMiIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgogICAgICA8c3RvcCBzdG9wLWNvbG9yPSJ3aGl0ZSIgc3RvcC1vcGFjaXR5PSIwLjM2Ij48L3N0b3A+CiAgICAgIDxzdG9wIG9mZnNldD0iMC4zNjQ5MTYiIHN0b3AtY29sb3I9IndoaXRlIiBzdG9wLW9wYWNpdHk9IjAiPjwvc3RvcD4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9InBhaW50NF9saW5lYXJfOTkyNF8yNDk3NCIgeDE9IjE0LjA3MjIiIHkxPSItNi42MzU2MyIgeDI9Ijc0LjI5MTQiIHkyPSI1Ny4xODYxIiBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSI+CiAgICAgIDxzdG9wIHN0b3AtY29sb3I9IiMzMEY3RkYiPjwvc3RvcD4KICAgICAgPHN0b3Agb2Zmc2V0PSIwLjI0IiBzdG9wLWNvbG9yPSIjMDBGRkJEIj48L3N0b3A+CiAgICAgIDxzdG9wIG9mZnNldD0iMC42NCIgc3RvcC1jb2xvcj0iIzNDQzc2QSI+PC9zdG9wPgogICAgICA8c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMzMkIyNUQiPjwvc3RvcD4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9InBhaW50NV9saW5lYXJfOTkyNF8yNDk3NCIgeDE9IjY0LjczODkiIHkxPSIyNy41IiB4Mj0iMTUuMTY2NSIgeTI9IjAuOTk5OTc0IiBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSI+CiAgICAgIDxzdG9wIG9mZnNldD0iMC4yNDA5MDYiIHN0b3AtY29sb3I9IndoaXRlIiBzdG9wLW9wYWNpdHk9IjAiPjwvc3RvcD4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSJ3aGl0ZSIgc3RvcC1vcGFjaXR5PSIwLjQ4Ij48L3N0b3A+CiAgICA8L2xpbmVhckdyYWRpZW50PgogIDwvZGVmcz4KPC9zdmc+"

// 上游没声明过默认模型，我们自己定一个最便宜的档；空 model 必须落到它，
// 绝不能把空字符串发给上游（会回 `LLM() is not loaded`）。
export const DEFAULT_MODEL = "TokenHub/deepseek-v4-flash"

/**
 * 实测确认「能收图」的模型（白名单）。
 *
 * 依据 ref-dsh-proxy/image-files.js 的实机结论：
 *   · DeepSeek-V4.1-Flash、Kimi-K3 收图后能正确读内容；
 *   · GLM-5.3 收到非空 `files` 直接 400（`rejected by an internal MaaS component`）；
 *   · Hy3 接受但没视觉，同一张图两次答不同结果。
 * 未实测的一律不进白名单 —— 声明 `attachment: true` 会让 magpie 把图丢过来，
 * 而模型读不了时用户只会看到「它答非所问」，比直接不支持更难查。
 */
export const VISION_MODEL_IDS = Object.freeze(
  new Set(["TokenHub/deepseek-v4.1-flash", "TokenHub/kimi-k3"]),
)

// 上游硬上限：超过就夹紧，不发上游（SPEC §3）
export const MAX_TOKENS_CAP = 8096

// 有效上下文：约 20 万字符。超阈值不是裁到刚好 200k，而是**裁到 100k**
// （一次裁到位，免得每个请求都触发一次裁剪）。
/**
 * 声明的上下文窗口（token）。默认用 SPEC 里的实测值（deepseek 128k / GLM 200k / Kimi·混元 256k）。
 *
 * ⚠ 为什么给一个覆盖开关：magpie 会按**这个声明值**拦请求 —— 会话历史超过就
 *   「请求超出其 N K 上下文 · 已跳过」，表现出来像模型不可用。而上游服务端实测能吃
 *   120 万字符（≈1M token 量级）的请求体，只是模型注意力在 ~20 万字符之后会漏读中间。
 *   所以这是「保守声明」与「能塞多少」之间的取舍，交给用户用环境变量决定。
 *
 *   TOKENHUB_CONTEXT_TOKENS=200000  → 所有模型统一声成 20 万 token
 *   不设                            → 用每个模型自己的实测值（推荐）
 */
export const CONTEXT_OVERRIDE = (() => {
  const n = Number(String(envAlias("TOKENHUB_CONTEXT_TOKENS", "ORCATERM_CONTEXT_TOKENS") ?? "").trim())
  return Number.isFinite(n) && n >= 8_000 ? Math.floor(n) : 0
})()

/** 声明给宿主看的上下文（token）：有覆盖用覆盖，否则用该模型的实测值（纯函数，便于测试） */
export function declaredContext(spec, override = CONTEXT_OVERRIDE) {
  return override || spec?.context || 0
}

/** 裁剪阈值（字符）也可覆盖：TOKENHUB_TRIM_CHARS。默认 20 万字符 —— 超过后模型开始漏读中间 */
export const TRIM_OVERRIDE = (() => {
  const n = Number(String(envAlias("TOKENHUB_TRIM_CHARS", "ORCATERM_TRIM_CHARS") ?? "").trim())
  return Number.isFinite(n) && n >= 20_000 ? Math.floor(n) : 0
})()

export const CONTEXT_CHARS_LIMIT = 200_000
export const TRIM_THRESHOLD_CHARS = TRIM_OVERRIDE || 200_000
export const TRIM_TARGET_CHARS = 100_000
// 「最近 8 轮」= transcript 里最近 8 条消息（上游把历史压成一行一轮的纯文本，
// 所以这里的「轮」就是一条消息，不是一问一答两条）
export const KEEP_RECENT_MESSAGES = 8

// 限流：10 次/分钟/账号 → 同账号相邻两次请求最小间隔 6000ms
export const MIN_REQUEST_INTERVAL_MS = 6000

/**
 * 同时允许几个请求在飞（宿主契约 auth.maxConcurrency 的唯一来源）。
 *
 * 默认 1，理由来自实测而不是保守：上游额度按账号共享、与官方桌面客户端共用一个池，
 * maxConcurrency=2 时实测并发中的那个请求 5 秒后被上游 ECONNRESET，改回 1 后连测 6 次全过。
 * 车道轮换（orcaterm/ssl/cvm/lighthouse）是**同一请求内顺序换道**，不靠并发，所以 1 不损失轮换收益。
 *
 * `TOKENHUB_MAX_CONCURRENCY=2..4` 可显式放开（四条车道各自的限流窗口互不占位时才有意义）；
 * 超过 4 没有意义（只有 4 条车道），clamp 到 [1, 4]。
 */
export const MAX_CONCURRENCY = (() => {
  const n = Number(String(envAlias("TOKENHUB_MAX_CONCURRENCY", "ORCATERM_MAX_CONCURRENCY") ?? "").trim())
  if (!Number.isFinite(n) || n < 1) return 1
  return Math.min(4, Math.floor(n))
})()

/**
 * 工具桥接档位（INTEGRATION §1.5）。
 *
 * 上游只认自己的原生工具名，客户端注册的自定义 function 一个都进不去；
 * 想让模型「调工具」只能映射到这五个原生名。三档：`off`（不桥接）/ `safe`（默认）/ `all`。
 *
 * ⚠ `all` 档要谨慎：`remote_read` / `remote_write` / `remote_grep` 作用于
 *   **OrcaTerm 连接的远端主机**，不是调用方本地磁盘。语义不等于同名客户端工具，
 *   所以默认只开 safe（Bash / WebFetch）。
 */
export const TOOLS_BRIDGE = Object.freeze({
  safe: Object.freeze({
    Bash: "execute_command",
    WebFetch: "fetch",
  }),
  all: Object.freeze({
    Bash: "execute_command",
    WebFetch: "fetch",
    Read: "remote_read",
    Write: "remote_write",
    Grep: "remote_grep",
  }),
})

/**
 * 模型表：**只有这 9 个能对外暴露**。
 *
 * 为什么 id 一定带命名空间：桌面客户端自己的表里 `newModelId`（发给上游）和
 * `modelName`（界面显示）是两个字段，wire id 形如 `TokenHub/glm-5.3`、`Hunyuan3/hy3`。
 * 裸 id 发给上游会被判 `LLM(glm-5.3) is not loaded`。
 *
 * 为什么旧 id（`qwen3` / `deepseek-reasoner` / `kimi-latest` / `hunyuan-turbos`）不进表：
 * 它们在端点上有应答，但在 OrcaTerm 自己的选择器里选不到 —— 调用它们等于绕过产品界面，
 * 有判定异常风险。故意不做成别名，让它们原样透传、由上游明确拒绝。
 */
const SPECS = Object.freeze([
  {
    id: "TokenHub/deepseek-v4-pro",
    name: "Deepseek-V4-Pro 0.51x",
    rate: 0.51,
    thinking: true,
    context: 128000,
    aliases: ["Deepseek-V4-Pro Free", "Deepseek-V4-Pro 0.51x", "deepseek-v4-pro", "deepseek"],
  },
  {
    id: "TokenHub/deepseek-v4-flash",
    name: "DeepSeek-V4-Flash",
    rate: 0,
    thinking: false,
    context: 128000,
    aliases: ["DeepSeek-V4-Flash Free", "deepseek-v4-flash", "deepseek-flash"],
  },
  {
    id: "TokenHub/deepseek-v4.1-flash",
    name: "DeepSeek-V4.1-Flash 0.11x",
    rate: 0.11,
    thinking: false,
    context: 128000,
    aliases: ["DeepSeek-V4.1-Flash", "DeepSeek-V4.1-Flash Free", "DeepSeek-V4.1-Flash 0.11x", "deepseek-v4.1-flash"],
  },
  {
    id: "TokenHub/glm-5.3",
    name: "GLM-5.3 0.69x",
    rate: 0.69,
    thinking: true,
    context: 200000,
    aliases: ["GLM-5.3 Free", "GLM-5.3 0.69x", "glm-5.3", "glm"],
  },
  {
    id: "TokenHub/glm-5.3-flash",
    name: "GLM-5.3-Flash 0.08x",
    rate: 0.08,
    thinking: false,
    context: 200000,
    aliases: ["GLM-5.3-Flash", "GLM-5.3-Flash Free", "GLM-5.3-Flash 0.08x", "glm-5.3-flash"],
  },
  {
    id: "TokenHub/glm-5.2",
    name: "GLM-5.2 0.79x",
    rate: 0.79,
    thinking: false,
    context: 200000,
    aliases: ["GLM-5.2 Free", "GLM-5.2 0.79x", "glm-5.2"],
  },
  {
    id: "TokenHub/kimi-k3",
    name: "Kimi-K3 1.62x",
    rate: 1.62,
    thinking: false,
    context: 256000,
    aliases: ["Kimi-K3 Free", "Kimi-K3 1.62x", "kimi-k3", "kimi", "moonshot"],
  },
  {
    id: "Hunyuan3/hy3",
    name: "Hy3",
    rate: 0,
    thinking: true,
    context: 256000,
    aliases: ["Hy3 Free", "hy3", "hunyuan"],
  },
  {
    id: "Hunyuan3/hy4-preview",
    name: "Hy4-preview 0.29x",
    rate: 0.29,
    thinking: true,
    context: 256000,
    aliases: ["Hy4-preview Free", "Hy4-preview 0.29x", "hy4-preview", "hy4"],
  },
])

/**
 * 别名 → wire id。键一律小写。
 *
 * 建表时就查重：两个条目抢同一个别名（比如同时写 `glm`）会静默把其中一个变成不可达，
 * 这种错在运行期看只会像「某个模型忽然换了脑子」，所以在这里直接炸。
 */
const ALIAS_TO_ID = (() => {
  const map = new Map()
  for (const spec of SPECS) {
    for (const key of [spec.id, spec.name, ...spec.aliases]) {
      const k = String(key).trim().toLowerCase()
      if (!k) continue
      const prev = map.get(k)
      if (prev && prev !== spec.id) {
        throw new Error(`[tokenhub] 模型别名冲突：${key} 同时指向 ${prev} 与 ${spec.id}`)
      }
      map.set(k, spec.id)
    }
  }
  return map
})()

const NAME_BY_ID = new Map(SPECS.map((s) => [s.id, s.name]))

/** 模型表（只读快照）。返回浅拷贝 + 别名数组拷贝，调用方改它不影响这里的真表。 */
export function modelSpecs() {
  return SPECS.map((s) => ({
    id: s.id,
    name: s.name,
    rate: s.rate,
    thinking: s.thinking,
    context: s.context,
    aliases: [...s.aliases],
  }))
}

function asText(v) {
  if (typeof v === "string") return v
  if (v == null) return ""
  return String(v)
}

/**
 * 别名 / 展示名 / 裸 id / wire id → wire id；未知原样返回。
 *
 * 认这些写法：`TokenHub/glm-5.3`（wire）、`glm-5.3`（裸 id）、`GLM-5.3`（展示名）、
 * `glm`（厂商别名）、`orcaterm/TokenHub/glm-5.3`（带 provider 前缀，magpie 路由里会这么写）。
 *
 * 空值 → DEFAULT_MODEL：空 model 发上游必回 `LLM() is not loaded`，宁可给它个能跑的。
 */
export function canonicalModelId(v) {
  const raw = asText(v)
  const key = raw.trim()
  if (!key) return DEFAULT_MODEL
  const hit = ALIAS_TO_ID.get(key.toLowerCase())
  if (hit) return hit
  // 带 provider 前缀时只剩最后一段：wire id 的具名空间段（TokenHub/Hunyuan3）必须保留，
  // 而这里比对的「最后一段」都是唯一的裸 id，所以不会串到别的模型上。
  const slash = key.lastIndexOf("/")
  if (slash >= 0) {
    const tail = key.slice(slash + 1).trim()
    const tailHit = tail ? ALIAS_TO_ID.get(tail.toLowerCase()) : undefined
    if (tailHit) return tailHit
  }
  // 未知：原样返回，让上游给出它自己的 `LLM(x) is not loaded`，而不是我们悄悄换一个模型跑
  return raw
}

/** wire id → 展示名；未知原样返回（先归一，所以传别名也能反查到展示名）。 */
export function displayModelId(v) {
  const raw = asText(v)
  const id = canonicalModelId(raw)
  return NAME_BY_ID.get(id) ?? raw
}

/**
 * config 钩子用的静态模型表 —— **没人登录时也必须有内容**（铁律 1）。
 *
 * 形状要点（OpenCode `#quick`）：
 *   · 能力写在 `modalities` 里，`input` / `output` 是**数组**
 *   · 工具能力叫 `tool_call`（有下划线）
 *   · 收图能力是模型级 `attachment: boolean`
 *   · `apiId` = 真正的 wire id；`id` / 键名 = 展示名（卡片上看到的就是它在跑什么）
 */
export function staticModels() {
  /** @type {Record<string, object>} */
  const out = {}
  for (const spec of SPECS) {
    const vision = VISION_MODEL_IDS.has(spec.id)
    out[spec.name] = {
      id: spec.name,
      apiId: spec.id,
      // 0.1.5560 起 config 形状也认 `api.id`：漏了它 magpie 会把展示名当 wire id 发上游。
      api: { id: spec.id, url: BASE_V1 },
      name: spec.name,
      // 只有实测确认能收图的模型才声明 attachment：
      //   · 能收：DeepSeek-V4.1-Flash、Kimi-K3（ref-dsh-proxy 实测出字且答对）
      //   · 收不了：GLM-5.3（非空 files 直接 400 `rejected by an internal MaaS component`）、
      //     Hy3（收下但没视觉，同一张图答出不同结果）
      //   未验证的一律 false —— 声明 true 会让 magpie 把图丢过来而我们只能静默丢掉。
      attachment: vision,
      modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
      tool_call: false,
      reasoning: spec.thinking,
      // output 用上游硬上限：声明 32000 会让客户端以为可以要更多，实际会被夹到 8096
      limit: { context: declaredContext(spec), output: MAX_TOKENS_CAP },
    }
  }
  return out
}

/**
 * provider.models 钩子返回的形状 —— **OpenCode `Model` 形状**，和 staticModels() 不是一套：
 *   · 工具能力叫 `toolcall`（没下划线）
 *   · `capabilities.input` / `output` 是**对象**，五个模态键必须写全布尔值
 *     （只写 `text: true` = 对图片/音频/视频「没表态」，magpie 会去 models.dev 投票）
 *   · `api.id` 必须是 wire id：漏了它 magpie 会把展示名当下标当模型 id 发上游
 *
 * 本 provider 全部 `toolcall: false`：上游**不执行**客户端工具，只回 `action:"review"`，
 * 工具由客户端在本机跑（SPEC §3）。声明 true 会让客户端把工具调用发出去然后等不到结果。
 */
export function providerModels() {
  /** @type {Record<string, object>} */
  const out = {}
  for (const spec of SPECS) {
    const vision = VISION_MODEL_IDS.has(spec.id)
    out[spec.name] = {
      id: spec.name,
      name: spec.name,
      api: {
        id: spec.id,
        url: BASE_V1,
        ...(SDK ? { npm: SDK } : {}),
      },
      status: "active",
      capabilities: {
        reasoning: spec.thinking,
        attachment: vision,
        toolcall: false,
        input: { text: true, image: vision, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
      },
      limit: { context: declaredContext(spec), output: MAX_TOKENS_CAP },
      // 倍率来自腾讯云开发者社区公开的模型倍率表（2026-12-15）。
      // 只有 0.00x 才是免费；未公开倍率的模型留空，不冒充免费。
      ...(spec.rate !== undefined ? { rate: spec.rate, rateWas: 0 } : {}),
      free: spec.rate === 0,
    }
  }
  return out
}

/**
 * 新的会话 id（上游要求 `cid-<uuid>-<agent>` 这个形状）。
 *
 * 每次请求一个新 cid 是**有意**的：会话不靠 id 串（历史写成 transcript），
 * 复用 cid 反而会让上游把两段无关的对话接到同一串上下文里。
 *
 * `agent` 必须进 id：上游用这个尾缀区分产品线。换 agent 时沿用上一条 cid，
 * 等于把两条产品线的对话接到同一个上下文里。
 */
export function newConversationId(agent = DEFAULT_AGENT) {
  const a = String(agent || "").trim().toLowerCase()
  return `cid-${randomUUID()}-${AGENTS.includes(a) ? a : DEFAULT_AGENT}`
}
