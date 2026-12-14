// 腾讯云 TokenHub（lightai 共用后端）的 magpie provider 插件
//
// 这个文件只做**装配**：钩子实现全在 src/ 里。改哪一块就去看哪个文件。
//
//   ① config          src/hooks/config.mjs    声明 provider + 静态模型表（只补缺，不覆盖用户配置）
//   ② auth.methods    src/hooks/methods.mjs   微信扫码 / 控制台 cookie / 本机导入
//   ③ auth.refresh    src/hooks/refresh.mjs   OAuth 续期（合并语义）
//   ④ auth.loader     src/hooks/loader.mjs    请求翻译 + SSE 翻译 + 错误分流 + 按 agent 节流换道
//   ⑤ auth.usage      src/hooks/usage.mjs     hunyuan_ai 额度（1000 次/月池，10 次/分/agent）
//   ⑥ provider.models src/hooks/models.mjs    静态注册表（上游没有模型接口）
//   ⑦ tool            src/tools.mjs           四个只读诊断工具（models/agents/status/quota）
//
// ═══ 三条铁律 ═══════════════════════════════════════════════════════
//   1. config.models 必须有内容 —— 未登录也要有，否则显示 "0 models"
//   2. 登录方法立刻返回 —— 等用户放在回调里
//   3. refresh 返回的是**合并**语义 —— 只给新字段会覆盖旧的
//
// ═══ 多 agent 轮转的真实含义 ═════════════════════════════════════════
//   orcaterm / ssl / cvm / lighthouse 共用同一个 hunyuan_ai 额度池，轮转只是
//   「撞上 10 次/分/agent 限流时换一条车道」，**不是多份额度**。
//
// ═══ 上游 ═══════════════════════════════════════════════════════════
//   对话  POST https://lightai.cloud.tencent.com/assistant/chat?name=<agent>&mode=0
//   额度  POST https://api.orcaterm.cloud.tencent.com/cgi/api?action=DescribeUserBillingStatus
//   ⚠ 鉴权只认 控制台 uin + skey；HTTP 状态码恒 200，错误在 body 的 code 里
//
// 非官方插件：上游是未公开接口，边界见 README「已知边界」。

import { configHook } from "./src/hooks/config.mjs"
import { authHooks } from "./src/auth.mjs"
import { modelsHook } from "./src/hooks/models.mjs"
import { toolsHook } from "./src/tools.mjs"
import {
  PROVIDER,
  PROVIDER_NAME,
  BASE_V1,
  DEFAULT_MODEL,
  MAX_TOKENS_CAP,
  AGENTS,
  DEFAULT_AGENT,
  modelSpecs,
  staticModels,
  providerModels,
  chatUrlFor,
  splitAgentModel,
  agentFor,
} from "./src/context.mjs"
import { laneKeyOf, ROTATE, rotationEnabled } from "./src/hooks/loader.mjs"

// ⚠ 入口只导出**一个**插件工厂：宿主把每个导出的函数都当成一个插件。
export const TokenHubPlugin = async (input, options) => ({
  config: configHook(),
  auth: authHooks(input, options),
  provider: {
    id: PROVIDER,
    models: modelsHook(),
  },
  tool: toolsHook(input, options),
})

// 供测试引用（纯常量与纯函数；这里不放第二个可导出的插件工厂）
export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE_V1,
  DEFAULT_MODEL,
  MAX_TOKENS_CAP,
  AGENTS,
  DEFAULT_AGENT,
  modelSpecs,
  staticModels,
  providerModels,
  chatUrlFor,
  splitAgentModel,
  agentFor,
  laneKeyOf,
  ROTATE,
  rotationEnabled,
}
