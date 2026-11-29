# Upstream & Ecosystem Tracking

用于记录本仓库（`XRSec/cindy`）与上游及周边生态（`cindy-antigravity-acp` / `T3 Code` / `Pi`）的对标基线，方便后续增量同步与 ACP 优化复用。

## 1. 对标 Commit 基线

| 仓库 | 分支 / 标签 | 对标 Commit ID | 说明 |
| --- | --- | --- | --- |
| `makecindy/cindy` | `origin/main` | `58dac47318` | 已合入本地 `main`（合并提交 `3096c6a251`）；含 ACP 自动审批与第一方 MCP 策略（`#13812`）、ACP 提示缓存与 90m 空闲保留（`#13700`）、Google 账号验证卡 `authuser` 与 `acp-auth-required`（`#13818`）、智能路由候选引擎选择与稳态防抖（`#13505` / `#13867` / `#13866`）、ACP 输入建议预测（`#13703`）等 |
| `makecindy/cindy-antigravity-plugin` | `origin/main` | `b48546e42a` | 已归档（`#22`），插件源码已迁移至 `makecindy/cindy-official-plugins/cindy-antigravity-acp`（当前 `v0.7.2` @ `e76f58226b`，已按需移植 `dd09fe0b3b` / `fba6f5f0a7` / `cd0c49c28c` 至内置 `antigravity`） |
| `XRSec/cindy`（本机基线） | `xrsec/main` | `HEAD` | 在合入 `58dac47318` 基础上保留并升级内置 `antigravity`（多账号隔离、token 导入、双配额读取、`/swarm` & `run_workflow` 子代理树、`auto` 模式 AI Auto-Review 与第一方 MCP 审批、`takeMcpToolResult` 回填、`briefing.ts` 斜杠词脱敏、`⚠ Verification Required` -> `acp-auth-required`、90m 空闲缓存保护、`/usage` 退避与验证链接解析）、Ultracode 图标徽章与 Workflow 进度树展示 |
| `stablyai/orca` | `main` | `d7807797` | 含完整 `src/main/acp/acp-dialects/antigravity-*` 方言层；重点关注 PR `#51467`（引导用户自行安装 `agy` 并提示更新）与 `#51444`（可选 Antigravity 对话标题生成） |
| `pingdotgg/t3code` | `main` | `76b2d92d` | `effect-acp` / `provider-acp` / `AntigravityProvider.ts`；PR `#44709` 支持按 Provider 定制 `clientCapabilities._meta` |
| `earendil-works/pi` | `google-ai-plan` (`#12614`) | `628d2cc` | Draft PR `#12614`：`Google AI plan`（Desktop OAuth + PKCE + DPoP + Google Interactions API `peruserquota`） |
| `NousResearch/hermes-plugin-solstice` | `main` | `fecdeb10` | Hermes 独立插件：经 Nous Portal OAuth 代理直连 `:generateContentPerUserQuota` / `:streamGenerateContentPerUserQuota` |

## 2. 生态对比与 ACP 优化复用

### Cindy 上游（`makecindy/cindy` + `cindy-antigravity-acp`）
- **接入方式**：上游将 `agy` 作为官方插件市场里的 **ACP 插件引擎**（`cindy-antigravity-acp`）维护，通用 ACP 能力集中在 `packages/maker-core/src/agents/acp/`：
  - `session.ts`：会话复用（`session/load` / `session/resume`）、`config_option_update` 模型与思考档位发现、MCP 桥接与权限取消。
  - `translator.ts`：统一将 `agent_thought_chunk` 转为 `start/delta/final` 思考流、忽略展示型 `plan` 快照避免误亮后台运行中。
  - `briefing.ts`：`defusePluginEngineSlashMentions` 剥离非用户输入（交接/环境说明）中的 `/command` 前导斜杠，防止 `agy acp` 扫描整段 prompt 时误触发。
  - `mcp-tool-result.ts`：当 `agy acp` 的 `tool_call_update` 省略 `content` / `rawOutput` 时从本地 MCP 桥回填结果。
- **本仓库复用现状**：内置 `antigravity-agent.ts` 已接入 `briefing.ts`（`defusePluginEngineHandoffPrefix` / `defusePluginEngineSlashMentions`）、`mcp-tool-result.ts`（`takeMcpToolResult` 空输出回填）、`auto-review.ts`（`normalizeAcpToolCallForAutoReview` + AI Auto-Review + 第一方 MCP 审批）及 `antigravity-errors.ts`（`classifyAntigravityError` + 中途 `stepHadText` 重置与 `acp-auth-required`）。

### T3 Code（`pingdotgg/t3code`）
- 通过官方 `agy acp` 与个人订阅 OAuth 接入（`AntigravityProvider.ts`、`AntigravityAuth.ts`、`AntigravityAcpSupport.ts`），不走三方逆向代理；包含 90s 冷启动与 30s 联网/IPv6 故障分段提示。
- ACP 基础设施抽离在 `packages/effect-acp`、`packages/provider-acp` 与 `packages/provider-acp-registry`，PR `#44709` 支持按 Provider 在 `initialize` 阶段配置 `clientCapabilities._meta`。

### StablyAI Orca（`stablyai/orca`）
- **ACP 方言分层**：在 `src/main/acp/acp-dialects/` 下按引擎拆出独立方言模块，其中 `antigravity-dialect.ts`、`antigravity-executor-error.ts`、`antigravity-quota-notice.ts` 专门处理 `agy` 的 `interaction_` 问答权限（即使 yolo 模式也不自动放行）、表单 elicitation、执行器报错关键词与配额耗尽提示；同时同目录已有 `hermes-dialect.ts`。
- **近期关注 PR**：
  - `#51467`（Open）：停止内置下载安装 `agy`，改为引导用户通过 Google 官方安装包安装，并在有新版本时提示执行 `agy update`。
  - `#51444`（Open）：为 Antigravity 对话提供默认关闭的可选 AI 自动标题生成开关。

### Pi（`earendil-works/pi`）与 Hermes Agent（`NousResearch/hermes-agent`）
- **Pi（PR `#12614` `Google AI plan`，Draft）**：直连 Google Interactions API（`POST .../interactions:createPerUserQuota`，`store: false` 无状态多步流），使用 Google 单独审批给 Pi 的 Desktop App OAuth Client + PKCE + DPoP（RFC 9449），明确禁止 fork 复用其凭据；仓库无通用 ACP 客户端层。
- **Hermes Agent + `hermes-plugin-solstice`**：Solstice 已拆为独立插件仓，继承 `GeminiNativeClient` 走 `:generateContentPerUserQuota` / `:streamGenerateContentPerUserQuota`，经 Nous Portal（`portal.nousresearch.com`）代理 OAuth 交换与刷新（需 Nous 登录与测试白名单）；主仓 `acp_adapter/` 是将 Hermes 暴露为 ACP Server，而非驱动外部 `agy`。
