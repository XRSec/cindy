# Task Manifest: Model/Project Persistence, QuickSwitcher & Antigravity Parity

## Goals (`G0`)

- **G0-1 (Model Selection Persistence & Retired Group-Auto Recovery)**: Eliminate the `auto/gemini-3.8-flash` stuck-model loop by recognizing retired server `auto/<group>` IDs as product defaults, calibrating unavailable group-Auto drafts to active `auto/*` / `auto`, persisting explicit user model selections directly to `newMakerDraft` (`localStorage`) instead of ephemeral `alternateModel`, and wiring built-in `antigravity` capabilities + existing-session model switch writeback.
- **G0-2 (Project Selection Persistence in New Conversation)**: Preserve the selected project (`workingDir`, `remoteHostId`, `deviceLinkDeviceId`, `deviceLinkDeviceName`, `explicitNoProject`) after sending a message (clearing only per-turn `extraDirs`, `writableDirs`, and `collab.enabled`), keep `lastCreatedTaskWorkspace` synchronized on explicit project/dialogue/device changes, and restore the last workspace on startup redirects (`CCAgentIndexRedirect`).
- **G0-3 (Built-in Antigravity `v0.5.0` Feature Sync)**: Port missing capabilities from `makecindy/cindy-antigravity-plugin@v0.5.0` into built-in Antigravity: generalized quota period parsing (`hourly`, `daily`, `weekly`, `m/min`, `h/hr`, `d/day`, `w/wk`), `LEGACY_PROFILE` (`default`) quota fallback via `agy --settings '{"useG1Credits":false}' --output-format json --print /usage`, custom `agy` binary reconfiguration when already configured, and expanded CLI binary discovery (`~/.npmrc` prefix, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin`, `pnpm`, `~/.nvm/versions/node/*/bin`).
- **G0-4 (Cmd+K QuickSwitcher)**: Provide a fast keyboard-first QuickSwitcher (`Cmd+K` / `Ctrl+K`) across conversations, projects, and actions with localized UI strings and shortcut registration.
- **G0-5 (Antigravity Subagents & Long-Running Shells in Background Tasks)**: Surface Antigravity subagent activity and long-running background shell commands in Cindy's unified Background Tasks strip and session activity tracking.
- **G0-6 (Wave 1 — MCP Gateway Unwrapping & `send_to_session` UI Polish)**: Extract structured MCP `CallToolResult` / object `rawOutput` across Antigravity ACP updates without synthetic `"done"` clobbering, unwrap `call_tool` / `run_tool` / `cindy_mcp_call_tool` envelopes into real tool labels + inline details, and render `send_to_session` / `steer_session` rows with grayscale target/delivery headers, GFM Markdown bodies, and structured Key-Value argument inspection.
- **G0-7 (Wave 2 — Direct Send While `agy` Waits on Subagents, Right-Sidebar Constant Window Width & Side-Chat/Fork Parity)**: Keep Antigravity's composer in direct `Send` mode when no foreground turn is running (even while background subagents run), resolve idle permission gates so queued messages drain immediately, keep total `BrowserWindow` width constant by default when opening the right sidebar (squeezing `<main>` with an Appearance toggle), and support Antigravity side-chat/fork flows.

## Target Coordinates Index

### MS-A: Model & Project Persistence + Antigravity `v0.5.0` Sync (`moCode-A`)
- `apps/desktop/src/shared/newMakerDefaultTuple.ts` — `isKnownProductDefaultTupleIdentity` (`auto/*` recognition)
- `apps/desktop/src/shared/draftModelCalibration.ts` — `calibrateDraftModel` (retired Cindy group-Auto fallback)
- `apps/desktop/src/renderer/state/newMakerDraft.ts` — `patchVendorPrefsFromTaskModelSwitch` (explicit session switch writeback)
- `apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx` — persistent `handleUnifiedDraftSelect`, `resetDraftWorkspaceAfterSend`, and `rememberCreatedTaskWorkspace` sync
- `apps/desktop/src/renderer/features/cc-agent/CCAgentIndexRedirect.tsx` — startup/empty-list generic route state restoration
- `apps/desktop/src/renderer/components/new-chat/ChatInput.tsx` — `antigravity` capabilities/defaults wiring & `{ selectVendor: true }` on session switches
- `apps/desktop/src/renderer/components/sidebar/VendorIcon.tsx` — `agentKindToVendor('antigravity')`
- `apps/desktop/src/main/maker-host/antigravity-usage.ts` — generalized `windowMinutesOf` & CLI `/usage` reader
- `apps/desktop/src/main/maker-host/antigravity-host.ts` — `LEGACY_PROFILE` quota fallback via `agy --print /usage`
- `apps/desktop/src/main/maker-host/antigravity-runtime.ts` — expanded `discoverInstalledAntigravityBinary` search paths
- `apps/desktop/src/renderer/components/settings/ProvidersSection.tsx` — Refresh Quota for `default` profile & custom CLI path reconfiguration

### MS-B: Cmd+K QuickSwitcher (`moCode-B`)
- `apps/desktop/src/renderer/components/quick-switcher/**` — QuickSwitcher modal, search ranking, and keyboard navigation
- `apps/desktop/src/renderer/shortcuts/**` — `Cmd+K` / `Ctrl+K` shortcut registration
- `apps/desktop/src/renderer/i18n/locales/*/common.json` — QuickSwitcher multi-locale strings

### MS-C: Antigravity Subagents & Long-Running Shells in Background Tasks (`moCode-C`)
- `packages/maker-shared/src/agentTask.ts` — Antigravity subagent/shell tool descriptors, `"done"` spawn ack handling, markup stripping, `# TASK BRIEF` title fallback, & `subagent_runs` summary index
- `packages/maker-core/src/agents/acp/antigravity-task-tracker.ts` & `antigravity-agent.ts` — string `rawOutput` extraction, stale notice timestamp guard, strict `toolUseId` matching, and background shell promotion
- `apps/desktop/src/main/maker-host/antigravity-command-exits.ts` & `antigravity-child-work.ts` — persistent `read.json` historical mailbox baselining, `argumentsJson` role/type resolution, live child transcript/stateDetail progress, and read-only Brain child-work hydration (`GET_ANTIGRAVITY_SUBAGENTS`)
- `apps/desktop/src/main/maker-host/claude-session-background-activity.ts` & `apps/desktop/src/main/background-task-output/reader.ts` — Antigravity `local_agent` background activity tracking & `task-*.log` tail reader allowlist
- `apps/desktop/src/renderer/components/chat/AgentTaskCard.tsx` & `AgentTaskLiveDetails.tsx` — `subagentType` chip, live collapsed activity line, prompt/markdown result rendering, terminal code styling, and right-sidebar quick-open
- `apps/desktop/src/renderer/features/right-sidebar/plugins/background-tasks/{index.tsx,listSessionTasks.ts,BackgroundTasksBody.tsx}` & `apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx` — running count tab badge, `AgentTaskDetail` & `BashTaskDetail` drawers, and `RunningStatusBar` waiting-on-subagent / concurrent background pill

### Wave 1: MCP Gateway (`cindy_helper` / `call_tool`) & `send_to_session` UI + QuickSwitcher Polish
- `packages/maker-core/src/agents/acp/{translator.ts,antigravity-agent.ts}` & `apps/desktop/src/main/messagePersistBroadcaster.ts` — structured MCP `rawOutput` extraction/retention across `in_progress` -> `completed` frames & synthetic `"done"` clobber prevention
- `packages/maker-shared/src/toolUseDescriptor.ts` — `unwrapMcpGatewayCall`, single-underscore Antigravity MCP server parsing, `list_tools`/`describe_tool` details, and `SessionHandoffDescriptor`
- `apps/desktop/src/renderer/lib/agent-actions/{actionPresentation.ts,verbAggregator.ts}`, `BotStartedTasks.tsx`, & `AgentActionRow.tsx` — inline MCP parameter details, Antigravity native verbs, `parseSessionHandoffReceipt`, grayscale `send_to_session` header + GFM Markdown body + task jump button, and `t3code`-style unescaped Key-Value inspector

### Wave 2: Antigravity Direct Send During Background Subagents, Right-Sidebar Constant Window Width & Side-Chat/Fork Parity
- `apps/desktop/src/renderer/hooks/useCCAgentChat.ts` & `apps/desktop/src/renderer/lib/makerChatStore.ts` — exempt idle Antigravity sessions from folding `hasBackgroundAgentWork` into composer `isAgentBusy` and gate `wakesAfterTerminal` (`pendingTaskWake`) to `claude-code`
- `apps/desktop/src/main/maker-ipc/{register.ts,agent-input-coordinator.ts}` — wake input coordinator when idle/background subagent `permission` interactions resolve & fall back permission-blocked steers cleanly into `pendingQueue`
- `apps/desktop/src/renderer/hooks/useRightSidebarExpansionPreference.ts`, `LayoutRoot.tsx`, `AppearanceSection.tsx`, `AppearanceSection.settings-search.ts`, & `i18n/locales/*/common.json` — default `expandWindow = false` (constant total window width squeezing `<main>`) with Appearance setting & 12-locale translations
- `apps/desktop/src/renderer/shortcuts/builtins.ts`, `openSideChatTab.ts`, `pendingSideChat.ts`, `fork.ts`, & `maker.ts` — Antigravity side-chat & fork parity

## Milestone Checklist

- [x] **MS-A**: Model & Project Persistence + Built-in Antigravity `v0.5.0` Sync (`moCode-A`)
- [x] **MS-B**: `Cmd+K` QuickSwitcher (`moCode-B`)
- [x] **MS-C**: Antigravity Subagents & Long-Running Shells in Background Tasks (`moCode-C`)
- [x] **Wave 1**: MCP Gateway (`cindy_helper` / `call_tool`) & `send_to_session` UI + QuickSwitcher Polish
- [x] **Wave 2**: Direct Send While `agy` Waits on Subagents + Right-Sidebar Constant Window Width + Side-Chat/Fork Parity
- [x] **Stage 3 (Quality Gate)**: Cross-Milestone Verification & Sign-Off (`MoCI`)
- [x] **Stage 4 (Final Quality Gate — Wave 1 + Wave 2)**: Consolidated Cross-Wave Verification & Sign-Off (`MoCI`)

## Acceptance Criteria

- **AC-01**: Retired Cindy group-Auto IDs (e.g. `auto/gemini-3.8-flash`) are recognized as product default tuples and calibrated to active `auto/*` or `auto`; explicit model/provider/effort/fast selections in New Conversation and existing sessions persist to `newMakerDraft` (`localStorage`) across sends, `+ 新建`, `Cmd+N`, and restarts, with full `antigravity` capability wiring.
- **AC-02**: Sending from New Conversation preserves the selected project/target (`workingDir`, `remoteHostId`, `deviceLinkDeviceId`, `deviceLinkDeviceName`, `explicitNoProject`) while clearing transient grants; explicit workspace/device selections keep `lastCreatedTaskWorkspace` in sync, and `CCAgentIndexRedirect` restores the last workspace on `/cc-agent/new` redirects.
- **AC-03**: Built-in Antigravity parses `hourly`, `daily`, `weekly`, `m/min`, `h/hr`, `d/day`, `w/wk` quota windows, reads quota for `LEGACY_PROFILE` (`default`) via `agy --settings '{"useG1Credits":false}' --output-format json --print /usage`, enables Refresh Quota for `default` and CLI reconfiguration when already configured in `ProvidersSection.tsx`, and discovers `agy` across npmrc prefix, npm-global, Volta, Bun, pnpm, and nvm paths.
- **AC-04**: Pressing `Cmd+K` (macOS) / `Ctrl+K` (Windows/Linux) opens the QuickSwitcher from any main workspace route without conflicting with editor inline shortcuts when appropriate.
- **AC-05**: QuickSwitcher fuzzy-searches active tasks, projects, and quick actions with keyboard navigation (`Up`/`Down`/`Enter`/`Escape`) and full i18n coverage.
- **AC-06**: Antigravity ACP subagent invocations emit structured lifecycle events tracked in session background activity state.
- **AC-07**: Long-running Antigravity shell commands (`run_command` background tasks) appear in the Background Tasks UI until completion, cancellation, or session exit.
- **AC-08**: MCP gateway calls (`call_tool` / `run_tool` / `cindy_mcp_call_tool`) unwrap to their underlying tool identity, structured MCP `rawOutput` receipts survive `in_progress` -> `completed` updates without `"done"` clobbering, and `send_to_session` / MCP rows render clean grayscale headers, GFM Markdown messages, and unescaped Key-Value arguments.
- **AC-09**: Idle Antigravity sessions waiting on background subagents keep `ChatInput` in direct `Send` mode (without entering `排队中 ⌄` or cancelling background work), drain queued inputs when background permission prompts resolve, and keep total `BrowserWindow` width constant by default when opening the right sidebar (`cindy:rightSidebarExpandWindow:v1`, configurable in Appearance Settings across all 12 locales).
- **AC-10**: All touched unit tests, i18n/glossary gates, `DESIGN.md` discipline audits, typechecks, and test-hygiene checks pass with zero regressions.
