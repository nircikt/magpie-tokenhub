# TokenHub 错误码 / 错误分流

上游的 HTTP 状态码经常是 200，真正的错误在 body 或 SSE 帧里。插件统一归一成下面的
`{status, type, code}`，宿主按状态码与 `X-Magpie-Sign-In` 决定换号、重登或重试。

| 上游形态 | 插件返回 | code | 动作 |
|---|---|---|---|
| 无凭据 / `getAuth()` 抛错 | 401 + `X-Magpie-Sign-In: expired` | `sign_in_required` | 提示登录，不出网 |
| `NEED_UIN_AND_SKEY` / `VERIFY_*` / `10050000` / 终局认证码 | 401 + expired | `sign_in_expired` | 标记账号需重登 |
| HTML 登录页（passport / 登录表单 / 登录标题） | 401 + expired | `sign_in_expired` | 标记账号需重登 |
| `code:429` / `Rate limit` / `too many` / 限流文案 | 429 + `Retry-After` | `rate_limited` | 罚当前车道并换道 |
| 月度额度 / 余额耗尽（`本月额度已用完`、`insufficient quota`） | 429 + `Retry-After: 3600` | `quota_exhausted` | 终局，不换道（换 agent 无用） |
| 上游 401/403 JSON | 401/403 透传 | `upstream_error` / `sign_in_expired` | 按状态与特征串分流 |
| 模型级 403/404 | 403/404 透传 | `upstream_error` | 只搁置该模型 |
| 非 2xx 其它状态 | 原状态码 | `upstream_error` | 宿主决定换号/重试 |
| 纯文本 / 非 SSE HTML / 空响应 | 502 | `upstream_empty` / `upstream_error` | 显式错误，不静默空回复 |
| 首部 / 首帧超时 | 504 | `upstream_timeout` | 明确超时，不重发 POST |
| 网络 RST / 连接失败 | 502 | `upstream_unreachable` / `upstream_reset` | 不自动重发计费 POST |
| 客户端 abort | 499 | `client_closed` | 取消上游 reader |
| 流内 `[ERROR]` / `event: error` | 归一后的 4xx/5xx | 同上 | 已开写则 SSE error 帧收尾 |

## 诊断头

- `X-OrcaTerm-Action`: `completion | ask | review | done`，表示上游意图。
- `Retry-After`: 429/额度耗尽时的权威重试秒数。
- `x-tokenhub-rate-scope`: `account`（2026-12-18 实测：10 次/滚动 60 秒是账号级，不是每 agent）。
- `x-tokenhub-window`: `60s`。
- `x-tokenhub-agents-tried` / `x-tokenhub-agent`: 实际尝试过的 agent（现在 429 只打一条）。

## 不做的事

- 不把工具 `review` 信封伪装成 `tool_calls`（上游工具作用于远端主机，不是本机）。
- 不把额度耗尽降级成 502（那会让宿主反复打同一个号）。
- 不在 loader 里刷新 token（宿主按 `refreshLead` 负责续期与落库）。
