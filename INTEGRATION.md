# INTEGRATION — 四个反代仓库的方案取舍

> 本文服务于 **magpie-tokenhub**（provider id `tokenhub`，展示名 TokenHub）。它是
> magpie-orcaterm 0.4.14 谱系抽出的统一反代：同一套协议同时覆盖 orcaterm / ssl / cvm /
> lighthouse 四条产品线（见 §1.8）。**上游 URL、header 名、字段名、错误码一律照抄实测，
> 不在本文改写。**

对比对象（全部实际 clone 读过代码）：

| 代号 | 仓库 | 语言 | 定位 |
|---|---|---|---|
| `dsh` | lyp0709/orcaterm-model-proxy | JS | DSH 插件，功能最完整（工具/图片/面板/裁剪） |
| `py` | hey7195/orcaterm_proxy | Python | 桌面客户端 CDP 读 token，人设覆盖最狠 |
| `go2` | ZFXing-lite/orcaterm2api | Go | 账号池 + 冷却 + 降级策略 |
| `bridge` | JoneMini/orcabridge | Go | 工具桥接 + 反问识别，协议理解最深 |
| `mag` | hg1048596-pixel/opencode-orcaterm-auth | JS | magpie 插件骨架（钩子形状的唯一权威） |

---

## 1. 采用（进实现）

### 1.1 对话 URL 要带全参数 —— 来自 `dsh`

```
POST https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true
```

`csrfCode` 空值也要带，`sseresume=true` 影响服务端会话恢复行为。只写 `name`+`mode` 是残缺的。

### 1.2 `emphasisPrompt` 是**独立字段**，不是把 system 塞进 input —— 来自 `dsh` + `py`

这是最重要的一条修正。上游没有 `system` 字段，但**有**一个服务端高优先级槽位：

```js
{ conversationId, user, input: {...}, stream: true, emphasisPrompt: "<system + 工具清单 + 图片提示>" }
```

- `py` 的实测结论：`emphasisPrompt` 在服务端**拼到系统提示词后部，能压过 OrcaTerm 默认人设**；
  直接往 `input.input` 里塞 `[System]` 段无效（被当用户输入）。
- `dsh` 用它注入工具清单，模型才会输出原生工具信封。

所以：`toUpstreamBody` 必须返回 `emphasisPrompt` 字段；system 前缀方案只作为兜底（`emphasisPrompt` 为空时）。

### 1.3 两代凭据链路，优先新一代 —— 来自 `dsh` + `mag`

| | 旧链路 | 新链路（**默认**） |
|---|---|---|
| 凭据 | 控制台 `uin` + `skey` cookie | `__Secure-ot_session`（`orcaterm.ai` / `orcaterm.com` 域） |
| 换取 | 直接用 | `POST {ORIGIN}/cgi/api?action=OAuthIssueAccessToken` → `AccessToken`（JWT） |
| 有效期 | 直到登出控制台 | 2 小时，**可自动续期**（再调一次同接口） |
| 权限面 | **整个腾讯云控制台**（CVM/账单/API 密钥） | 仅 OrcaTerm |
| 调用方式 | `Cookie: uin=…; skey=…` | `Authorization: Bearer <JWT>` |

推论：**新链路是正确默认**，旧链路留着手动兜底。续期走 `OAuthIssueAccessToken`，不需要重新扫码。

> 实测边界：伪造 Bearer 被拒（`NEED_UIN_AND_SKEY`），但真实 JWT 可用 —— 这是 `dsh` 已在跑的链路。
> cookie 名有大小写两种写法（`__Secure-ot_session` / `__Secure-otSession`），归一化时都要认。

### 1.4 反问识别响应头 —— 来自 `bridge`

上游经常先反问「是否按这个思路开始执行？」，此时是**正常 200 + `finish_reason: stop`**，
真实意图记在响应头里。必须透出，否则客户端把反问当最终答案：

```
X-OrcaTerm-Action: ask | review | done
```

### 1.5 工具桥接映射表 —— 来自 `bridge`

上游只认自己的原生工具名，注册不了自定义 function。三档：`off` / `safe`（默认）/ `all`。

| 客户端工具 | 上游原生工具 | 档位 |
|---|---|---|
| `Bash` | `execute_command` | safe |
| `WebFetch` | `fetch` | safe |
| `Read` | `remote_read` | all |
| `Write` | `remote_write` | all |
| `Grep` | `remote_grep` | all |

`all` 要谨慎：上游这些工具作用于 **OrcaTerm 连接的远端主机**，不等于调用方本地文件系统。
另需 `X-OrcaTerm-Unsupported-Tools` 如实列出上游没有的工具名。

### 1.6 上下文裁剪的具体数值 —— 来自 `dsh`

阈值 200,000 字符 → 裁剪到 100,000 字符（不是裁到刚好 200k），至少保留最近 8 条，`system` 永不丢。
带 `{trimmed, dropped, beforeChars, afterChars}` 返回，便于诊断。

### 1.7 429 要能驱动换号 —— 来自 `go2`

`go2` 的 keypool 区分三类冷却：`Cooldown429` / `Cooldown5xx` / `ErrCooldown`，并给出 `CooldownReason`。
magpie 侧对应做法：**429 响应必须带 `Retry-After`**，magpie 才会把该账号标记冷却并换下一个号；
只回 429 不带 `Retry-After` 会被当成"临时错误"反复打同一个号。

### 1.8 agent 维度：四条产品线共用一个后端 —— 来自 `dsh` + 本机四插件实测

`lightai.cloud.tencent.com` 是腾讯云**多条产品线共用**的 AI 对话后端；orcaterm / ssl / cvm /
lighthouse 四条线在协议上同构，唯一区别是 URL query 上的 `name=`：

| agent | 产品线 |
|---|---|
| `orcaterm` | 遨驰终端（默认） |
| `ssl` | SSL 证书控制台 |
| `cvm` | 云服务器 CVM |
| `lighthouse` | 轻量应用服务器 |

四条硬事实（四个单产品线插件与统一反代都按这个实现）：

1. **`name=<agent>` 是唯一的切换点**。请求体、响应形状、错误码四条线完全一致；
   写错 agent 名（瞎编）上游回「服务繁忙」。
2. **限流按 agent 分道**：10 次/分/**agent**，四条道互不挤占；但额度是**账号级单池**
   （`hunyuan_ai`，1000 次/月），换道换不出额度。
3. **`conversationId` 尾缀随 agent**（`cid-<uuid v4>-<agent>`）：换道不换尾缀等于把两条产品线
   的对话接到同一个上下文里。
4. **`x-product` 恒为 `orcaterm`**（上游事实，四条线都一样），不随 `name=` 变化 ——
   别把它当成第二个选道开关。

实现取舍：统一反代把四条线收进一个 provider，模型 id 允许 `<agent>/<wire id>` 前缀
（首段命中 `AGENTS` 才算 agent），显式写前缀即 pinned；不写前缀时按
`orcaterm → ssl → cvm → lighthouse` 顺序在**还没写字节**的阶段做 429 换道，
并用 `x-tokenhub-agents-tried` / `x-tokenhub-agent` 透出诊断。

---

## 2. 不采用

| 方案 | 出处 | 为什么不进 magpie 插件 |
|---|---|---|
| 本地 Python 网关（OpenAI/Anthropic 双协议） | `mag` 的 `gateway/` | magpie 自己就是网关，重复实现等于双份维护 |
| `/v1/messages` Anthropic 翻译层 | `py` | magpie 已把各协议统一成 chat completions，插件收的是统一体 |
| 45+ 渠道聚合、自动签到续期 | free-riding-agent | 那是渠道池产品，不是单 provider 插件 |
| 桌面客户端 `data.bin` / `10123` WS relay | `py` / `mag` | 只在装了 Windows 客户端的机器可用，magpie 里是伪需求 |
| 自建 Web 控制台 | `mag` | magpie 已有账号卡片与用量面板 |

---

## 3. 相对上一版 SPEC 的差异（实现必须遵守）

1. `CHAT_URL` 追加 `&csrfCode=&sseresume=true`。
2. `toUpstreamBody` 增加返回 `emphasisPrompt`（system + 工具清单），system 不再只拼 `input.input`。
3. 凭据支持双链路：`{ kind: "oauth", accessToken }` 与 `{ kind: "cookie", uin, skey }`，
   loader 按 `kind` 决定 `Authorization: Bearer` 还是 `Cookie:`。
4. 响应头透出 `X-OrcaTerm-Action`、`X-OrcaTerm-Bridge`、`X-OrcaTerm-Unsupported-Tools`。
5. 裁剪：200k → 100k，keep 8，返回统计。
6. 429 必带 `Retry-After`。
7. 工具桥三档 `off/safe/all`，默认 `safe`，用 `TOKENHUB_TOOLS_BRIDGE` 控制
   （旧名 `ORCATERM_TOOLS_BRIDGE` 仍生效：`TOKENHUB_*` 优先、`ORCATERM_*` 回退）。
8. 统一反代（magpie-tokenhub）把 provider id 定为 `tokenhub`，并把四条产品线收进同一 provider：
   模型 id 允许 `<agent>/<wire id>` 前缀，429 换道按 §1.8 执行。
