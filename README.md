# 腾讯云 TokenHub · magpie / OpenCode 供应商插件

> `1.0.3` · provider id 固定为 **`tokenhub`** · 展示名 **TokenHub**
>
> 本文档只描述**当前代码**的行为。版本变更历史见 [`CHANGELOG.md`](./CHANGELOG.md)，
> 各家反代仓库的方案取舍见 [`INTEGRATION.md`](./INTEGRATION.md)。

> ⚠ **本插件是非官方插件**：与腾讯云、OrcaTerm 官方无关，也没有得到任何形式的授权或背书。
> 它调用的是腾讯云 TokenHub（`lightai.cloud.tencent.com`）**未公开**的助手接口，官方随时可以改、
> 可以封。上游协议会变，改版即瘫，用它就要接受这一点。

---

## 1. 一句话定位

把腾讯云 TokenHub（`lightai.cloud.tencent.com` 这个**多产品共用**的 AI 对话后端）接成
OpenAI 兼容端点，让 magpie / OpenCode 把 9 个免费模型当成一个普通 provider 用；
一个 provider 同时覆盖 **orcaterm / ssl / cvm / lighthouse 四条产品线**，撞上单条产品线的
限流时自动换道。

它做的事只有三件：

1. 把 OpenAI 的 `chat.completions` 请求翻译成上游 `/assistant/chat` 的形状；
2. 把上游 SSE 里三套正文来源（`content` / `reasoningContent` / `fullContent`）翻译回
   OpenAI 的 `chat.completion.chunk`；
3. 把上游**恒为 HTTP 200** 的错误信封（`code: 429` / `code: 10050000` / `NEED_UIN_AND_SKEY` …）
   翻译成下游认识的错误，并带上 `Retry-After`。

不做的事：不代理终端、不代理 SSH、不碰 CVM 与账单、不写第二个凭据文件（凭据只落 magpie 的
`plugin-auth.json`）。

### 1.1 四条产品线，一个后端、一个额度池

| agent | 产品线 | 说明 |
|---|---|---|
| `orcaterm` | 遨驰终端（默认） | 实测最久、回归用例最多的一条；OAuth 续期 / cookie / 额度窗格 / 宿主存活硬化都在这里验过 |
| `ssl` | SSL 证书控制台 | 同一个后端，只换 URL 上的 `name=` |
| `cvm` | 云服务器 CVM | 同上 |
| `lighthouse` | 轻量应用服务器 | 同上 |

- **`?name=<agent>` 是唯一的切换点**：四条线共用同一后端、同一套鉴权、同一个
  `hunyuan_ai` 额度池（1000 次/月，账号级**单池**）。写错 agent 名（瞎编）上游会回「服务繁忙」。
- **限流是按 agent 各一条道**（10 次/分/agent），所以换道能立刻再打，但**不会**多出额度。
- 用同一个账号装多个单产品线插件（magpie-orcaterm / magpie-ssl / magpie-cvm / magpie-lighthouse）
  也能达到同样效果；本插件把四条线收进**一个** provider，省掉四份配置与四张卡片。

### 1.2 相对单产品线插件（magpie-orcaterm 谱系）多了什么

1. **四 agent 全开 + 模型 id 前缀选道**：`ssl/glm-5.3`、`cvm/TokenHub/kimi-k3`。
   显式写了前缀就 **pinned**，不自动轮转（见第 5 节）。
2. **429 自动换道轮转**：车道键是 `账号|agent`，某条道被限流立刻换下一条
   （基础顺序 `orcaterm → ssl → cvm → lighthouse`，发送前再按「冷却中 → 还要等多久」重排，
   健康道永远排前面），全部撞墙才透 429，并带诊断头
   `x-tokenhub-agents-tried` / `x-tokenhub-agent`。四条道**全在冷却**时立刻回 429 +
   `Retry-After`（不干等、不二次罚）。只在「还没往客户端写任何字节」的阶段轮转。
3. **会话 cid 按 agent 分格**（`cid-<uuid>-<agent>`）：换道不会把两条产品线的上下文串在一起。
4. **继承 orcaterm 谱系的全部硬化**：上游 `Retry-After` 透传、chat POST 绝不做连接级重试
   （防双倍计费）、进程级 transport reset guard、终局认证码全集、429 优先于鉴权码判定、
   SSE 整行锚定 `[DONE]` + 未闭合 JSON 花括号按住、ask/review 信封解包、五模态布尔写全、
   `free:true`、URL 去查询串（`csrfCode` 是凭据派生物，绝不进日志/错误文案）。
5. **并发默认 1（实测结论，不是保守）**：`auth.maxConcurrency` 读 `context.MAX_CONCURRENCY`，
   默认 1，与 `package.json` 的 `magpie.maxConcurrency`（**静态声明恒为 1**）一致。
   实测（2026-11-30）并发 2 时上游 5 秒后断连并发中的那个（ECONNRESET），改回 1 后连测 6 次全过；
   额度是账号级单池，并发不产生额度。车道轮换是**同一请求内顺序换道**，不靠并发，所以 1 不损失轮换收益。
   要临时放开就设 `TOKENHUB_MAX_CONCURRENCY=2..4`（夹到 4，非法值回退 1；旧名
   `ORCATERM_MAX_CONCURRENCY` 照旧生效）。门禁只校验静态声明，细节见 5.5。
6. **环境变量新名优先、旧名回退**：`TOKENHUB_*` 优先，`ORCATERM_*` 照旧生效（老配置不用改）。
7. **不提供 MCP 工具**：插件只做 provider（config / auth / provider 三个钩子），
   不往 magpie 里注册任何 `tool`。诊断信息看日志与错误文案，别指望模型去调工具。

---

## 2. 安装

```bash
# A. 从 GitHub 安装（推荐）
magpie plugin add github:nircikt/magpie-tokenhub
magpie plugin login tokenhub          # 选任意一种登录方式
magpie provider on tokenhub           # ← 必须在 login 之后
magpie provider test tokenhub         # 出字验证

# B. 从本地路径安装（改代码/离线时用）
magpie plugin add "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-tokenhub"
magpie plugin login tokenhub
magpie provider on tokenhub
```

> **顺序不能反**。magpie 只把「至少拿到过一个账号」的插件 provider 写进 `providers.json`，
> 所以 `plugin add` 之后立刻 `provider on` 会报 `no provider "tokenhub"` —— 不是插件坏了，
> 是还没登录。先 `plugin login`，再把开关打开。

安装/升级注意：

- **`plugin off/on`、重装、以及任何一次 magpie 重启，都可能把 provider 置成 `off`**，
  之后请求全部 404。每次操作完都要 `magpie provider on tokenhub` 复核。
- 升级用固定 SHA 更稳：`magpie plugin add github:nircikt/magpie-tokenhub#<sha>`；
  装完核对 `magpie plugin list` 显示 1.0.3（只对 pin 不对版本号时容易装到旧内容）。
- 重装不会丢登录态：凭据按 provider id（`tokenhub`）存。

---

## 3. 登录：三种凭据形态、三代链路、四个入口

### 3.1 凭据三代链路（权限面与有效期完全不同）

| 凭据来源 | 换取方式 | 有效期 | 权限面 |
|---|---|---|---|
| `__Secure-ot_session`（`orcaterm.com` / `orcaterm.ai` 域，**默认**） | `POST https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken` 换 `AccessToken`（JWT），之后 `Authorization: Bearer <JWT>` | 2 小时，**可自动续期**（再调一次同接口，不用重新扫码） | **仅 OrcaTerm**（不含 CVM / 账单 / API 密钥） |
| 微信扫码（`client:"desktop"` 桌面端同款） | `GET /oauth/wechat/config` → `open.weixin.qq.com/connect/qrconnect` → `POST /oauth/wechat/exchange`（body 必带 `client:"desktop"`）→ `accessToken` + **长效 `refreshToken`**；续期 `POST /cgi/api?action=OAuthRefreshToken` 发 `{refreshToken}` | access 2 小时；refreshToken **长效**（形状 `<jti>.<1-6位数字>.<43字符base64url>`，首段必须等于 access JWT 的 `jti`） | **仅 OrcaTerm** |
| 腾讯云控制台 `uin` + `skey` cookie（**兜底**） | 直接放进 `Cookie:` 头，没有换取步骤；`csrfCode` 由 skey 现算（DJB2 变体：`h=5381; h=h*33+c; h&0x7fffffff`） | 跟着控制台登录态走（数小时级），**无续期**（`expires=0`），只能重新登录 | **等同整个腾讯云控制台登录态**：CVM、账单、API 密钥全部在内 |

结论与用法：

- **默认走新一代**：`metadata.kind === "oauth"` → `Authorization: Bearer`，权限面仅 OrcaTerm。
- **2 小时掉线的根治点是长效 `refreshToken`**：只有 exchange 带上 `client: "desktop"`，
  上游才会多发那枚可反复使用的 refreshToken；不带就是网页端行为（refreshToken 只是
  accessToken 副本），2 小时后 `OAuthRefreshToken` 一律回 `SESSION_EXPIRED`。
  **老账号需要重新扫码一次**才能拿到长效凭据。
- **控制台 cookie 只作兜底**：它不是「过期快」，而是**等同腾讯云控制台登录态** ——
  泄露一次，损失远超「AI 额度」。真要用，请用独立的、没绑支付方式、没开 API 密钥的子账号。
- 两种 cookie 名（`__Secure-ot_session` / `__Secure-otSession`）都认，归一化时大小写都处理。
- 上游 `/assistant/chat` 只认 `uin`+`skey` 或 `OAuthIssueAccessToken` 换来的 JWT；
  把 `ot_session` 直接当 Bearer 会被拒（`NEED_UIN_AND_SKEY`）。

### 3.2 四个登录入口（默认走最安全的那条）

| 方式 | 需要什么 | 说明 |
|---|---|---|
| **微信扫码**（`wechat`，`oauth`，默认） | 手机上的微信 | 插件起本地小页（自带二维码）或驱动浏览器 → 扫码 → code 换 `ot_session` → 再换 JWT。**权限面仅 OrcaTerm**，2 小时自动续期。不需要 Chromium（没有浏览器时自动退回本地页） |
| **粘贴 Cookie**（`cookie`，`api`） | 任一已登录的浏览器 | 两种都能粘：`uin=…; skey=…`（控制台会话，权限面大）或 `__Secure-ot_session=…`（新一代，权限面小） |
| **从控制台会话导入**（`console`，`auto`） | 本机装了 Chrome / Edge | 起隔离 profile 的浏览器，让你在里面扫腾讯云的码，然后读 `uin`/`skey`。**权限面是整个腾讯云控制台**，仅在前两条走不通时用 |
| **从本机浏览器导入**（`import`，`auto`） | 本机浏览器里已登录过 | 读隔离 profile 里已有的登录态，不需要再扫（日常浏览器的 cookie 是 App-Bound 加密，读不出） |

登录成功后：

- 卡片上的账号名是 `accountId`：OAuth 链路为 `TokenHub·<昵称>`（没有昵称时取 `uid` 前 8 位），
  控制台链路为 `TokenHub·控制台 <uin>`；去重靠 `uid`（OAuth 用上游 `userId`，控制台用 `uin:<uin>`）。
- 额度卡片显示的是**静态「免费」**文本窗格（`{ name: "AI 问答", display: "免费", aside: true }`）：
  额度钩子**不发网络请求** —— 实测额度接口在直连时报 `socket hang up` 会让**整个插件宿主退出**，
  而那个数字对用户没有决策价值（`hunyuan_ai` 是 1000 次/月的池子，真实约束是 10 次/分的限流）。
- 凭据过期由 `auth.refresh` 续期。OAuth 链路（`kind: "oauth"`）能自己续；
  控制台 cookie 链路（`kind: "cookie"`）续不了，只能重新登录。

---

## 4. 模型表（9 个）

**上游 id 必须带命名空间前缀**：`glm-5.3` 会被上游拒成 `LLM(glm-5.3) is not loaded`，
`TokenHub/glm-5.3` 才通。表里第一个反引号列就是发给上游的 `model`。

<!-- BEGIN GENERATED:model-table 由 scripts/check.mjs 生成，勿手改 -->
| 上游 model | 展示名 | 思考 | 上下文 |
|---|---|---|---|
| `TokenHub/deepseek-v4-pro` | Deepseek-V4-Pro Free | ✓ | `128000` |
| `TokenHub/deepseek-v4-flash` | DeepSeek-V4-Flash Free | — | `128000` |
| `TokenHub/deepseek-v4.1-flash` | DeepSeek-V4.1-Flash Free | — | `128000` |
| `TokenHub/glm-5.3` | GLM-5.3 Free | ✓ | `200000` |
| `TokenHub/glm-5.3-flash` | GLM-5.3-Flash Free | — | `200000` |
| `TokenHub/glm-5.2` | GLM-5.2 Free | — | `200000` |
| `TokenHub/kimi-k3` | Kimi-K3 Free | — | `256000` |
| `Hunyuan3/hy3` | Hy3 Free | ✓ | `256000` |
| `Hunyuan3/hy4-preview` | Hy4-preview Free | ✓ | `256000` |
<!-- END GENERATED:model-table -->

- 上表的顺序与 `src/context.mjs` 的 `modelSpecs()` 一致，`scripts/check.mjs` 会逐行比对，
  手改这张表会让自检变红。改表请改源码，再 `node scripts/check.mjs --write`。
- 默认模型是 `TokenHub/deepseek-v4-flash`；空 `model` 会被归一到它
  （绝不能把空字符串发给上游，会回 `LLM() is not loaded`）。
- 别名：`deepseek` / `glm` / `kimi` / `hunyuan` / `moonshot`，以及展示名本身（大小写不敏感）。
  别名会归一成上表的 wire id，老路由不会因为改了模型名而 400。
- **旧 id 不暴露**：`qwen3` / `deepseek-reasoner` / `kimi-latest` / `hunyuan-turbos` 在界面上
  选不到。它们在上游可能还能打，但那是绕过产品 UI 调用，判定异常的风险归调用方 ——
  所以 `config` 钩子会把它们从用户配置里删掉，其余未知条目原样保留。
- **上游没有模型列表接口**（`/v1/models` 404）：这张静态表就是权威，新增模型得改代码。
- 额度是**单一池**：9 个模型共用账号的 `hunyuan_ai` 额度，不按模型区分。
- 上下文声明可用 `TOKENHUB_CONTEXT_TOKENS` 统一覆盖。声明值只是给宿主拦请求用的：
  magpie 会按**声明值**拦「请求超出其 N K 上下文 · 已跳过」，那是声明太小，不是模型撑不住。

---

## 5. agent 与 429 自动换道

### 5.1 怎么选道：模型 id 前缀

```
tokenhub/TokenHub/glm-5.3      → 默认 agent（orcaterm）
tokenhub/ssl/TokenHub/glm-5.3  → agent=ssl
tokenhub/cvm/TokenHub/kimi-k3  → agent=cvm
tokenhub/lighthouse/glm-5.3    → agent=lighthouse
```

- 首段必须是 `AGENTS` 里的名字才算 agent 前缀。`TokenHub` / `Hunyuan3` 是**具名空间**，
  不是 agent，所以 `tokenhub/TokenHub/glm-5.3` 与 `TokenHub/glm-5.3` 等价。
- 未知 agent 名不猜，回退默认 agent。
- 默认 agent 可用 `TOKENHUB_AGENT` 指定（非法值回退 `orcaterm`）。

### 5.2 pinned 语义：写了前缀就钉住

显式写了 agent 前缀（例如 `ssl/glm-5.3`）= 用户指定走这条产品线，**不自动轮转**。
这条道被限流就直接回 429（带 `Retry-After`），不会偷偷换到别的产品线。

### 5.3 轮转规则（只在还没开始写字节时发生）

- 基础顺序：**首选 agent 打头**，其余按 `orcaterm → ssl → cvm → lighthouse` 补全；
  真正发出去之前再按 `rankLanes()` 重排一次：**冷却中的道排最后**，其余按 `pacer.eligibleIn()`
  （还要等多久才够一个令牌）升序，等长时保留基础顺序（稳定排序）。pinned 或关掉轮转时不重排。
- 触发条件：该道回 `code: 429` / 限流 / 额度类文案（`isRateLimit`）。
- **一旦开始往客户端写字节（流式响应已 return），就不再换道** —— 协议上不可能把已经发出去的
  SSE 帧撤回。轮转只发生在 peek / 聚合阶段。
- 全部道都撞墙：把最后一次的 429 透给宿主，`Retry-After` 优先用上游权威值
  （响应头或 body 里的整秒 / HTTP-date；拿不到回退 60 秒），并带诊断头：

| 诊断头 | 含义 |
|---|---|
| `x-tokenhub-agents-tried` | 本次请求已经试过、且都被限流的 agent 列表（逗号分隔） |
| `x-tokenhub-agent` | 最后一条被限流的 agent |

- 开关：`TOKENHUB_AGENT_ROTATION=0`（或 `false` / `off`）关掉轮转，严格只走一条道。
- 某条道被限流时只罚**这条车道**（`账号|agent`），不会把整个账号标成冷却。
- **冷却中的道会被跳过，而不是先睡满 60 秒**：换道顺序按「最早可用」挑（`pacer.cooling()` /
  `pacer.eligibleIn()` 都是只读查询，不扣配额）。旧实现每次都从默认道开始、`wait()` 先睡冷却，
  导致上一请求刚撞墙的道把下一请求拖住一分钟 —— 健康道明明立刻可用
  （red-protocol 实测第二次请求 sleep 60000ms）。
  四条道全在冷却时**在发请求之前**就回 429 + `Retry-After`（取最近一条道的剩余冷却），
  不再进 `pacer.wait()` 干等；这条路径也**不二次惩罚**任何车道（冷却计时不会被重置）。
- 全部道撞墙时的终局状态**锁定 429**，不靠错误正文重新猜：`Too busy` 这类普通文案以前会被
  降成 502 并把 `Retry-After` 一起丢掉。
- 换道**不会**多出额度：`hunyuan_ai` 仍是账号级 1000 次/月单池。

### 5.4 会话 cid 按 agent 分格

请求体里的 `conversationId` 形如 `cid-<uuid v4>-<agent>`。换道时会话 id 的尾缀跟着换，
上游据此区分产品线 —— 沿用上一条 cid 等于把两条产品线的对话接到同一个上下文里。

### 5.5 并发

并发有**两处声明**，含义不同，别混在一起看：

| 声明 | 位置 | 值 | 门禁 |
|---|---|---|---|
| **静态声明** | `package.json` 的 `magpie.maxConcurrency` | **恒为 1** | `scripts/check.mjs` / `scripts/verify-release.mjs` 校验它必须等于 1 |
| **运行时值** | `src/context.mjs` 的 `MAX_CONCURRENCY`（`auth.maxConcurrency` 读它） | 默认 **1**；env 可临时放开到 2–4 | 门禁只读源码断言「默认/非法回退 1、夹取上界 4」，**不校验运行时值** |

- **静态声明恒为 1**：`package.json` 读不到环境变量，发布门校验的就是这一处。
  旧文案写的「`auth.maxConcurrency` 与 `magpie.maxConcurrency` 两处必须相等」在 env 放开之后
  已不成立 —— 现在只有静态声明是钉死的 1。
- **env 只能临时放开**：`TOKENHUB_MAX_CONCURRENCY=2..4`（夹到 4：只有四条车道，超过 4 没有意义；
  非法值或小于 1 一律回退 1）。主名是空白串时按未设处理，回退旧名 `ORCATERM_MAX_CONCURRENCY`。
- 实测依据：并发 2 时上游 5 秒后重置并发中的那个请求（ECONNRESET），改回 1 后连测 6 次全过。
  上游额度按账号共享、与官方桌面客户端共用同一个池，并发不产生额度。
- 车道轮换（`orcaterm` / `ssl` / `cvm` / `lighthouse`）是**同一请求内顺序换道**，
  不依赖并发 —— 并发 1 时轮换的全部收益照旧。
- 放开前请自测：上游对同一账号的并发连接容忍度有限，风险是 ECONNRESET。
- 单车道（账号 + agent）最小间隔默认 6000ms（`TOKENHUB_MIN_INTERVAL_MS` 可覆盖），
  四条道各有自己的 10 次/分窗口。

---

## 6. 上游协议要点（实测，不要重推）

### 6.1 请求形状

```
POST https://lightai.cloud.tencent.com/assistant/chat?name=<agent>&mode=0&csrfCode=&sseresume=true
Content-Type: application/json
```

`csrfCode` 空值也要带（cookie 链路会现算现填），`sseresume=true` 影响服务端会话恢复。

<!-- BEGIN GENERATED:upstream-table 由 scripts/check.mjs 生成，勿手改 -->
| 项 | 值 | 常量 |
|---|---|---|
| 对话端点 | `https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true` | `CHAT_URL` |
| 换 access token | `https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken` | `OAUTH_ISSUE_URL` |
| 额度（cookie 链路） | `https://api.orcaterm.cloud.tencent.com/cgi/api` | `CAPI_URL` |
| 额度（OAuth 链路） | `https://orcaterm.com` | `OAUTH_BASE` |
| provider id | `tokenhub` | `PROVIDER` |
| 默认模型 | `TokenHub/deepseek-v4-flash` | `DEFAULT_MODEL` |
| 单次输出上限 | `max_tokens` 最多 `8096`，超出夹紧不发上游 | `MAX_TOKENS_CAP` |
| 有效上下文 | `200000` 字符（约 20 万字符），超出丢中间 | `CONTEXT_CHARS_LIMIT` |
| 同车道最小间隔 | `6000` ms，即 `10` 次每分钟每车道（账号 + agent） | `MIN_REQUEST_INTERVAL_MS` |
| 其他端点 | `https://lightai.cloud.tencent.com/assistant` | `BASE_V1` |
| 其他端点 | `https://orcaterm.com` | `OAUTH_ORIGIN` |
<!-- END GENERATED:upstream-table -->

表里的对话端点以默认 agent（`orcaterm`）举例；其它三条线只换 `name=`，见 5.1。
最小间隔是按**车道**（账号 + agent）算的 —— 四条道各有自己的 10 次/分窗口。
改端点请改 `src/context.mjs`，再 `node scripts/check.mjs --write`。

```js
{
  conversationId: `cid-<uuid v4>-<agent>`,
  user: { id: <userId | "">, setting: { model: <wire id>, enableThinking, language: "zh",
          multimodal, tools: [], mcpServers: [], uiServers: [],
          approvedTools: [], approvedMCPTools: [],
          hideToolMessage: false, isNormalToolMessageIgnored: false } },
  input: { id: <uuid v4>, type: "start", input: "<transcript>", files: [],
           historyMessages: [], emphasisPrompt: "<system + 工具清单>" },
  stream: true,
}
```

硬约束（踩过就会得到看不懂的报错）：

- `input.id` 必须是 **uuid v4**，否则上游回 `Invalid inputId`。
- `historyMessages` **恒空**（填了会回显或内部错误）：历史以 transcript 形式写进 `input.input`。
- system 只有放 `input.emphasisPrompt` 才压得过上游默认人设（它是**未公开字段**，
  拼到服务端系统提示词后部）。顶层 `emphasisPrompt` 是不可枚举字段 —— `JSON.stringify`
  **不会**把它发出去，正确落点是 `input.emphasisPrompt`。
- `max_tokens` 上游硬上限 8096：超过就夹紧，**不发上游**（发了是整条 400，不是降级）。

### 6.2 图片与工具

- 图片放 `input.files[]`：`{ name: "image-N.<png|jpg|webp|gif>", mimeType, bytes: <裸 base64>,
  details: { acp: { type: "image", mimeType } } }`。只收 data URI 白名单 MIME；
  `http(s)` URL 不会被发送（上游不认 `uri`）。
- 服务端限制：单图 10MB、最多 10 张、总量 50MB；MIME 仅 png / jpeg / webp / gif。
- **图片仅部分模型支持**：实测能读图的是 `TokenHub/deepseek-v4.1-flash` 与 `TokenHub/kimi-k3`；
  `TokenHub/glm-5.3` 收到非空 `files` 直接 400（`rejected by an internal MaaS component`），
  `Hunyuan3/hy3` 收下但没视觉（同一张图两次答不同）。对不支持的模型插件会主动丢图，
  不让请求撞 400。
- **上游不执行客户端工具**：它只回 `action: "review"` 请求执行，工具本身由客户端在本机跑。
  工具桥三档见第 9 节。

### 6.3 流式（SSE）

| 字段 | 语义 |
|---|---|
| `content` | 正文增量 |
| `reasoningContent` / `reasoning`（字符串） | 思考增量；`reasoning: true` 只是布尔标记，不是正文 |
| `fullContent` | **累计全文** → 必须换算成增量；前缀不一致就整段重发 |

- 结束标记：`[DONE]` / `[ABORTED]`；`[ERROR]: …` 是错误正文。
- 行尾 `\n` / `\r\n` / `\r` 都要认；汉字可能被切在 chunk 中间（按字节缓冲后再解码）。
- `[DONE]` 必须**整行锚定**；未闭合的 JSON 花括号要按住，防止上游动作信封泄漏到正文。
- 上游常常**不发 `[DONE]` 就直接关流**：插件自己补 `finish_reason: "stop"` 与 DONE 帧。
- `stream_options.include_usage=true` 时末尾补一个 `choices: []` 的 usage 帧：
  `prompt_tokens: 0`，`completion_tokens` 按字符估（CJK 1 token/字、拉丁约 4 字符/token）——
  上游不给真实 token 数。

### 6.4 响应头与动作信封

上游的正常回答与「反问」在 body 里长得一样（`finish_reason: stop`），真实意图记在响应头里：

| 响应头 | 取值 | 含义 |
|---|---|---|
| `X-OrcaTerm-Action` | `ask` | **上游在反问**（例如「是否按这个思路开始执行？」），这不是最终答案 |
| | `review` | 上游请求执行工具，工具本身由客户端在本机跑 |
| | `done` | 正常终答 |
| `X-OrcaTerm-Bridge` | `off` / `safe` / `all` | 本次请求实际生效的工具桥档位 |
| `X-OrcaTerm-Unsupported-Tools` | 逗号分隔的工具名 | 客户端给了、但上游没有对应原生工具的工具名，如实列出 |

动作信封：`{action:"completion", taskCompletion}` / `{action:"ask", question, options}` /
`{action:"review", tool:{...mcp-server-orcaterm-oauth...}}`。插件会解包成可读正文
（completion → 正文；ask → 反问 + 可选项；review → 说明该工具只在客户端可用），
所以用户不会看到一坨 JSON。客户端看到 `X-OrcaTerm-Action: ask` 就该继续对话，
而不是把这一轮当答案收下。

鉴权失效走响应头 `x-magpie-sign-in: expired`（不塞进 body，塞进去客户端只会当普通错误文本显示）。

---

## 7. 环境变量

**`TOKENHUB_*` 优先，`ORCATERM_*` 回退**（老配置不用改）。优先级一律
`插件选项 → TOKENHUB_* → ORCATERM_* → 默认值`。

| 变量（新名 / 旧名） | 作用 |
|---|---|
| `TOKENHUB_AGENT` / `ORCATERM_AGENT` | 默认 agent（`orcaterm` / `ssl` / `cvm` / `lighthouse`；非法值回退 `orcaterm`） |
| `TOKENHUB_AGENT_ROTATION` / `ORCATERM_AGENT_ROTATION` | 429 自动换道开关：`0` / `false` / `off` 关闭（默认开）。主名是空白串时按未设处理，回退旧名 |
| `TOKENHUB_MAX_CONCURRENCY` / `ORCATERM_MAX_CONCURRENCY` | 同时允许几个请求在飞，clamp 到 1–4，默认 1（实测安全值；放开前自测上游对同账号并发的容忍度） |
| `TOKENHUB_MIN_INTERVAL_MS` / `ORCATERM_MIN_INTERVAL_MS` | 覆盖单条车道的最小间隔（默认 6000ms = 10 次/分；调小等于主动撞 429） |
| `TOKENHUB_HEAD_DEADLINE_MS` / `ORCATERM_HEAD_DEADLINE_MS`（另认 `TOKENHUB_HEAD_TIMEOUT_MS`） | 等上游**响应头**的独立 deadline，默认 12000ms（不依赖 AbortSignal：宿主经代理时偶发「连上但不给头且吞 signal」）。设 `0` 关闭；超时回 504 `upstream_timeout`，**绝不因超时重发 POST**（请求可能已计费） |
| `TOKENHUB_FIRST_FRAME_DEADLINE_MS` / `ORCATERM_FIRST_FRAME_DEADLINE_MS` | 等上游**第一帧正文**的总预算（建连 + 等头 + 首帧共用一条时钟），默认 `max(响应头 deadline, 16000)`ms。真机 TTFB 3–5s、首帧再多 1–2s，而宿主 `provider test` 的耐心是 17s —— 只有响应头 deadline 时「头到了正文不来」仍会拖过宿主上限报 `no answer`。超时回 504 `upstream_timeout` 并取消上游 reader；设 `0` 关闭 |
| `TOKENHUB_IDLE_MS` / `ORCATERM_IDLE_MS` | 流式**空闲超时**：上游发过帧之后断气多久补一个正常收尾（`finish_reason` + `[DONE]`），默认 120000ms；`0` 关闭。不取 60s 是因为深度思考模型可能几十秒没有正文帧 |
| `TOKENHUB_TOOLS_BRIDGE` / `ORCATERM_TOOLS_BRIDGE` | 工具桥档位：`off` / `safe`（默认）/ `all` |
| `TOKENHUB_DEBUG_FILE` / `ORCATERM_DEBUG_FILE` | 把每次上游请求的 URL / 头名 / 重试次数追加写进该文件（排查宿主内连接被重置） |
| `TOKENHUB_CONTEXT_TOKENS` / `ORCATERM_CONTEXT_TOKENS` | 统一覆盖所有模型的**声明**上下文（token）。不设则用每模型实测值（deepseek 128k / GLM 200k / Kimi·混元 256k） |
| `TOKENHUB_TRIM_CHARS` / `ORCATERM_TRIM_CHARS` | 插件自己的裁剪阈值（字符），默认 20 万；超过后模型会漏读中间，别当成「能塞更多」 |
| `TOKENHUB_DIRECT_FETCH` / `ORCATERM_DIRECT_FETCH` | 只对 `TRANSPORT=fetch` 生效：设 `0` 关掉「剥代理变量」 |
| `TOKENHUB_TRANSPORT` / `ORCATERM_TRANSPORT` | `https`（默认）= `node:https` 直连；`fetch` = 退回全局 fetch + 临时剥代理变量 |
| `TOKENHUB_STATE_DIR` / `ORCATERM_STATE_DIR` | 传输偏好与 DNS 缓存的落盘目录（默认 `~/.magpie-tokenhub`）。宿主每请求冷启动插件，内存状态存不住 |
| `TOKENHUB_REFRESH_LEAD_MS` / `ORCATERM_REFRESH_LEAD_MS` | 续期提前量（默认 30 分钟，上限 40 分钟） |
| `TOKENHUB_LOGIN_MODE` / `ORCATERM_LOGIN_MODE` | `capture` 强制本地扫码页；`console` 走控制台会话链路（`uin`+`skey`） |
| `TOKENHUB_LOGIN_DEBUG_FILE` / `ORCATERM_LOGIN_DEBUG_FILE` | 登录换票失败时记录上游返回码与 state/code 前 8 字符（不留全值） |

> 说明：个别项在迁移过程中只接线了一个名字（例如登录调试文件目前只读旧名），
> 以 `src/` 里的实际读取为准；两份名字都列在这里，避免老配置失效。

**为什么默认用 `node:https` 而不是 `fetch`**（实测，不是偏好）：magpie 宿主带着
`HTTPS_PROXY` 启动时，Bun 会在启动阶段把代理固化进全局 `fetch`，运行时删环境变量无效；
代理一抽风，所有外发请求会在约 5 秒后 `ECONNRESET`。`node:https` 不读那几个变量，
并且显式传 agent，两套运行时下都能强制直连。

---

## 8. 没有 MCP 工具

插件**只**注册 `config` / `auth` / `provider` 三个钩子，不注册 `tool`（1.0.3 起精简掉）。
理由：四个诊断工具的价值全在「排障时看一眼」，而同样的信息错误文案与
`TOKENHUB_DEBUG_FILE` 已经给了；留着它们等于让模型去调一个只读面板，收益为零、
维护面（schema、异常兜底、凭据脱敏）却不小。

需要看状态就：
- 模型列表 → `magpie plugin list`（显示 `tokenhub (TokenHub, 9 models)`）
- 生效配置 → 环境变量本身 + 本文第 5 节的表
- 额度 → 宿主里的 usage 窗格（`hunyuan_ai`，1000 次/月池）

---

## 9. 工具桥（off / safe / all）

上游只认自己的原生工具名，客户端注册的自定义 function 一个都进不去：

| 客户端工具 | 上游原生工具 | 档位 |
|---|---|---|
| `Bash` | `execute_command` | safe |
| `WebFetch` | `fetch` | safe |
| `Read` | `remote_read` | all |
| `Write` | `remote_write` | all |
| `Grep` | `remote_grep` | all |

- 默认 `safe`：只桥 `Bash` / `WebFetch`。
- `all` 要谨慎：`remote_read` / `remote_write` / `remote_grep` 作用于
  **OrcaTerm 连接的那台远端主机**，不是调用方本机磁盘。拿本地路径试会得到「文件不存在」——
  那是行为正确，不是 bug。
- 上游没有对应原生工具的工具名，会通过 `X-OrcaTerm-Unsupported-Tools` 如实列出。

---

## 10. 错误对照表

| 下游看到的 | 上游原始形态 | 真实原因 | 怎么办 |
|---|---|---|---|
| 401 + `x-magpie-sign-in: expired` | `{"code":500,"message":"NEED_UIN_AND_SKEY"}` | 凭据缺失或已被登出 | 重新登录；OAuth 链路续期由宿主的 `refreshLead` 驱动，不必手动刷 |
| 401 + `x-magpie-sign-in: expired` | `{"code":500,"message":"VERIFY_SKEY_UIN_FAILED"}` | `uin` 与 `skey` 不是一对（复制残了 / 已失效） | 重新扫码。别只换 `skey`，两者必须同源 |
| 401 + `x-magpie-sign-in: expired` | `{"code":"10050000","message":"Invalid or expired AccessToken"}` | OAuth JWT 过期（`code` 可能是数字也可能是数字字符串） | 走 `OAuthIssueAccessToken` 续期；续不上就重新登录 |
| 401 + `x-magpie-sign-in: expired` | `SESSION_EXPIRED` / `INVALID_REFRESH_TOKEN` / `OAUTH_SESSION_REQUIRED` / `TOKEN_EXPIRED` / `NOT_LOGIN` / `LOGIN_EXPIRED` / `UNAUTHORIZED` | 终局认证失效（续期也不可能成功） | 重新登录，不要重试 |
| 429 + `Retry-After` | **HTTP 200** + `{"code":429}` | 该条 agent 道被限流（10 次/分） | 换道（默认自动）或等 `Retry-After`；别重试同一条道 |
| 429 + `Retry-After` | 额度类文案（`hunyuan_ai` 用尽 / 次数已用完 / 余额不足） | 额度用完也归 429，不归 502 | 对 magpie 来说动作一样：换号/换道 |
| 502 | 空流、HTML 登录页、非 SSE、`[ERROR]` | 上游掉了登录态或改版（「回复永远是空的」常见于此） | 先跑 `node --test` 排除本地，再重新登录 |
| 499 | `client_closed` | 客户端取消 | 正常取消；不算上游故障，不重试 |

判定顺序（写死，别改成「先看状态码」）：

1. **先判 429**（限流 / 额度）：429 上下文里的 `invalid` / `expired` 是**限流票据文案**，
   不是登录失效；
2. 再判鉴权（`isAuthFailure` / 终局认证码）；
3. 最后才是「HTTP 200 之外的一切」。

**HTTP 200 在这里不代表成功**：上游错误全在 body 的 `code` 里，只看 `response.status`
的健康检查必然假绿。

---

## 11. 已知边界

说实话的部分，这些不是待办，是设计上的取舍：

1. **上游是未公开接口**。没有版本承诺，协议会变，改版即瘫，只能靠测试与 probe 对齐。
2. **上游没有模型列表接口**（`/v1/models` 404）。9 个模型是静态注册表，新增模型得改代码。
3. **usage 没有真实 token 数**。上游不给，`completion_tokens` 是按字符估的
   （CJK 1 token/字、拉丁 4 字符/token），`prompt_tokens` 恒 0。
4. **图片仅部分模型支持**。`TokenHub/glm-5.3` 收到非空 `files` 直接 400
   （`rejected by an internal MaaS component`）；`Hunyuan3/hy3` 收下但没视觉。
   只有 `TokenHub/deepseek-v4.1-flash` 与 `TokenHub/kimi-k3` 实测能正确读图。
5. **`remote_*` 语义是远端主机**，不是调用方本机；默认只开 `safe` 档。
6. **cvm / lighthouse 未复测 `ot_session`→JWT 与图片**：这两条线复用了 orcaterm 的鉴权与
   图片代码路径，但只做过对话实测；换到这两条线时如果登录/图片异常，先回到 `orcaterm` 交叉验证。
7. **额度是账号级单池**（`hunyuan_ai`，1000 次/月）。装多个插件、开多个 agent、提高并发，
   都不会多出额度；换道只绕开「10 次/分/agent」的限流。
8. **`emphasisPrompt` 是未公开字段**。它是目前唯一能压过出厂人设的槽位；一旦上游改掉它，
   表现为「系统提示词不生效」。兜底是把 system 拼进 `input.input` 前缀，但权重完全不同。
9. **反问会被当成终答**（如果客户端不看 `X-OrcaTerm-Action`）。协议层已透出，行为层看客户端。
10. **上游 `code` 可能是字符串**。判据一律宽容解析，两种形态都认。
11. **`[DONE]` 可能永远不来**（上游直接关流）：插件补帧，但客户端若自己等 DONE 需要容错。
12. **额度窗格是静态「免费」，不查实时用量**：额度接口在直连时报 `socket hang up` 曾让整个插件宿主
    退出，而它的数字对用户没有决策价值。所以卡片上不会显示「还剩多少次」——想知道还剩多少，
    只能看上游的 429 / 控制台。
13. **流式改写无法撤回**：上游 `fullContent` 若中途改写已发内容（非前缀变化），SSE 协议没有撤回帧，
    插件会把新全文整段重发一次（客户端会看到旧文本 + 完整新文本）。非流式（聚合）路径返回的是
    上游最终全文，不存在这个问题。内部状态永远以最新全文为准，不会再累加成 `abcxyzwxyzw!`。
14. **聊天 POST 只发一次**：`httpFetch` 只对 GET/HEAD/OPTIONS 走 direct↔proxy 多轮；
    POST/PATCH **单次发送**，只有「可证明一个字节都没发出去」（TCP/TLS 建连阶段就失败，
    `err.connected === false`）时才换链路补一次；已建连之后的 RST / 超时 / abort 一律原样抛出，
    绝不重发。旧版「连接级三轮 × 两条链路」可能把同一笔聊天补全发六次（双倍计费）。
    用户取消（abort）不计入传输失败，不会翻转落盘的链路偏好。
15. **与单产品线插件共用同一个额度池**：同时装 `magpie-orcaterm` / `magpie-ssl` 等与本插件，
    它们打的是同一个 `hunyuan_ai` 池、同样按 agent 分 10 次/分 —— 并发/重试会互相挤占。
    只想用一个 provider 时，卸掉重复的那几个。
16. **登录方法的 `authorize` 有一次必须的往返**：二维码/会话票据只能向上游要（`startWechatLogin`
    / `OAuthIssueAccessToken`），拿到之前没有可展示的 URL。所以它不是「零网络立刻返回」，
    而是「一次往返后立刻返回」，上限 20s（`AbortSignal.timeout`）。网络挂死时表现为登录面板
    空转十几秒，不是插件卡死；这一点与 SPEC 的「立刻返回」有张力，属于已知取舍。
17. **流式 429/401 只在首帧可判**：首帧之后才发现限流/掉登录，SSE 已经开了流，只能断流 ——
    客户端看到的是「回答中断」。非流式没有这个限制。

---

## 12. 故障排查

### 12.1 一直 429：先看是不是换道没生效

```powershell
# 429 响应里带这两个头：已经试过哪几条道、最后一条是谁
curl.exe -s -D - -o NUL -X POST http://127.0.0.1:<magpie 端口>/v1/chat/completions `
  -H "Authorization: Bearer <lanKey>" -H "Content-Type: application/json" `
  -d '{"model":"tokenhub/TokenHub/deepseek-v4-flash","messages":[{"role":"user","content":"hi"}]}'
```

- `x-tokenhub-agents-tried` 只有一条 = 轮转被关掉（`TOKENHUB_AGENT_ROTATION=0`）或模型 id 写了
  agent 前缀（pinned）。
- 四条都试过 = 真的都撞墙了，等 `Retry-After`。
- 额度用完也是 429；插件的额度窗格是静态「免费」（不查上游），实时判定以上游 429 与
  `Retry-After` 为准。

### 12.2 宿主动不动退出 / 报 `socket hang up`

已在谱系内修过两轮：chat POST **只发一次**（重发等于双倍计费；只有建连阶段就失败、
可证明没发出去时才换链路），以及进程级 transport reset guard（只吞 `ECONNRESET` /
`socket hang up` 这类未捕获传输错误，其它异常照旧抛）。如果仍然看到
`the plugin host quit: exit status 1`，先确认装的是 1.0.3，
再把 `TOKENHUB_DEBUG_FILE` 指到一个可写路径重放。

### 12.3 错误文案里出现 `?csrfCode=…`

不该出现。`csrfCode` 是 skey 派生的凭据：错误文案走 `redactUrl` 去查询串，
调试日志（`TOKENHUB_DEBUG_FILE`）的异常信息也走 `redactDebug`。若某处仍泄漏，
按 bug 处理，别把整段贴进工单。

### 12.4 `provider on tokenhub` 报 `no provider "tokenhub"`

还没登录。先 `magpie plugin login tokenhub`，再开开关（顺序反了必报这个）。
另外 `plugin off/on`、重装、magpie 重启都可能把 provider 置 `off`，之后请求全 404。

### 12.5 回复永远是空的

按顺序排除：① `node --test` 排除本地；② 重新登录（多半是 `ot_session` 过期）；
③ 看是不是 HTML 登录页被当 SSE（此时插件应回 502 并说明「非 SSE」，不是空 200）；
④ 换 `orcaterm` 线交叉验证，确认不是 cvm/lighthouse 未复测路径。

### 12.6 「请求超出其 128K 上下文 · 已跳过」

这是 magpie 按**声明值**拦的，不是模型撑不住。三条路：① 换窗口更大的模型
（`Kimi-K3` 256k / `GLM-5.3` 200k）；② 新开会话；③ 设 `TOKENHUB_CONTEXT_TOKENS=200000`
提高声明值（代价是超过约 20 万字符后模型开始漏读中间，长的东西该拆就拆）。

---

## 13. 隐私

- **凭据只落 magpie 的 `plugin-auth.json`**。插件不写第二个凭据文件，不打印 token，
  不把凭据发往除上游之外的任何地址（无遥测、无统计、无第三方上报）。
- **`uin` + `skey` 等同整个腾讯云控制台登录态**。谁拿到它，谁就能操作你账号下的 CVM、账单、
  API 密钥 —— 不是「只能聊天」。所以建议只用扫码凭据（权限面仅 OrcaTerm，2 小时可自动续期）。
- **对话内容会发到上游**（`lightai.cloud.tencent.com` / `orcaterm.com`），与你在网页版里聊天的
  数据路径一致。别在对话里贴凭据、密钥、身份证号这类东西。
- **图片会以 base64 随请求发到上游**（仅 `deepseek-v4.1-flash` / `kimi-k3`，见 6.2）。
  选图前先想一下这张图能不能给出去。
- 从本机浏览器导入时，插件起的是**隔离 profile**，不读你日常浏览器的 cookie 库
  （Chrome 127+ / 新版 Edge 用 App-Bound 加密，第三方进程本就读不出）。
- 错误信息里的 URL 会去查询串（`redactUrl`），避免把 `skey` 写进日志。

---

## 14. 开发与自检

```bash
node --test                    # 纯单元测试，mock fetch / mock SSE，不联网
node scripts/check.mjs         # 交付面自检：退出码 0 = 通过 / 1 = 失败
node scripts/check.mjs --write # 按 src/context.mjs 重写 README 的两张生成表
node scripts/probe.mjs         # 需要真凭据的上游探针（会出网）
```

目录（改哪块看哪个文件）：

| 文件 | 职责 |
|---|---|
| `index.mjs` | 只做装配：config / auth / provider 三个钩子（**不注册 tool**） |
| `src/context.mjs` | 端点常量、agent 表、模型表、别名归一、图标 |
| `src/body.mjs` | OpenAI body → 上游 body（`emphasisPrompt`、transcript、裁剪、图片） |
| `src/wire.mjs` | 上游 SSE → OpenAI chunk（三套正文来源、动作信封、usage 估算） |
| `src/errors.mjs` | 错误归一（HTTP 200 信封在这里被拆开） |
| `src/pacing.mjs` | 按车道（账号+agent）节流 |
| `src/net.mjs` | `node:https` 直连层、传输偏好落盘、transport reset guard |
| `src/hooks/*` | `config` / `methods` / `refresh` / `loader` / `usage` / `models` |
| `src/login/*` | 微信 OAuth、cookie 解析、CDP 浏览器驱动 |

`scripts/check.mjs` 卡的是**文档漂移**这类静默错误：入口只导出一个插件工厂、provider id、
模型数 = 9、README 的两张表与源码逐字一致、**版本号四处一致**（`package.json` /
README 抬头 / `CHANGELOG.md` / `registry-entry.json` 的 `version`）、并发静态声明与
`src/context.mjs` 的夹取边界（默认 1、上界 4）、敏感信息扫描。
抽不到值就是失败，没有默认值兜底。

它查不到的三件事：真凭据打一次上游、429 真实命中、工具桥 `all` 档的远端语义。

---

## 15. 许可

MIT，见 [`LICENSE`](./LICENSE)。再次提醒：非官方插件，与腾讯云、OrcaTerm 官方无关；
上游协议会变，用它之前请自己确认这符合你与腾讯云之间的服务条款。
