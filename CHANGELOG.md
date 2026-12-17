## 1.3.0 — 2026-12-18

**剩余优化项：多账号隔离、冷却持久化、传输偏好、图片 SSRF、reasoning 门控、额度预警**

1. **冷却持久化**：账号级 429 冷却写入 `STATE_DIR/rate-cooldowns.json`（只存账号哈希），
   宿主重启后继续冷却，不会立刻再撞 429。
2. **多账号隔离**：pacer 以账号为键；补双账号测试，确认一个账号冷却不影响另一个账号。
3. **传输偏好**：新增 `transportPrefer` 选项（`""` / `direct` / `proxy`），可直接对比
   腾讯国内端点直连与代理的 TTFB；空值保持原有自动/粘滞逻辑。
4. **图片 SSRF 加固**：远程图片先解析 DNS，任一私网/链路本地 IP 直接拒绝；重定向改为
   `manual` 并逐跳校验，防 DNS rebinding 与 302 跳私网。
5. **reasoning 输出门控**：请求 `reasoning_effort:none` / `reasoning.enabled:false` 时，
   流式与非流式都不再输出 `reasoning_content`，也不会把思考当正文兜底。
6. **额度预警**：月度池 ≥80% 追加提示，≥95% 提示可能直接 429。
7. **结构化信封头**：非流式 / JSON 路径在可解析时附带 `x-tokenhub-envelope`（base64
   JSON，含 action 与可读正文），客户端不用从正文里猜 ask/review。
8. **多账号测试与文档**：明确“单账号 10/min 是硬上限，多账号才扩容”；README/SPEC 同步。

### 验证

- `node --test --test-force-exit` → **331 通过 / 0 失败**
- `node scripts/check.mjs` → **98 通过 / 0 警告 / 0 失败**
- `node scripts/verify-release.mjs` → **7/7**

## 1.2.0 — 2026-12-18

**真实压测结论落地：账号级限流 + 关闭 429 换道 + 默认并发 4**

### 实测结论

- 1/2/4/8 并发全部成功；8 并发 p50 约 2.0s、p95 约 5.8s。
- 12 并发分散到 4 条 agent 车道：只有 **10 成功 + 2×429**；随后每车道补 1 个全部 429。
- 429 带 `Retry-After: 60`；全部冷却时约 2ms 返回。
- 约 100 次 flash + 1 次 glm 后 `used` 仍为 `0/1000`：额度接口不是实时扣减，
  `free` 继续保守为 false。

### 修改

1. **账号级 pacer**：限流键从 `账号|agent` 改成 `账号`；四条车道不再各给 10 次/分钟。
2. **关闭 429 换道**：429 只打首选车道一次，直接终局 429；不再白打最多 4 次。
3. **默认并发 4、上限 8**：`maxConcurrency` 默认从 1 改为 4，clamp 到 1..8。
4. **诊断头**：429 增加 `x-tokenhub-rate-scope: account`、`x-tokenhub-window: 60s`。
5. **额度延迟说明**：usage 卡片增加只读窗格「上游额度接口可能延迟；实际扣减以客户端为准」。
6. **内置压测脚本**：`scripts/loadtest.mjs`，默认 dry-run，必须 `--yes` 且受 `--max` 预算约束。
7. **文档修正**：README/SPEC 删除“10 次/分钟/agent、四车道互不挤占”，改为账号级 10 次/滚动 60 秒。

### 验证

- `node --test --test-force-exit` → **325 通过 / 0 失败**
- `node scripts/check.mjs` → **98 通过 / 0 警告 / 0 失败**
- `node scripts/verify-release.mjs` → **7/7**

## 1.1.0 — 2026-12-18

**三档优化：会话/上下文、协议/错误、工程/可观测性**

### 会话与上下文

1. **`sessionMode` 开关**：`fresh`（默认，新 cid + 全量 transcript）/ `reuse`（同 cid +
   只发本轮输入，依赖上游 `sseresume=true`）。`reuse` 模式禁用换道，避免新车道没有上下文。
2. **token 预算裁剪**：`trimTranscriptByTokens()` 按 CJK/拉丁估算 token，一次裁到 target；
   char 阈值保留为兜底。工具结果超过 20k 字符自动截断并标注。
3. **system 只发一份**（1.0.4 已做），transcript 与 emphasisPrompt 的分工固定。

### 协议与错误

4. **远程图片内联**：视觉模型上的 `http(s)` 图片按下述边界下载并转 data URI：
   png/jpeg/webp/gif、单张 10MB、10 张、总量 50MB、单张 6s/整体 10s；localhost/私网/
   链路本地地址直接跳过。失败保留原 URL，提示词里有明确占位。
5. **usage 估算**：流式 usage 帧与聚合 completion 都带 `prompt_tokens`（按消息估算）、
   `completion_tokens`、`total_tokens`。
6. **错误码文档化**：新增 `ERROR-CODES.md`，把 401/429/quota/超时/RST/499 等归一表写清。
7. **思考开关**：`reasoning_effort` / `reasoning.enabled` 折成布尔 `enableThinking`。

### 工程与可观测性

8. **运行时插件选项**：`sessionMode` / `maxConcurrency` / `remoteImages` / `lane` /
   `maxPreSendWaitMs` 通过 `magpie plugin options` 读写；`magpie.options` 仅作编辑器示例。
9. **宿主契约门**：新增 `scripts/check-host.mjs`，校验 `magpie --version` 与
   `plugin options` / `model api` / `gateway-key concurrency` 等 CLI 面；无 magpie 时自动跳过。
10. **CI**：发布门 + 宿主契约门加入 Node 22/24 × Windows/Linux 矩阵。
11. **运行配置窗格**：额度卡片多一个只读 `aside` 窗口，显示 sessionMode / 并发 / 车道 /
    远程图片开关，便于用户确认当前运行配置。

### 验证

- `node --test --test-force-exit` → **326 通过 / 0 失败**
- `node scripts/check.mjs` → **98 通过 / 0 警告 / 0 失败**
- `node scripts/verify-release.mjs` → **7/7**
- `node scripts/check-host.mjs` → 通过（magpie 0.1.6649）

## 1.0.4 — 2026-12-18

**删除工具桥 + 协议/架构审计项收口**

### 删除

1. **工具桥整体移除**：`TOOLS_BRIDGE` / `bridgeLevel` / `bridgePlan` / `toolPrompt` 全部删除；
   `user.setting.tools` / `approvedTools` / `approvedMCPTools` 恒为空；不再输出
   `X-OrcaTerm-Bridge` / `X-OrcaTerm-Unsupported-Tools`。上游只回 `action:"review"`，
   模型想调客户端工具时转成可读说明，不伪造 `tool_calls`。

### 修复（P0/P1）

2. **非流式 429 崩溃**：`loader.mjs` 聚合阶段引用了作用域外的 `text`，实测返回
   `502 text is not defined`。现在正确回到 429 + Retry-After，并参与换道。
3. **HTML 登录页不触发重登**：新增 `isLoginPage()`；登录页 HTML → 401 +
   `X-Magpie-Sign-In: expired`，普通网关 HTML 仍是 502。
4. **SSE 多行 data 被静默丢弃**：按事件聚合 `data:` 行（空行才派发），并识别
   `event: error`；规范允许的折行不会再变成空回复。
5. **额度耗尽被当成分钟限流**：新增 `isQuotaExhausted()`；月度额度/余额耗尽 → 终局
   429 `quota_exhausted`，不轮换四条道、不罚车道；`insufficient permission` 不再误判。
6. **Retry-After 被滚动窗口抵消**：`penalize()` 清空该车道的窗口记录；实测
   `Retry-After: 7` 不再被拖成 53 秒。
7. **发送前无上限等待**：`eligibleIn` 超过 12 秒直接换道/返回 429，不在本地睡到宿主超时。
8. **conversationId 双份上下文**：历史只走 transcript，每次请求生成新 cid；删除会话表，
   `sessionID` 缺失时也不会让所有聊天共用一个 cid。
9. **正文出现 `{"action":` 时流式停摆**：只扫描未发送尾巴，并加 4KB / 1.5s 硬上限；
   长回答不会因为引用一段 JSON 就停到流结束。
10. **流内错误只断流**：已发正文后改用 SSE error 帧 + `finish_reason:"error"` 收口；
    失败路径补 `watchdog.cancel()`，不再留下 120 秒定时器。
11. **长回答 O(n²) 扫描**：`flushPrefix` 改为只扫描未发送尾巴，看门狗改为单定时器 +
    时间戳续期。
12. **`free` 语义错误**：`rate === 0` 不再标成免费；9 个模型都消耗 `hunyuan_ai` 额度，
    `free` 恒为 false；config 静态表补上 `rate`。
13. **system 重复发送**：system 只进 `input.emphasisPrompt`，不再同时拼进 `input.input`。
14. **`pluginOptions()` 路径错误**：从 `src/` 往上两级读到插件目录之外，改为一级。
15. **全局 `uncaughtException` 移除**：不再吞掉宿主内其它 provider 的传输层异常；
    代理 env 剥离改为引用计数，并发 `directFetch` 不会互相恢复/剥离。
16. **思考开关可请求级覆盖**：`reasoning_effort` / `reasoning.enabled` 折成上游的布尔
    `enableThinking`；不支持的模型不会被强行打开。
17. **远程图片不再静默消失**：`http(s)` 图片 URL 不拉取（避免 SSRF/超时），但提示词里
    会留下明确的「远端图片未取」占位，README 写明只支持内联 data URI。

### 验证

- `node --test --test-force-exit` → **319 通过 / 0 失败**
- `node scripts/check.mjs` → **98 通过 / 0 警告 / 0 失败**

## 1.0.3 — 2026-12-16

**文档、倍率与额度更新**：README 按 WorkBuddy 风格精简；按 2026-12-15 公开倍率表更新 9 个模型展示名与 `rate`，去掉不准确的 `Free` 标记；额度钩子恢复查询 `DescribeUserBillingStatus`，卡片显示 `hunyuan_ai` 月度额度（失败时回退静态倍率说明，异常不外抛）。

## 1.0.3 — 2026-12-14

**精简 + 第二轮红队收口**：按需求去掉 MCP（`tool` 钩子）功能，并把两个红队审查智能体
（协议/流式、鉴权/多账号）复现出来的 12 个缺陷全部修掉，每条都有回归测试锁住。

### 精简

1. **移除 `tool` 钩子**：`src/tools.mjs` 与 `tests/tools.test.mjs` 删除，`index.mjs` 只注册
   `config` / `auth` / `provider`。插件不再往 magpie 注册任何 `tokenhub_*` 工具 ——
   同样的信息错误文案、`magpie plugin list` 与 usage 窗格已经给了，留着只增加维护面。
   README 第 8 节改写为「没有 MCP 工具」，`magpie plugin list` 里 `tools` 一栏应消失。

### 修复（P0，流式正确性）

2. **`fullContent: ""` 被当成「最新全文」**：收尾/心跳帧带空串时清空累积器 ——
   非流式静默只剩最后一帧、流式在已发正文后断流报「空回复」。现在空串一律视为「没有这个字段」。
3. **流式首帧的 429 / 401 被降级成断流**：同一份上游响应，非流式能正确回 429+`Retry-After` /
   401+`X-Magpie-Sign-In`，流式却一律 200 然后 `controller.error` —— 限流不换道、掉登录不提示。
   新增 `earlyFailureOf()`：在**构造 Response 之前**把首帧定性为 429/401 并走同一套分流。

### 修复（P1）

4. **`x-orcaterm-action` 依赖 TCP 切块**：`peekBody` 读到第一块就停，意图信封落在第二帧时头就丢了。
   现在 SSE 必须读到**第一帧完整**（空行结尾，上限 4KB）才分类。
5. **显式鉴权码被额度文案压掉**：`{"code":"UNAUTHORIZED","message":"额度不足"}` 被归成 429，
   账号永远标不上 `sign_in_expired`。现在码优先、文案其次；`isAuthFailure` 不再自行否决。
6. **401/403 + JSON 被抬成 502**：结构化信封认不出特征串时用归类结果覆盖了真实 HTTP 状态。
   现在 401/403 保留为鉴权失败。
7. **车道身份用了会轮换的 token**：续期后 `access` 一变，车道键就变 —— 刚被 429 罚过的号立刻
   拿回满桶（10 令牌 × 4 道），60s 冷却被忘掉。现在车道键用账号身份（`openid`/`uid`/`uin`）。
8. **pinned / 关轮转时冷却道睡满 60 秒**：宿主 17s 就放弃，用户看到超时而不是 429。
   现在只看该道是否冷却，命中立刻回 429 + `Retry-After`。
9. **`pacer.wait` 不可取消**：客户端 abort 后仍占着车道与并发槽一分钟。现在 `wait(key, {signal})`，
   abort 立刻 499。
10. **refresh 无单飞**：并发两次刷新用同一个 `refreshToken`，一个成功一个必被判
    `INVALID_REFRESH_TOKEN` → 账号被标 expired。现在同账号复用同一个 in-flight promise。

### 修复（P2）

11. **令牌桶在第一个滚动分钟放行 20 次**（= 上游配额 2 倍）：改为滑动窗口，任意 60s 内 ≤10 次。
12. **罚时忽略上游 `Retry-After`**：上游说 7s、插件自己罚 60s。现在 `penalize(key, ms)` 用上游值（上限 5 分钟）。
13. **会话表满 64 就 `clear()`**：所有进行中的对话同时换 `conversationId`。现在 LRU 淘汰最旧一条。
14. **调试日志泄漏 `csrfCode`**：`fetch threw` / `chatFetch threw` 两处没过 `redactDebug`。
15. **同帧 `thinking` + `reasoningContent` 丢思考**：`state.sentReasoning` 被快照覆盖写，改为追加。
16. **`fullContent` 滞后时丢 `content` 尾巴**：`pickFuller()` 按「谁包含谁 / 谁更长」选，增量能接上。
17. **围栏开头的普通代码块全程零输出**：只有「围栏后面紧跟 JSON 对象」才按住，普通代码块正常流式。
18. **应用级空闲看门狗是死代码**：上游中段停发会永久挂住。现在 `TOKENHUB_IDLE_MS`（默认 120s）
    命中时补 `finish_reason` + `[DONE]` 收尾（已发正文不撤回），一个字都没发过则 504。
19. **`completionToSse` 首帧缺 `finish_reason: null`**：补齐 OpenAI 规范字段。
20. **续期失败零退避**：`lastRefreshAt` 写了没人读，宿主连调 5 次就出网 5 次。现在失败后 30s 内复用结论。

### 验证

- `node --test --test-force-exit` → **312 通过 / 0 失败**（新增 `tests/redteam-2.test.mjs` 17 条）。
- `node scripts/check.mjs` → **98 通过 / 0 警告 / 0 失败**。
- 真机 `magpie provider test tokenhub` → `✓ chat 1814 / 2228 / 3090 ms`（连续三次；修前 3.6–6.6s
  且偶发 `no answer in 6s`）。

### 补充（同日实测回归）

21. **等首帧把响应拖住了**：为拿 `x-orcaterm-action` 而等「第一帧完整」时，真机 TTFB 已 4.7s、
    首帧再等 1.7s → 越过宿主 6s 耐心，报 `no answer in 6s`。现在 `readWithDeadline()` 给偷看
    设 **250ms 硬上限**：超时就带着已读字节放行（挂起的 read 交给 `replayStream` 按序接手），
    wire 立刻发 role 帧，宿主不再判「没回答」；首帧在窗口内到达时，429/401 的提前定性照旧生效。

---

## 1.0.2 — 2026-12-14

**真机 502 / `no answer in 17s` 根因收口**。1.0.1 之后用户在真机（Bun 宿主 + 代理）上仍偶发
`magpie provider test tokenhub` 失败；本轮按「响应头挂起」「上游忽略 stream」两条实测症状修掉根因，
并补齐 292 个单测与 98 项自检。

### 修复（P0，真机症状）

1. **等响应头无限挂起 → 宿主 17s 报 `no answer`**：Bun 宿主经代理偶发「TCP/TLS 连上了，
   但上游迟迟不给响应头，且宿主传下来的 `AbortSignal` 被吞」。此时请求既不返回也不 reject，
   诊断日志里只有 `fetch attempt`、没有 `upstreamResponse tag=headers`，一直拖到宿主放弃。
   现在 `awaitResponseHead()` 给「等头」套一个**独立时钟**（`setTimeout` + `Promise.race`，
   不依赖 signal 是否生效）：默认 12000ms（`TOKENHUB_HEAD_DEADLINE_MS`，旧名
   `ORCATERM_HEAD_DEADLINE_MS`，另认 `TOKENHUB_HEAD_TIMEOUT_MS`；`0` 关闭）。
   命中时回 **504 `upstream_timeout`**（明确错误，不再是静默超时）。
   12s 取值依据：正常 TTFB 实测 1–8s，留足余量又早于宿主 17s 上限。
2. **超时绝不重发 POST**：`upstream_head_timeout` 直接返回错误信封，不走重试分支 ——
   请求可能已经到达上游并计费，重发就是双倍扣额度。与 `net.mjs` 的 `SAFE_RETRY` 同律。
3. **响应头到了、第一帧正文一直不来**：真机 TTFB 实测 3–5s，首帧再多 1–2s，而宿主
   `magpie provider test` 的耐心是 17s；只有 12s 的**响应头**预算时，头在 11.9s 到、
   首帧再等 1.5s 就已越过宿主上限（`✗ no answer in 17s`，插件这边一个字节都没回）。
   现在 `withDeadline()` 给「建连 + 等头 + 首帧」一条**共用时钟**
   （`TOKENHUB_FIRST_FRAME_DEADLINE_MS`，默认 `max(响应头 deadline, 16000)`ms，`0` 关闭）：
   命中回 504 `upstream_timeout`，并 `reader.cancel()` 放开上游连接（不泄漏），同样不重发 POST。

### 修复（P1）

4. **`stream: true` 但上游回 JSON 完整 `chat.completion`**：以前整条流被当「非 SSE」处理，
   客户端拿到空回答或 502。现在 `completionToSse()` 把完整补全**翻译成标准 SSE**：
   正文进 `delta.content`、思考进 `delta.reasoning_content`、`finish_reason` 收尾，
   `stream_options.include_usage` 时补 `choices: []` 的 usage 帧，最后 `data: [DONE]`。
5. **HTTP 200 + 成功码被误判为错误**：本仓库 CGI 接口用 `code: 0` 表成功，
   旧的 `classifySseError` 只要看到 `code` 字段就报错，会把正常回答中途砍成 502。
   现在 `code` 为有限数且 `0 ≤ code < 400`（429 除外）一律视为成功帧；裸提示性文本帧也不算错误。
6. **`fullContent` 与 `content` 同帧出现时拼成乱码**：按「谁包含谁」取更全的那个
   （`content` 以 `fullContent` 开头 → 取 `content`；否则保留 `fullContent`），**绝不拼接**。
7. **结构化 action 信封帧被吞成「有数据帧但没有正文」**：整帧就是一个 `{action, taskCompletion}`
   对象时，现在用 `envelopeBody()` 抽正文（与收尾 `parseAnswerEnvelope` 同一套逻辑），
   `action: "review"` / `"ask"` 与 `TaskCompletion` 大小写都认。
8. **`chunksOf` 的取消状态曾是模块级变量**：并发请求会互相覆盖 `cancelUpstream`。
   现在 `control` 块显式作参数传递，下游取消时立即取消上游 reader（不再只置标记）。

### 修复（P2）

9. **`directRequest` 的建连 deadline**：只约束 TCP/TLS 握手（`connectDeadlineMs`），
   握手完成立刻清计时器 —— 整段预算会把正常的长响应砍断（800ms 整段预算实测把聊天 POST 变 502 abort）。
   抛出的错误带 `.connected`：`false` = 一个字节都没发出去（换链路重发安全），
   `true` = 请求可能已被执行（绝不重发）。
10. **`httpFetch` 的副作用方法单次传输**：`POST`/`PATCH` 只在「可证明没发出去」时换链路；
   `GET`/`HEAD`/`OPTIONS` 仍走 direct↔proxy 多轮。用户 abort 不计入传输失败，不翻转链路偏好。
11. **`check.mjs` 的并发门禁与实际语义对齐**：`package.json` 的 `magpie.maxConcurrency` 是
    **静态声明恒为 1**（读不到 env）；运行时值来自 `src/context.mjs` 的 `MAX_CONCURRENCY`
    （默认 1、夹取上界 4、主名空白回退旧名），门禁用**源码正则断言**守这三条，不再要求「两处相等」。
12. **新增 `tests/head-deadline.test.mjs`**：5 个用例锁死 ① 挂起 → 504 且只发一次 POST；
    ② 正常快速响应不受 deadline 影响；③ `stream:true` + JSON 补全 → 标准 SSE（含 usage 帧与 `[DONE]`）；
     ④ 头已到但首帧不来 → 504 且取消上游 reader；⑤ 首帧 deadline 设 0 时正常流不受影响。
13. **新增 `scripts/migrate-from-orcaterm.mjs`**：把已登录的 `orcaterm` 凭据一次性复制到 `tokenhub`
    （同一账号、同一上游协议），支持 `--dry`，全程不打印任何凭据值。

### 验证

- `node --test --test-force-exit` → **294 通过 / 0 失败**（含 wire / net / pacing / refresh /
  loader / redteam-regression / head-deadline 七组）。
- `node scripts/check.mjs` → **98 通过 / 0 警告 / 0 失败**。
- 真机 `magpie plugin list` → `tokenhub (TokenHub, 9 models) signed in`。

---

## 1.0.1 — 2026-12-14

**红队多智能体对抗审查后的收口版本**：修掉 1.0.0 的 1 个 P0 契约冲突、5 个 P1 协议回归、
4 个 P2 语义缺陷，并把「声明与实际」对齐。

### 修复（P0）

1. **并发声明自相矛盾**：`package.json` 写 `maxConcurrency: 4`，`auth.mjs` 写 1，契约里 auth 优先。
   现在只有一处真相 `context.MAX_CONCURRENCY`（默认 1，与 `package.json` 相等，发布门校验），
   可用 `TOKENHUB_MAX_CONCURRENCY=2..4` 显式放开。默认值来自实测：并发 2 时上游 5 秒后
   ECONNRESET 并发中的那个请求，改回 1 连测 6 次全过；车道轮换是顺序换道，不吃并发。
2. **静态模型表缺 `api.id`**：宿主 0.1.5560 起 config 形状也认 `api.id`，漏了它 magpie 会把
   展示名当 wire id 发上游。`staticModels()` 每条补 `api: { id: wire id, url: BASE_V1 }`；
   `mergeModels()` / `keepModel()` 对 `api.id` 与 `apiId` 一起归一，用户自定义条目也补齐。

### 修复（P1 协议回归）

3. **429 换道终局被降成 502**：`ROTATE` 只带正文，终局靠正文重新猜限流；上游回
   `Too busy` + `Retry-After: 7` 时输出 502 且 `retry-after=null`。现在 `ROTATE` 携带
   `httpStatus: 429` 与权威 `Retry-After`，终局直接构造 429，不再解析正文。
4. **换道成功后的下一请求先等坏道 60 秒**：每次请求都从默认道开始、`wait()` 先睡冷却。
   现在 `pacer.cooling()` / `pacer.eligibleIn()` 是只读查询，轮转按「跳过冷却道」挑道；
   四条道全冷却时立刻回 429（`Retry-After` 取最近一条道的剩余冷却），不再干等一分钟。
5. **聊天 POST 仍会被底层重发**：`MAX_FETCH_ATTEMPTS=1` 只堵住 loader，`httpFetch` 内部还有
   「3 轮 × direct/proxy」，POST 已送达后 RST/超时会被再送一次（最多 6 次）。现在
   `httpFetch` 只对 `GET/HEAD/OPTIONS` 做多链路重试；POST/PATCH 单次传输，绝不换链路重发。
6. **SSE JSON 错误帧被吞成空回答/502**：`data: {"code":10050000,"message":"SESSION_EXPIRED"}`
   以前被当正文帧，最后变成「有数据帧但没有正文」的 502 且 `signIn=undefined`。现在每个 JSON
   帧先 `classifySseError` 判错（401+expired / 429），首包 `data:` 前缀也先解开再判限流，
   首帧 429 能真正触发换道。
7. **首字节拆分把正常 SSE 判成纯文本**：TCP 把 `data:` 拆成 `d` + `ata: …` 时
   `headKind` 判 `text`，整条正常流被当错误正文返回 502。现在 `headKind` 对字段名前缀返回
   `undecided`，`peekBody` 继续读到可分类为止（上限 256 字节）。

### 修复（P2）

8. **环境变量空白值压制旧名回退**：`TOKENHUB_AGENT_ROTATION=" "` 会让
   `ORCATERM_AGENT_ROTATION=0` 失效（`??` 语义）。`AGENT` / `CONTEXT_TOKENS` / `TRIM_CHARS` /
   `AGENT_ROTATION` / `MAX_CONCURRENCY` 统一为「主名 trim 后非空才生效，否则回退旧名」。
9. **`fullContent` 改写后重复累计**：状态由 `sent + delta` 改为「直接等于最新全文」，
   `abc → xyzw → xyzw!` 不再累成 `abcxyzwxyzw!`；流式改写时整段重发新全文并把基准重置，
   不会切出 `w` 这种错位片段。
10. **下游取消不取消悬挂的上游读取**：`cancel()` 只置标记，`reader.read()` 悬挂时永远不返回。
    现在 `control.cancelUpstream()` 立即取消上游 reader（生成器 finally 照旧兜底）。
11. **发布门**：`registry-entry.json` 的 `version` **必须**与 `package.json` 一致 ——
    `scripts/verify-release.mjs` 门① 与 `scripts/check.mjs` ⑦ 都会校验它。
    （早先这条写的是「`version` 不再参与四处一致校验」，与实现相反，本轮改回：社区 registry 的
    白名单若不含该字段，投稿前删掉即可，但本仓库自检期间它必须对得上。）
    `spec` 门接受 `#<7–40 位 sha>` 固定版本，也接受直接传一个 spec 文件路径（路径不存在时按 skip 记）。

### 修复（第二轮红队复测，仍属 1.0.1）

12. **四条道全冷却时仍然干等 60 秒**：旧实现只把冷却道排到后面，全冷却时照样挑一条进
    `sendOnce` → `pacer.wait()` 睡满冷却（review-fixes P1-1 实测：第二次请求 3 秒未返回）。
    现在 `rotateOverAgents` 在**发请求之前**判定「全部冷却」，立刻回 429 + `Retry-After`
    （取最近一条道的剩余冷却）+ `x-tokenhub-agents-tried`，并且 `penalize: false`
    —— 只是「还在冷却」，不二次罚任何车道（冷却计时不会被重置）。
13. **选道只看「是否冷却」，不看「还要等多久」**：新增 `rankLanes()`（cooling → `eligibleIn` 升序，
    等长稳定排序）+ `isCooling()`。令牌桶没冷却但 `eligibleIn > 0` 的道，排在
    `eligibleIn === 0` 的道之后；健康道永远先打。
14. **POST 单次发送的边界写死**：`directRequest` 新增 `connectDeadlineMs`（只约束 TCP/TLS 建连，
    握手完成立刻清计时器；旧的整段 800ms 预算会把正常的长响应砍成 502 abort），错误对象带
    `.connected`。`httpFetch` 的 POST/PATCH 只有在 `err.connected === false`
    （一个字节都没发出去）时才换链路补一次；`connected === true`（socket hang up / RST / 超时）
    一律原样抛出，绝不重发；代理侧用 `isConnectFailure()` 认「连不上」。
    有代理 env 时默认 prefer proxy（宿主里只有代理能解析 DNS）。用户取消（abort）不再计入
    传输失败，不翻转落盘的链路偏好。
15. **SSE 成功帧被当错误**：`classifySseError` 不再把 `{"code":0}` / `{"code":0,"message":"ok"}` /
    `{"message":""}` 判成错误（本仓库 CGI 用 `code:0` 表成功）。这些帧混在正常正文里时，
    `collectCompletion` 照常返回正文，不再把回答中途砍成 502。
16. **同帧 `content` + `fullContent` 与结构化信封帧**：`parseDelta` 在 content 以 fullContent 开头时
    取 content（更全，不丢尾部），否则以 fullContent 为准（不重复）；整帧就是
    `{"action":…}` 的结构化信封走 `envelopeBody()` 抽 `taskCompletion` / `askText` / `reviewText`，
    不再落成「有数据帧但没有正文」的 502。
17. **文档与门禁对齐**：README 的「版本号三处一致」改为**四处**（`package.json` / README 抬头 /
    CHANGELOG / `registry-entry.json` 的 `version`）；并发改成「静态声明恒为 1、env 可临时放开到
    2–4、门禁只校验静态声明」，`scripts/check.mjs` 与 `scripts/verify-release.mjs` 额外读源码断言
    `MAX_CONCURRENCY` 的夹取上界是 4、默认/非法回退 1。

## 1.0.0 — 2026-12-14

**从 magpie-orcaterm 0.4.14 谱系抽出「统一 TokenHub 反代」**

1.0.0 不是又一轮 bug 修复，而是**谱系重组**：把 `magpie-orcaterm` 0.4.14 的协议实现原样
带过来（请求体 / SSE 翻译 / 错误归一 / 登录三代 / 硬化补丁），再把它与 `magpie-ssl`、
`magpie-cvm`、`magpie-lighthouse` 三个单产品线插件的 agent 抽象合并成一个 provider。
下面只列**新增能力**与**继承的硬化**；0.4.14 及更早的逐条修复记录保持原样留在本文件后面，
它们是这条谱系的证据，不删。

### 新增

1. **四 agent 全开 + 模型 id 前缀选道**
   `name=<agent>` 是上游唯一的切换点，本插件把四条产品线都做成可选项：
   - 默认 agent 由 `TOKENHUB_AGENT` 决定（默认 `orcaterm`，非法值回退）；
   - 模型 id 可写 agent 前缀：`ssl/glm-5.3`、`cvm/TokenHub/kimi-k3`、`lighthouse/glm-5.3`；
   - 解析只认「首段命中 `AGENTS`」才算 agent：`tokenhub/TokenHub/glm-5.3` 里的 `TokenHub`
     是具名空间，不会被误判成 agent；
   - 显式写了前缀 = **pinned**，该请求不再自动轮转（尊重用户指定）。
2. **429 自动换道轮转**
   - 车道键 `laneKeyOf(credKey, agent)` = `账号|agent`：上游限流是「10 次/分/**agent**」，
     只按账号分车道会浪费 3/4 的突发容量；
   - 某条道被限流立刻换下一条，顺序 `orcaterm → ssl → cvm → lighthouse`（首选道打头）；
   - 全部撞墙才把最后一次 429 透给宿主，`Retry-After` 优先用上游权威值（响应头/body，
     整秒与 HTTP-date 都认，缺失回退 60s），并带诊断头
     `x-tokenhub-agents-tried` / `x-tokenhub-agent`；
   - **只在「还没往客户端写任何字节」的阶段轮转**（peek / 聚合）；流式响应一旦开写就不再换道；
   - 开关 `TOKENHUB_AGENT_ROTATION=0`（或 `false` / `off`）。
3. **会话 cid 按 agent 分格**
   `conversationId` 形如 `cid-<uuid v4>-<agent>`，换道不会把两条产品线的上下文串在一起。
4. **继承 orcaterm 谱系的全部硬化**（协议层没有重写，只是换了名字）：
   - 上游 `Retry-After` 透传（缺失回退 60s），429 必须带它，宿主才会换号而不是反复打同一个号；
   - chat POST **绝不做连接级重试**（重发等于双倍计费）；连接层抖动由进程级 transport reset
     guard 消化（只吞 `ECONNRESET` / `socket hang up`，其它异常照旧抛）；
   - 终局认证码全集（`SESSION_EXPIRED` / `INVALID_REFRESH_TOKEN` / `OAUTH_SESSION_REQUIRED` /
     `TOKEN_EXPIRED` / `NOT_LOGIN` / `LOGIN_EXPIRED` / `UNAUTHORIZED` / `code 10050000`）；
   - **429 优先于鉴权码判定**：429 上下文里的 `invalid` / `expired` 是限流票据文案；
   - SSE 整行锚定 `[DONE]`（`\n` / `\r\n` / `\r` 都认）、未闭合 JSON 花括号按住防动作信封泄漏、
     ask/review 信封解包、缺 `[DONE]` 自己补帧；
   - provider.models 五模态布尔写全、`free:true`、不编造 variants/rate/cost；
   - URL 去查询串（`csrfCode` 是 skey 派生凭据，绝不进日志/错误文案/工具输出）。
5. **`maxConcurrency: 4`**
   四条 agent 道各 10 次/分，并发 4 不会额外撞限流；额度仍是账号级单池（`hunyuan_ai`
   1000 次/月），并发不会多出额度。
6. **环境变量新名优先、旧名回退**
   `TOKENHUB_*` 优先，`ORCATERM_*` 照旧生效（老配置不用改）。覆盖：
   `AGENT` / `AGENT_ROTATION` / `MIN_INTERVAL_MS` / `TOOLS_BRIDGE` / `DEBUG_FILE` /
   `CONTEXT_TOKENS` / `TRIM_CHARS` / `DIRECT_FETCH` / `TRANSPORT` / `STATE_DIR` /
   `REFRESH_LEAD_MS` / `LOGIN_MODE` / `LOGIN_DEBUG_FILE`。
7. **同包四个只读 tool**
   `tokenhub_models` / `tokenhub_agents` / `tokenhub_status` / `tokenhub_quota`：
   55s 内返回、最外层兜底绝不抛异常、不输出任何凭据值（只报「设置了没有 + 字符长度」）。

### 合并进来的抽象

- **agent 表与选道**：从 ssl / cvm / lighthouse 三个单产品线插件抽出 `AGENTS`、
  `chatUrlFor(agent)`、`splitAgentModel()`、`agentFor()`，统一放进 `src/context.mjs`；
  三条线的 `name=` 取值、鉴权与图片路径本来就和 orcaterm 一致，现在只有一份实现。
- **从 orcaterm 0.4.14 原样保留**：`retryAfterSecOf()`（整秒 / HTTP-date / 缺失三态）、
  `installTransportResetGuard()`（globalThis 去重、60s 一条日志）、SSE 行锚定与信封状态机、
  `unwrapAnswer()` / `stripTrailingEnvelope()`、错误判定顺序（429 → 鉴权 → 其它）、
  `redactUrl()`。
- **cid 生成**：`newConversationId(agent)` 统一产出 `cid-<uuid v4>-<agent>`。

### 变更（与 0.4.14 不兼容的地方）

- **provider id：`orcaterm` → `tokenhub`**。这是新 provider，不是原地改名：
  已有 orcaterm 账号不会被迁移，两个插件可以并存（凭据按 provider id 分开存）。
- 包名 `magpie-orcaterm` → `magpie-tokenhub`，展示名 `OrcaTerm` → `TokenHub`。
- 环境变量读新名优先（旧名仍读）；`tokenhub_status` 只报告新名/旧名的设置状态与长度。
- 旧 id（`qwen3` / `deepseek-reasoner` / `kimi-latest` / `hunyuan-turbos`）仍然不暴露。

### 验证（以本机实际输出为准）

```bash
node --test                     # 纯单元：模型别名、cid 形状、选道/pinned、429 换道、
                                # 信封解包、SSE 行尾与半包、错误映射、env 别名、tool 契约
node scripts/check.mjs          # 交付面：入口形状、provider id、模型数 = 9、
                                # README 生成表逐字比对、版本三处一致、敏感信息扫描
node scripts/probe.mjs          # 真凭据探针（会出网）：四条 agent 各打一发 + 额度读取
```

已知未覆盖：真凭据的 429 真实命中、工具桥 `all` 档的远端语义、cvm / lighthouse 的
`ot_session`→JWT 与图片路径（只实测过对话）。

---

> 以下为谱系历史（0.4.14 及更早）。它们是这条实现逐轮踩坑的记录，保持原样，不删不改。

## 0.4.14 — 2026-12-14

**补上 0.4.13 没盖住的那一半**：0.4.13 只在 loader 里 catch「promise 拒绝」，而这次崩溃是
Bun `node:http` 把 socket 重置抛成**进程级未捕获异常**（栈 `node:_http_client` 的
`destroyRequestOnSocketNT`，`socket hang up` / `ECONNRESET`），loader 的 try/catch 根本接不到。

- `src/net.mjs` 的 `directRequest`：`req.on("error", fail)` 提前到**任何 destroy 之前**。
  旧版放在 signal 预检之后 —— signal 已 abort 时 `req.destroy()` 后直接 return，请求没有
  error 监听器；socket 随后被 RST 就成了未捕获异常。
- 新增进程级传输兜底（`installTransportResetGuard`，globalThis 去重）：只吞
  `ECONNRESET` / `socket hang up` 这一类未捕获传输错误（60s 一条日志），其它异常摘掉监听再抛，
  保持默认崩溃语义。插件宿主是所有 provider 共享的同一个进程，任何一处未捕获的传输错误都会让
  全部 provider 一起 `the plugin host quit: exit status 1`；传输抖动是常态，不该升级成宿主崩溃。

验证：`node --test` 全绿；`magpie provider test orcaterm` 通过；代理抖动期间不再出现宿主退出。

## 0.4.13 — 2026-12-14

**插件宿主不再被上游 RST 打死**，并清掉误入库的调试日志。

- `loader` 的 `fetch` 入口加外层兜底：`handleChat` 内部任何未捕获异常（尤其上游 socket 被 RST 时的 `ECONNRESET`/`socket hang up`）一律转成 502 信封，而不是以未处理的 promise 拒绝冒到宿主 SDK —— 后者在 Bun 里会让**整个插件宿主退出**（实测 `magpie provider test orcaterm` → `the plugin host quit: exit status 1`）。
- 新增 `upstream_reset` 错误码（匹配 `socket hang up` / `ECONNRESET` / `other side closed`），便于区分「上游断连」与「上游报错」。
- `debugLog` 提到模块级（兜底 catch 也要用；原先是 `handleChat` 内部常量）。
- 删除误入库的 `_login-oauth.txt`（`magpie plugin login` 的输出重定向，含本机代理路径；`.gitignore` 早已忽略 `_login-*.txt`，但该文件在规则之前就已提交）。

验证：`node --test` 250/250（新增 3 例：fetch 直接 reject / 首包读取报错 / 响应头读取抛错，都必须返回 502 而不是 reject）。

## 0.4.12 — 2026-12-14

**根治「登录 2 小时就掉」**：微信 OAuth 的 `accessToken` 只有 2 小时，且过期后上游整条会话回收 —— 以前插件拿它当续期凭据，所以过了 2 小时只能重扫。现在按 OrcaTerm 桌面客户端的真实做法走长效 `refreshToken`：

- `/oauth/wechat/exchange` 请求体补 `client: "desktop"`。只有带上它，响应里才有那枚 82 字符长效 `refreshToken`（`<jti>.<n>.<43 字符>`）；不带时响应里的 `refreshToken` 只是 accessToken 的副本，续期必回 `SESSION_EXPIRED`。
- `OAuthRefreshToken` 有长效 `refreshToken` 时发 `{refreshToken}`，没有才退回 `{accessToken}`；响应轮换出新 `refreshToken` 时校验 `jti` 配套后换新，不配套则保留旧值。
- `refreshOAuthToken` 的错误消息同时带上 `Error.Code`（以前只取 Message，`SESSION_EXPIRED` 被当成普通抖动）。
- `sessionOf()` 不再把 `refreshToken` 形状误当 `__Secure-ot_session`（两者都形如 `<uuid>.<…>`，误判会打 `OAuthIssueAccessToken` 并得到 `VERIFY_USER_FAILED`）。
- 老账号（手里只有 2 小时 JWT）续期被拒时，只要自己那枚 JWT 还没过期就返回 `kept`，不再把还能用的账号标成已退出。
- `refreshLead` 10 分钟 → 30 分钟（2 小时 token 的续期窗口更宽，仍远小于 TTL，不会连续刷新）。

> 已有账号需要**重新扫码一次**才能拿到长效 `refreshToken`；重新扫码前的老账号保持旧行为（2 小时重扫）。

验证：`node --test` 247/247、`node scripts/check.mjs` 全绿、`node scripts/verify-release.mjs` 七门全过。

## 0.4.11 — 2026-12-14

- Cookie 登录改为 `api` + `password` prompt + `authorize()`，GUI/CLI 真正出现输入框，粘贴 `__Secure-ot_session` 即刻生效。
- 终局码（SESSION_EXPIRED / INVALID_REFRESH_TOKEN / OAUTH_SESSION_REQUIRED / TOKEN_EXPIRED）统一归一为 401 + X-Magpie-Sign-In: expired；429 优先于认证判定，不再误标 signIn。
- refreshLead 30min → 10min；JWT 不再误判为 ot_session；刷新失败返回 kept + 原因，终局失效才 expired。
- chat POST 关闭连接级自动重试；429 透传上游 Retry-After；SSE 的 DONE 帧整行锚定，CR-only/tail 正常收口。
- provider models 输出能力五类布尔写全、免费模型标 free:true；不编造 variants/rate/cost。
- 发布自检新增 scripts/verify-release.mjs 七项门；check.mjs 新增源码 U+FFFD / C0 控制字符扫描；同步 SPEC/README/registry 版本与字段。

验证：`node --test` 232/232、`node scripts/check.mjs` 全绿、`node scripts/verify-release.mjs` 七门全过。
## 0.4.10 — 2026-12-07

**插件改名为 `orcaterm`**（曾用显示名「腾讯 OrcaTerm TENCENT」，应用户要求）

- magpie 卡片标题、市场条目（registry-entry.json）、运行时 `PROVIDER_NAME` 统一改为 `orcaterm`；
  包名保持 `magpie-orcaterm`，provider id 保持 `orcaterm` —— 已有账号、路由组、模型配置无缝沿用。
- 同步清理旧账号链接：package.json 的 repository / bugs / homepage 与 README 的安装命令
  从 `cat-clash` 改为 `nircikt`。
- 自检放宽：`isDisplayName` 接受纯 ASCII 显示名（原强制 `<中文> <English>`），测试断言同步更新。

验证：`node --test` 231/231、`node scripts/check.mjs` 82/82（本节补上后应为 83/83）。

## 0.4.9 — 2026-12-06

**修掉「给任务只回一句就自动结束」—— 上游的 ask / review 信封被原样当 JSON 吐出去**

现象：给插件一个**任务**（「帮我查看服务器磁盘使用情况」），它回一句就 `finish_reason:stop`，
而且那一句常常是 JSON 开头（`{` / `"action"`），用户以为回答被截断。

根因（真凭据逆向上游，三组 prompt 实测 2026-12-06）：

| prompt | 上游信封 | 旧版行为 |
|---|---|---|
| 闲聊「介绍你自己」 | `{"action":"completion","thinking":…,"taskCompletion":"…"}` | ✅ 正常解包 |
| 任务「查看磁盘」 | `{"action":"ask","thinking":…,"question":"…","options":[…]}`，**无 taskCompletion** | ❌ `unwrapAnswer` 取不到 taskCompletion → **原样返回 JSON** |
| 任务「执行 df -h」 | `{"action":"review","tool":{"name":"orcaterm_list_connections",…}}`（要调 OrcaTerm 客户端工具） | ❌ 同上，且尾部信封被泄漏 |

三个独立缺陷：
1. `unwrapAnswer()` 只认 `taskCompletion`，对 ask / review 信封返回原文 → 客户端显示一坨 JSON。
2. `flushPrefix()` 的「半截开口」正则只覆盖到 `{"action"` 之前，遇到 `"action"` 的闭合引号
   就落到兜底分支**放行**，把信封头部推给客户端（流式下实测泄漏）。
3. `actionOf()` 只认 `ask|review|done`，漏了最常见的 `completion`，
   导致 `X-OrcaTerm-Action` 头从来不出现。

改法：
- 新增 `parseAnswerEnvelope()`：completion/done → `taskCompletion`；ask → `question` + `options`
  拼成「反问 + 可选：1./2./3.」；review + tool → 写成一句人话
  （说明该工具只在 OrcaTerm 客户端可用、纯 API 执行不了、请直接说明目标服务器）；`thinking` → `reasoning_content`。
- `flushPrefix()` 改用「**未闭合 JSON 对象**」检测（花括号深度 + 字符串状态机），
  与键名无关，任何信封开头都拦得住。
- `stripTrailingEnvelope()` 遇到 review + tool 不再简单砍掉，而是换成说明留在正文后。
- `actionOf()` 补上 `completion`；`collectCompletion()` 把 action 带回 loader 设置响应头。

验证（全部实测）：
- 任务型 → 正文是「〔需要 OrcaTerm 客户端工具 orcaterm_list_connections…〕这个工具只在
  OrcaTerm 官方客户端里可用…」，无 JSON 泄漏。
- 脚本型任务（写日志清理 bash 脚本）→ **2308 字完整回答**，带代码块与逐行讲解。
- 排障型任务 → 257 字排查计划 + 「可选：1. 先不连服务器，只给我排查命令清单 / 2. 连接服务器排查 / 3. 取消」。
- `node --test` 231/231（新增 4 条 ask/review 信封回归）、`node scripts/check.mjs` 83/83。

> 能力边界（实测得出，如实记录）：纯 API 接入**不能**执行 OrcaTerm 客户端的 MCP 工具
> （列连接、跑命令）。咨询、写作、写脚本、给方案这类纯文本任务完整可用；
> 需要真正登录服务器执行的任务，上游会请求工具，现在会明确告知而不是假装回答完。

## 0.4.8 — 2026-12-06

**修掉扫码登录时「the plugin host quit: exit status 1」—— 浏览器页面都起不来**

现象：点扫码登录，浏览器页面根本没启动，GUI 报 `the plugin host quit: exit status 1`。
日志里是 Bun 的 `error: socket hang up`（node:http 客户端未捕获）。

根因：magpie 的登录流程把全局代理 env 注入插件宿主（日志 `host starts with
HTTPS_PROXY=http://127.0.0.1:7897 ...`）。登录第一步 `startWechatLogin()` 用的 `httpFetch`
在有代理 env 时优先走 Bun 全局 fetch 经代理；代理抽风时 socket hang up 没人接 →
宿主进程退出，后面还没轮到 exchange。

改法：`src/net.mjs` 新增 `directJsonFetch`（node:https 显式 agent 强制直连、返回 fetch
兼容形状），`wechat.mjs` 的 `startWechatLogin` / `exchangeWechatCode` / `issueAccessToken`
/ `refreshOAuthToken` 默认 fetchImpl 全部改用它，彻底绕开 Bun fetch 的代理路径
（代理固化问题见陷阱 #24）。

验证：带 `HTTPS_PROXY=http://127.0.0.1:7897` 实测 `startWechatLogin()` **239ms 成功**
拿到 appid/state/redirect（修复前会 socket hang up 崩宿主）；`node --test` 227/227、
`node scripts/check.mjs` 83/83。四处加载点版本统一 0.4.8。

## 0.4.7 — 2026-12-06

**修掉扫码登录报「换 token 失败：登录会话已过期，请重新扫码」**

现象：微信扫码并手机确认后，登录窗口立刻报 `换 token 失败：登录会话已过期，请重新扫码`
（上游 `STATE_EXPIRED`），反复扫码都失败。

根因（真接口对照实验）：`/oauth/wechat/config` 签发的 `state` **一次性消费，不是时间过期** ——
同一 state 连打两次 exchange，第二次即 `STATE_EXPIRED`；另一新 state 等 30 秒再打仍有效。
`wechatScanCdp` 拦到微信回跳（code+state）后**无条件 `Fetch.continueRequest`** 放行，
浏览器加载 bridge 页时页面脚本拿同一个 state 又换了一次票，把它消费掉；
插件随后用这个已消费的 state 换 token → `STATE_EXPIRED`。代码注释写的
「code 只能用一次，别让浏览器发出去」与实际行为正好相反。

改法：
- 拦截到带 code 的回跳时**不再 continueRequest**（扣住请求，bridge 页拿不到 code），
  exchange 成功后窗口关闭、挂起请求随之取消；
- state 强制用 `authorize()` 时自己生成并塞进二维码的 `started.state`，不信回跳 URL 里的
  （可能被代理/CDP 改写）；
- `STATE_EXPIRED` 纳入 `FATAL_AUTH_RE`，残余失败也明确标 EXPIRED 而不是当网络错误重试。

验证：`node --test` 227/227、`node scripts/check.mjs` 83/83；修复已同步到装机目录
与 bun 安装缓存两处实际加载点。上游对照：新 state 首次 exchange → `INTERNAL_ERROR`（假 code，
state 有效），同 state 第二次 → `STATE_EXPIRED`。

## 0.4.6 — 2026-12-06

**修掉「微信扫码账号过期后一直用不了」：续期终局码被静默吞掉，宿主永远不知道要重登**

现象：微信扫码登录过的账号，隔几天后所有请求失败（`provider test` 报 8s 无响应 / 401），
账号卡片没有任何「需要重新登录」提示，用户反复扫码也没用，表现就是「插件一直用不了」。

根因（真凭据 + 上游逐接口实测 2026-12-06）：

1. 微信 OAuth 的 accessToken 有效期只有 2 小时（JWT `exp`）。上游 `OAuthRefreshToken`
   在过期后**永久**回 `SESSION_EXPIRED`（magpie issue #5080 实测 5h/8h/11h 全拒），
   只能重扫码；`OAuthIssueAccessToken` 只认真正的 `__Secure-ot_session` cookie，
   拿 OAuth JWT 当 session 换票回 `VERIFY_USER_FAILED | OAUTH_SESSION_REQUIRED`。
2. `wechat.mjs` 的 `issueFailure()` 只认 `NEED_UIN_AND_SKEY` / `VERIFY_*` / `10050000`，
   **不含 `SESSION_EXPIRED` / `INVALID_REFRESH_TOKEN` / `OAUTH_SESSION_REQUIRED` /
   `TOKEN_EXPIRED`**，把这四个终局码判成 `ISSUE_FAILED`。
3. `refreshAccount()` 的 catch 只对 `EXPIRED` 抛带 `signIn:"expired"` 的错误，
   `ISSUE_FAILED` 一律 `return mergeCreds(original, {})` **静默吞掉** ——
   宿主以为刷新成功，继续拿过期 token 打 `/assistant/chat` → `code 10050000` → 401，
   但账号不标重登、界面不提示，形成「一直用不了」。

改法：`issueFailure()` 的 FATAL 判据补上四个终局码（统一为 `FATAL_AUTH_RE`），
续期一旦拿到这些码就抛 `signIn:"expired"`，宿主据此在账号卡片标「需要重新登录」。

验证（数据均来自本机实测）：

- 修复前：`refreshAccount(真凭据)` 返回旧 creds、无 signIn；`provider test` 只有 401，
  宿主日志无任何 refresh 错误提示。
- 修复后：`refreshAccount(真凭据)` 抛 `Error{signIn:"expired"}`，message
  「登录态已失效（SESSION_EXPIRED）。请重新扫码登录」；`magpie provider test orcaterm`
  日志出现 `auth.refresh: 登录态已失效（SESSION_EXPIRED）。请重新扫码登录`。
- `node --test` 227/227（新增 4 条终局码回归测试），`node scripts/check.mjs` 全绿。

> 注意：这是**凭据生命周期**问题，不是协议适配 bug。上游既然在 token 过期后拒绝一切续期，
> 唯一正确的产品行为就是**尽早、明确地要求重扫码**，而不是静默重试。真要「不重扫」，
> 只有两条路：① 宿主定时保活（magpie ≥0.1.2858 已内置，账号闲置 2h 内会用掉 refresh）；
> ② 改用控制台 `uin`+`skey` 链路（有效期数天，但权限面是整个腾讯云控制台）。

## 0.4.5 — 2026-12-02

**额度卡片改为「免费」，并修掉一个会让插件宿主崩溃的路径**

现象：`magpie quota` 对本 provider 报 `the plugin host is gone` / `exit status 1`，
卡片显示「剩余额度未知」，**且崩溃后 provider 同时不可用**。

根因：额度接口 `DescribeUserBillingStatus` 走 `node:https` 直连时，响应头已到、读 body 时被
`socket hang up`。这个错误发生在 `directRequest` resolve 之后，`req.on("error")` 监听已被
清理，没人接 → `unhandled 'error'` → 宿主退出。对话接口不触发（它走的是流式读、路径不同）。

改法：`usage` 钩子**不再发任何网络请求**，静态返回 magpie 的 text 窗口
（`{ name, used: 0, remaining: 100, display: "免费 · 10 次/分钟", text: true }`，
与 chatbox-bulk / loomy 的写法一致）。

为什么这是如实的：这四个产品线的 AI 助手本来就是免费功能（套餐 `hunyuan_ai` 1000 次/月，
实测计数长期为 0，真实约束是 10 次/分的限流）。**不编任何数字**：text 窗口不带 `limit` / `unit`，
magpie 不会渲染成进度条。

- 未登录也返回同一窗口（产品事实，不依赖账号状态）
- 不解析凭据（`parseBilling` / `billingHeaders` / `csrfCode` 保留为纯函数，测试照旧）
- `tests/usage.test.mjs` 重写：8 条网络断言 → 6 条契约断言（静态 / 不碰网络 / 不读凭据）

验证：`node --test`、`node scripts/check.mjs` 全绿；`magpie quota` 不再报 host gone。

## 0.4.4 — 2026-12-02

### 文档

- 安装命令从本地路径改为 `magpie plugin add github:cat-clash/magpie-orcaterm`：本地路径安装的目录会被 magpie 清空（实测事故），且他人 clone 不到
- 新增「同一后端的其他 provider」互链表：四个插件共用 lightai 后端与额度池，可同时安装


**提速：定位「很久不出字」的真实开销，去掉两处白付的延迟**

实测（网关 `/v1/chat/completions` 流式，`curl -w time_starttransfer`）：

| 改动前 | 改动后 | 说明 |
|---|---|---|
| TTFB 恒为 3.0 秒 | 仍是 3.0 秒（宿主内） | 这 3 秒是 **宿主→代理的 CONNECT 握手 + 代理端远程 DNS**，不是插件逻辑 |
| 直连预算 3 秒 | 800 毫秒 | 宿主里直连连不出去，预算给大了就是每请求白等 |
| `connection: close` | 已去掉 | 它让 keepAlive 失效、每次多一次 TLS 握手，且对 ECONNRESET 无帮助 |

附带两处结构性改进：

- **传输偏好落盘**（`~/.magpie-orcaterm/net-state.json`）：magpie 每请求冷启动插件宿主
  （KNOWN_ISSUES 陷阱 #23），内存状态存不住 —— 之前粘性选择完全没生效。
- **DoH 解析 + IP 缓存**：本地 DNS 在宿主里不可用时，经 DoH 解析一次并缓存 IP，
  直连时连 IP、`Host` 与 SNI 仍用域名（漏 Host 会被 CDN 回 418，已踩过）。

结论（诚实版）：**上游首字延迟 5~20 秒才是「很久不出字」的大头**，插件侧只剩这 3 秒代理握手；
换一个延迟低的 Clash 节点能直接把这 3 秒压下来。

验证：`node --test` 225/225、`check` 83/83；流式 4 连测 TTFB 稳定 3.00–3.01 秒，无报错。

## 0.4.3 — 2026-12-01

**图标换成 OrcaTerm 官方 favicon（矢量内嵌）**

- 取自官网 `<link rel="icon">` 指向的 `favicon.d6ced2b3.svg`（`cloudcache.tencent-cloud.com/qcloud/orcaterm/website/`）
- 以 `data:image/svg+xml;base64,…` 内嵌进 `package.json` 的 `magpie.icon` 与 `src/context.mjs` 的 `ICON`
  （两处必须逐字一致：前者决定插件卡片，后者决定运行时）
- 6.3 KB SVG → 8.5 KB data URI，远低于 1 MB 上限；矢量在 24/32/48/64 px 下都清晰
- 顺手把那条只认 PNG 的测试放宽到 `data:image/(svg+xml|png)`：magpie 的 ownIcon 两种都收

验证：`node --test` 225/225、`check` 83/83；用 Chrome 渲染 24/32/48/64 四档截图确认无糊边。

## 0.4.2 — 2026-12-01

**`ORCATERM_LOGIN_MODE=console`：命令行也能切到控制台链路**

问题：magpie CLI 的 `magpie plugin login <provider> <method>` **只认 `type === "oauth"` 的那一条**方法，
而控制台会话方法是 `type: "auto"` —— 命令行根本喂不进去（`magpie: not an oauth method`），
只能开 GUI 点。

做法：`wechatMethod.authorize()` 里加一条委派 —— `ORCATERM_LOGIN_MODE=console` 时整条交给
控制台链路（复用 `qrMethod.authorize()`，读 `uin`/`skey`，有效期数天）。用法：

```powershell
$env:ORCATERM_LOGIN_MODE = "console"
magpie plugin login orcaterm oauth

```

另外记两条实测结论（都写进 README 了）：

- **微信 OAuth 的 token 不能自助续期**：到期后调 `OAuthRefreshToken` 返回 `RATE_LIMITED`，
  只能重扫码；有效期 2 小时。适合偶尔用、或对权限面敏感的场景。
- **控制台 cookie 有效期数天**、无需续期，代价是权限面等同整个腾讯云控制台。日常用建议这条。

验证：`node --test` 225/225、`check` 83/83；真机走网关 `POST /v1/chat/completions`
→ **3 秒**返回 `{"content":"收到"}`（对比 OAuth 链路 13.7 秒）。

## 0.4.1 — 2026-12-01

**微信 OAuth 链路彻底跑通：不再多换一次 JWT，账号只留一条**

真机结论（三次扫码定位）：

1. **扫码和 code 捕获一直是好的** —— 本地页 `postMessage` 与 CDP `Fetch.requestPaused` 两条路都拿到过 32 字符 code。
2. **坏在「换 JWT」这一步**：微信 OAuth 的 `accessToken` **本身就是 Bearer**
   （参考实现 ref-orcaterm 的 `bearerOf(auth)` 直接用它）。拿它去调 `OAuthIssueAccessToken`
   只会得到 `VERIFY_USER_FAILED | OAUTH_SESSION_REQUIRED` —— 这就是为什么白扫了两遍码。
3. 顺带修掉 `OAuthIssueAccessToken` 的 base：必须与签发 `ot_session` 同域（orcaterm.com）。

宿主网络抖动（ECONNRESET）这轮补完：

- `directRequest` 直连加 **3 秒预算**，超时即换宿主代理
- 回退目标从 `directFetch`（会剥代理，DNS 就废了）改成 `globalThis.fetch`（DNS 交给代理解析）
- `httpFetch` 整体最多 **3 轮**重试（直连优先 → 代理）；单次尝试在宿主里 30~70% 失败
- 新增 `ORCATERM_LOGIN_MODE=capture`：强制走本地扫码页（CDP 那条在某些环境渲染不出二维码）

上下文声明可调（回应「请求超出其 128K 上下文 · 已跳过」）：

- `ORCATERM_CONTEXT_TOKENS` 统一覆盖声明值；`ORCATERM_TRIM_CHARS` 覆盖裁剪阈值
- 128K 是参考实现共同声明的值，不是模型撑不住；上游服务端实测能吃约 120 万字符的请求体

验证：

- `node --test` 225/225、`node scripts/check.mjs` 83/83
- OAuth 账号直连上游 HTTP 200（1029 字符 JWT，4.4s）
- 走 magpie 网关真机：`POST /v1/chat/completions`、`model=orcaterm/deepseek-v4-flash`
  → 13.7s 返回 `{"content":"收到"}`（`finish_reason=stop`，信封已剥离）
- 账号库只剩一条：`OrcaTerm·微信`（`kind=oauth`，权限面仅 OrcaTerm，不含 CVM / 账单 / API 密钥）

## 0.4.0 — 2026-12-01

**定位并修掉「宿主内偶发 5 秒 ECONNRESET」—— 移植 directnet 直连层**

根因（两层，都不是插件业务逻辑的问题）：

1. **Bun 在启动阶段把代理配置固化进全局 fetch**，运行时 `delete process.env.HTTPS_PROXY` 无效。
   代理一抽风，本插件所有外发请求在约 5 秒后 `ECONNRESET`。
   实测对照：同一份代码、同一时刻，进程外 18/18 全通，宿主内 30~70% 被重置。
2. 改走 `node:https` 后又暴露第二层：**magpie 宿主进程里本地 DNS 解析失败**
   （`getaddrinfo ENOTFOUND lightai.cloud.tencent.com`），而进程外直连 HTTP 200。

修法：移植 cat-clash/magpie-marvis-final 的 `src/marvis/directnet.mjs` 为 `src/net.mjs`
（同一作者、同一类问题），并加一层自适应：

- 默认 `node:https` + **显式 agent** 直连（显式 agent 才能绕开 Node ≥24 的 `NODE_USE_ENV_PROXY`）
- 只在 `ENOTFOUND` / `EAI_AGAIN` 时**回退到 fetch + 剥代理变量**（DNS 交给代理解析）
- `ORCATERM_TRANSPORT=https|fetch` 可强制选择；`__setHttpFetchForTest` 给单测注入

验证：`node --test` 224/224、`check` 83/83；真机 6 连测 4/6，**失败形态已从 ECONNRESET 变成上游慢**
（`no answer in 14s`，magpie 自己的测试超时），说明连接层已修好。

## 0.3.0 — 2026-12-01

**微信 OAuth 链路真正打通（权限面仅 OrcaTerm）**

- 之前 `captureAuthorize` 把 `exchangeWechatCode` 拿到的 **ot_session 直接当 access** 存进 creds，
  而 loader 会把它当 `Authorization: Bearer` 打 `/assistant/chat` —— 上游不认（`NEED_UIN_AND_SKEY`），
  所以那条链路一直是「扫完码说登录成功、一请求就 401」。
- 现在补上缺的那一步：`ot_session` → `POST /cgi/api?action=OAuthIssueAccessToken` → **JWT**，
  `access` 放 JWT、`refresh` 放 ot_session（续期就是再换一次，不用重扫）。
- oauth 链路的请求头补 `x-product: orcaterm`（ref-dsh-proxy 的配方）。
- 方法顺序改为推荐序：`wechat`(oauth) → `cookie`(code) → `console`(auto) → `import`(auto)；
  控制台扫码从 `oauth` 降为 `auto`，并且**没有 Chromium 时明确报错并指向微信那条**，
  不再偷偷换成别的链路。

验证：`node --test` 224/224、`node scripts/check.mjs` 83/83；
真机 `GET https://orcaterm.com/oauth/wechat/config` 返回 `appid=wx56e519… state=ea357f73… redirect=/oauth/wechat/bridge`（协议通）。
扫码那一步需要人工，命令：`magpie plugin login orcaterm oauth`。

## 0.2.0 — 2026-12-01

**图片输入 + 上游动作信封剥离（真机验证通过）**

### 图片

- `files[]` 形状按 ref-dsh-proxy 的实测改为 `{ name, mimeType, bytes(裸 base64), details:{acp:{type:"image",mimeType}} }`；
  之前的 `{name,type,url}` 是错的 —— 上游只认 `bytes`，不认 `uri` 或远端 URL。
- 限额按实测：单张 10 MB、最多 10 张、总量 50 MB、MIME 白名单 png/jpeg/webp/gif；超出一律丢，不把请求撑爆。
- 模型门控改为**白名单**：只有 `DeepSeek-V4.1-Flash`、`Kimi-K3` 声明 `attachment: true`；
  `GLM-5.3` 收图直接 400、`Hy3` 收下但没视觉（实测），对它们主动丢图。

### 信封

- 上游把答案包进自己的 ACP 消息：`{"action":"completion","taskCompletion":"…"}`，
  有时还带 ```` ```json ```` 围栏。原样透给 OpenAI 客户端 = 用户看到一坨 JSON（kimi-k3 实测就是这样）。
- 新增 `unwrapAnswer` / `stripTrailingEnvelope` / `stripAnswerEnvelope`，流式与非流式共用；
  流式只在真出现信封开口时才刹车（普通回答的增量边界不变），围栏包的信封整体按住到流结束再判定。

### 验证

- `node --test` 223/223、`node scripts/check.mjs` 83/83
- 真机（本机 Pillow 生成「ORCA 42」PNG）：
  · `kimi-k3` → `ORCA 42`，无信封残留，6.7s
  · `deepseek-v4.1-flash` → `ORCA 42`，无信封残留，3.3s
  · `glm-5.3` → `files=0`（被门控丢掉），模型如实说看不到图
  · 非流式聚合同样返回 `ORCA 42`

## 0.1.2 — 2026-11-30

**真机链路按参考实现补齐 + 连接重置兜底（magpie 里 chat 从 33% 提到 75%+）**

- cookie 链路 URL 补上 skey 派生的 `csrfCode`（ref-orcaterm 的 DJB2 算法）；oauth 链路留空
- `maxConcurrency` 2 → 1：ref-orcaterm 明确「OrcaTerm 额度按账号共享，同时只能有一个在飞」
- 节流闸从固定 6 秒间隔改成**令牌桶**（容量=一分钟配额，按 `minIntervalMs` 回令牌）：
  允许瞬时突发、保住每分钟均值，不再让每二次请求白等 6 秒（撞上宿主 24 秒超时）
- 连接级错误（ECONNRESET/EPIPE/UND_ERR_SOCKET）重试 1 → **3 次**、退避 250→500→1000ms，
  参考 dsh-proxy 的 `maxRetries + 600*2^attempt`；HTTP 状态码（429/401）不重试
- 新增 `ORCATERM_DEBUG_FILE` 诊断日志（env 门控，记录 URL/头名/尝试次数）

实测证据（2026-11-30 本机）：「直连 10/10 全 200、magpie 内偶发 5.0s 整断连」——
失败发生在发出后 5.0–5.4 秒、连续尝试都在同一窗口，直连几乎不复现；
判断为宿主环境与上游之间的连接抖动，参考仓库（hey7195）同样标注「偶发空回复：上游抖动，重试即可」。
重试×3 后连测 8 次真机：6/8（此前 2/6、1/6）。

## 0.1.1 — 2026-11-30

**登录真的能用了：四处实测出来的 bug 一起修**

- **读不到 cookie**：`cookies()` 原来走 `Network.getCookies`（页面会话级），在真实 profile 上实测返回 **0 条**；浏览器级 `Storage.getCookies` 同一 profile 返回 59 条含 `uin`/`skey`。改为浏览器级优先、Network 版兜底。
- **读到也不认**：`pickConsoleCreds` 把 30 个腾讯域 cookie 拼成一条串再解析，而 `.cloud.tencent.com` 与 `.cloud.tencent.cn` 各有 `uin`/`skey` → 重复键被严格解析器判废。改为按名字精确取、按域名优先级挑。
- **skey 被判成占位符**：原字符集不含 `*` `@` `!`，而真实 skey（44 字符）会含这些。放宽为「不含空白 / 分号 / 引号」，另加独立占位符判据。
- **不再干等 300 秒**：实测 `orcaterm.ai/terminal` 只发 `ot_sid`，**铸不出** `__Secure-ot_session`（那条链路要 OrcaTerm 自己的微信 OAuth）。改为给 8 秒宽限，拿不到立即用控制台 cookie 返回。

验证：`node --test` 205/205，`node scripts/check.mjs` 83/83；端到端 `callback()` 返回 `kind=cookie`、access 68 字符、账号 `OrcaTerm·控制台`。

# 变更记录

格式：每个版本一节，`## <版本> — <日期>`。一节里三段，按「问题 / 做法 / 验证」写，
只写能被人复核的东西。不复述代码，不写「优化了体验」。

## 0.1.0 — 2026-11-30

### 问题

腾讯云 OrcaTerm（遨驰终端）内置 AI 助手没有公开接口文档，但它是本工作区里少数能拿到
稳定额度（`hunyuan_ai`，免费版 1000 次/月）的国产模型出口。要把它接进 magpie 当 provider，
必须自己解决四件事：

1. **鉴权面比想象中窄**。`/assistant/chat` 只认控制台 SSO 的 `uin` + `skey`；
   缺一个回 `NEED_UIN_AND_SKEY`，两个都在但值为假回 `VERIFY_SKEY_UIN_FAILED`。
   `Authorization: Bearer <ot_session>` 在这条路径上不被认。
2. **HTTP 状态码恒为 200**。限流（`code: 429`）、登录态失效（`code: 10050000`）、
   参数错全藏在 body 里，只看 status 的健康检查必然假绿。
3. **SSE 有三套正文来源**：`content`（增量）、`reasoningContent`（思考增量）、
   `fullContent`（**累计全文**）。第三套不换算成增量就会整段重复。
4. **文档与源码必然漂移**。端点、8096 这个输出上限、6000ms 这个间隔，改一次代码就
   要记得改一次 README；漏了没人发现，直到用户按文档配错。

### 做法

- 入口 `index.mjs` 只做装配，六个钩子分文件放 `src/hooks/`：
  `config`（静态 9 个模型，未登录也有）、`auth.methods`（三种签入方式）、
  `auth.refresh`（合并语义）、`auth.loader`（请求/SSE 翻译 + 错误分流 + 节流）、
  `auth.usage`（`hunyuan_ai` 额度）、`provider.models`。
- 入口只导出**一个**函数，其余挂在 `_internal` 对象上 —— magpie 把每个导出函数都当成一个插件。
- 凭据两代链路并存：`metadata.kind === "oauth"` 走 `Authorization: Bearer`，
  `kind === "cookie"` 走 `Cookie: uin=…; skey=…`。新链路（`__Secure-ot_session` →
  `OAuthIssueAccessToken` → 2 小时 JWT，可续期）为默认，旧链路只作兜底 —— 差别不只是
  过期时间，旧链路的权限面是整个腾讯云控制台。
- system 不再只拼进 `input.input`：上游有一个**未公开**的高优先级槽位 `emphasisPrompt`，
  内容被拼到服务端系统提示词后部，才压得过 OrcaTerm 的出厂人设。前缀方案留作兜底。
- 工具桥三档（`off` / `safe` 默认 / `all`）把客户端工具映射到上游原生工具名；
  上游实际意图（反问 / 请求执行 / 终答）与「哪些工具没映射上」通过
  `X-OrcaTerm-Action`、`X-OrcaTerm-Bridge`、`X-OrcaTerm-Unsupported-Tools` 三个响应头透出 ——
  不回显的话，反问会被客户端当成终答。
- `max_tokens` 超过 8096 自动夹紧、不发上游；超 20 万字符的 transcript **一次裁到 10 万**
  （不是裁到阈值边缘，免得每个请求都触发一次裁剪），`system` 永不丢；429 响应带
  `Retry-After`，magpie 才会换号而不是反复打同一个号。
- `scripts/check.mjs` 把上述约定写成断言：入口形状、`provider id`、模型数 = 9、
  README 的两个生成块与 `src/context.mjs` 逐字比对（正则抽值，**抽不到就 fail**，
  不静默兜底）。`--write` 按源码重写 README 的两张表，避免手抄。
- `INTEGRATION.md` 记录四个参考反代仓库（`dsh` / `py` / `go2` / `bridge`）加一个
  magpie 骨架（`mag`）的取舍：进了什么、为什么进，没进什么、为什么不进。

### 验证

```bash
node scripts/check.mjs     # 交付面自检（出口 0 = 全绿；项数看它自己打印）
node --test                # 纯单元测试，不联网
```

- 上述两条在 `windows-latest` 与 `ubuntu-latest` × node 22 上各跑一遍（`.github/workflows/ci.yml`）。
- 鉴权判据、HTTP 恒 200、三套 SSE 正文来源都是从上游实测返回里得出的，不是推断；
  实测时间与原始返回见 `SPEC.md` 第 1 节。
- 已知未覆盖：真凭据打一次上游（自检不联网）、429 真实命中、工具桥 `all` 档的远端语义。
