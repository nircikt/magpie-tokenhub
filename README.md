# magpie-tokenhub

> `1.3.0` · provider id：`tokenhub` · 展示名：TokenHub

Unofficial (非官方) magpie provider plugin for Tencent Cloud TokenHub, a shared backend for OrcaTerm / SSL / CVM / Lighthouse. 9 models, WeChat sign-in, OAuth renewal, SSE translation, and four-lane rate-limit rotation. No MCP tools.

与腾讯云、OrcaTerm 无关；no official endorsement. The upstream is undocumented and has no stability guarantee: 上游协议会变，and the plugin can break at any time.

Install:

```powershell
magpie plugin add github:nircikt/magpie-tokenhub#fa2c9f5f06b61b55bfea649b95bb8a87ee530586
magpie plugin login tokenhub
magpie provider on tokenhub
magpie provider test tokenhub
```

Verify with `magpie plugin list`, `magpie providers`, and `magpie models`. The provider should list 9 models. Sign in before enabling the provider; otherwise magpie reports `no provider "tokenhub"`. Reinstalls and restarts can turn the provider off, so run `magpie provider on tokenhub` again if requests return 404.

Sign-in:

| Method | 有效期 | 权限面 |
|---|---|---|
| `wechat` (recommended) | renewable | 仅 OrcaTerm |
| `cookie` (`uin` + `skey` / `__Secure-ot_session`) | session-bound | `__Secure-ot_session` → `OAuthIssueAccessToken`; `uin` + `skey` 等同整个腾讯云控制台登录态 |
| `console` / `import` | session-bound | use a restricted sub-account |

隐私：credentials stay in magpie's `plugin-auth.json`; no telemetry; error URLs are redacted; browser import uses an isolated profile. See [SPEC.md](./SPEC.md) for protocol details, privacy limits, and credential lifetimes.

Models and multipliers (2026-12-15 public rate table):

<!-- BEGIN GENERATED:model-table 由 scripts/check.mjs 生成，勿手改 -->
| 上游 model | 展示名 | 倍率 | 思考 | 上下文 |
|---|---|---|---|---|
| `TokenHub/deepseek-v4-pro` | Deepseek-V4-Pro 0.51x | 0.51x | ✓ | `128000` |
| `TokenHub/deepseek-v4-flash` | DeepSeek-V4-Flash | 0.00x | — | `128000` |
| `TokenHub/deepseek-v4.1-flash` | DeepSeek-V4.1-Flash 0.11x | 0.11x | — | `128000` |
| `TokenHub/glm-5.3` | GLM-5.3 0.69x | 0.69x | ✓ | `200000` |
| `TokenHub/glm-5.3-flash` | GLM-5.3-Flash 0.08x | 0.08x | — | `200000` |
| `TokenHub/glm-5.2` | GLM-5.2 0.79x | 0.79x | — | `200000` |
| `TokenHub/kimi-k3` | Kimi-K3 1.62x | 1.62x | — | `256000` |
| `Hunyuan3/hy3` | Hy3 | 0.00x | ✓ | `256000` |
| `Hunyuan3/hy4-preview` | Hy4-preview 0.29x | 0.29x | ✓ | `256000` |
<!-- END GENERATED:model-table -->

Credits ≈ multiplier × input/output tokens. `0.00x` means no multiplier was reported, **not** that the model consumes no quota; all 9 models draw from the same `hunyuan_ai` monthly pool, so `free` is always false. Rates and promotions change, so trust the client's live display. The usage card reads the account's `hunyuan_ai` monthly quota (shown as `used / limit 次`); actual credit consumption follows each model's multiplier. Upstream does not expose real token usage, so token counts are estimates. 图片仅部分模型支持；currently `TokenHub/deepseek-v4.1-flash` and `TokenHub/kimi-k3`.

## Plugin options

Saved through `magpie plugin options tokenhub '<json>'`; `magpie.options` in `package.json` is only the editor's starting example, not a runtime default.

| Key | Values | Meaning |
|---|---|---|
| `sessionMode` | `fresh` (default) / `reuse` | `fresh`: new cid + full transcript each request. `reuse`: same cid + only the current turn for the same `sessionID` (lane rotation is disabled in this mode). |
| `maxConcurrency` | `1–8` | Per-account in-flight requests; default 4. Measured: 8 concurrent stable, 12 concurrent still only 10 succeed (account-level rate window). |
| `remoteImages` | `true` (default) / `false` | Inline `http(s)` images for vision models (safe size/MIME/timeout limits, private hosts blocked). |
| `lane` | `orcaterm` / `ssl` / `cvm` / `lighthouse` | Default lane when the model id has no agent prefix. |
| `transportPrefer` | `""` / `direct` / `proxy` | Force direct or proxy before the sticky/auto choice; empty keeps automatic. |
| `maxPreSendWaitMs` | `1000–60000` | If the chosen lane must wait longer locally, rotate or return 429 instead of sleeping past the host timeout. |

Error codes and routing are documented in [ERROR-CODES.md](./ERROR-CODES.md).

Rate cooldowns are persisted in `$TOKENHUB_STATE_DIR/rate-cooldowns.json` (or `~/.magpie-tokenhub`) as hashed account keys, so a host restart does not immediately hit 429 again. Remote image loading resolves DNS and rejects private/link-local addresses, and follows redirects manually with the same check. The usage card warns at 80% / 95% of the monthly pool.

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
| 账号级最小间隔 | `6000` ms，即 `10` 次每分钟每账号（四条 agent 车道共享） | `MIN_REQUEST_INTERVAL_MS` |
| 其他端点 | `https://lightai.cloud.tencent.com/assistant` | `BASE_V1` |
| 其他端点 | `https://orcaterm.com` | `OAUTH_ORIGIN` |
<!-- END GENERATED:upstream-table -->

Lanes: `orcaterm` (default), `ssl`, `cvm`, `lighthouse`. Prefix a model with a lane, e.g. `ssl/TokenHub/glm-5.3`, to pin it. **The rate limit is account-level: 10 requests per rolling 60 seconds, shared by all lanes** (measured 2026-12-18: 12 concurrent across all four lanes still produced only 10 successes + 2×429). Lanes are for product-line pinning, not extra throughput, and 429s no longer rotate lanes. `TOKENHUB_MAX_CONCURRENCY` can raise concurrency from 1 to 8; `TOKENHUB_AGENT_ROTATION` is kept only for compatibility and has no effect on 429 handling.

Upstream errors are carried in HTTP 200 bodies: `NEED_UIN_AND_SKEY`, `VERIFY_SKEY_UIN_FAILED`, and `10050000` mean sign-in problems; `429` means per-minute rate limit, while a monthly quota/balance exhaustion is terminal (no lane rotation). Chat POSTs are never blindly retried. `input.emphasisPrompt` is the only system-prompt slot; it is not duplicated into `input.input`. Conversation history is sent as a text transcript, and every request gets a fresh `conversationId` so the upstream does not stack its own copy of history. Upstream does not execute client tools and replies with `action:"review"`; the plugin does **not** bridge or fake tool calls, and always sends empty `tools`/`approvedTools`. The `X-OrcaTerm-Action` header is forwarded.

Known limits: `temperature`, `top_p`, `stop`, `seed`, `response_format`, `presence_penalty` and `frequency_penalty` are ignored — upstream accepts only its own strict schema. Thinking follows the model table; `reasoning_effort` / `reasoning.enabled` can only turn the upstream boolean on or off, not select a level. Only 9 models are exposed, and the host may keep some of them unpicked until you expose them with `magpie provider models tokenhub +<model>`.

Optional environment variables use `TOKENHUB_*`; the old `ORCATERM_*` names still work: `TOKENHUB_AGENT` / `ORCATERM_AGENT`, `TOKENHUB_AGENT_ROTATION` / `ORCATERM_AGENT_ROTATION`, `TOKENHUB_MAX_CONCURRENCY` / `ORCATERM_MAX_CONCURRENCY`, `TOKENHUB_MIN_INTERVAL_MS` / `ORCATERM_MIN_INTERVAL_MS`, `TOKENHUB_HEAD_DEADLINE_MS` / `ORCATERM_HEAD_DEADLINE_MS` (also `TOKENHUB_HEAD_TIMEOUT_MS`), `TOKENHUB_FIRST_FRAME_DEADLINE_MS` / `ORCATERM_FIRST_FRAME_DEADLINE_MS`, `TOKENHUB_IDLE_MS` / `ORCATERM_IDLE_MS`, `TOKENHUB_CONTEXT_TOKENS` / `ORCATERM_CONTEXT_TOKENS`, `TOKENHUB_TRIM_CHARS` / `ORCATERM_TRIM_CHARS`, `TOKENHUB_TRANSPORT` / `ORCATERM_TRANSPORT`, `TOKENHUB_DIRECT_FETCH` / `ORCATERM_DIRECT_FETCH`, `TOKENHUB_STATE_DIR` / `ORCATERM_STATE_DIR`, `TOKENHUB_RATE_STATE` (set `0` to disable cooldown persistence), `TOKENHUB_REFRESH_LEAD_MS` / `ORCATERM_REFRESH_LEAD_MS`, `TOKENHUB_LOGIN_MODE` / `ORCATERM_LOGIN_MODE`, `TOKENHUB_DEBUG_FILE` / `ORCATERM_DEBUG_FILE`, `TOKENHUB_LOGIN_DEBUG_FILE` / `ORCATERM_LOGIN_DEBUG_FILE`. Full details are in [SPEC.md](./SPEC.md).

Development: `node scripts/check.mjs && node --test --test-force-exit`. After changing model or endpoint constants, run `node scripts/check.mjs --write` to refresh the generated tables.

Real upstream limits can be re-measured with `TOKENHUB_AUTH_FILE=<plugin-auth.json> node scripts/loadtest.mjs --yes --max 30`. It prints only aggregate status/latency and refuses to run without `--yes`.

MIT, see [LICENSE](./LICENSE). Changelog: [CHANGELOG.md](./CHANGELOG.md). Integration notes: [INTEGRATION.md](./INTEGRATION.md).
