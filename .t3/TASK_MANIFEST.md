# Task Manifest: Model/Project Persistence, QuickSwitcher & Antigravity Parity

## Goals (`G0`)

- **G0-1 (Model Selection Persistence & Retired Group-Auto Recovery)**: Eliminate the `auto/gemini-3.8-flash` stuck-model loop by recognizing retired server `auto/<group>` IDs as product defaults, calibrating unavailable group-Auto drafts to active `auto/*` / `auto`, persisting explicit user model selections directly to `newMakerDraft` (`localStorage`) instead of ephemeral `alternateModel`, and wiring built-in `antigravity` capabilities + existing-session model switch writeback.
- **G0-2 (Project Selection Persistence in New Conversation)**: Preserve the selected project (`workingDir`, `remoteHostId`, `deviceLinkDeviceId`, `deviceLinkDeviceName`, `explicitNoProject`) after sending a message (clearing only per-turn `extraDirs`, `writableDirs`, and `collab.enabled`), keep `lastCreatedTaskWorkspace` synchronized on explicit project/dialogue/device changes, and restore the last workspace on startup redirects (`CCAgentIndexRedirect`).
- **G0-3 (Built-in Antigravity `v0.5.0` Feature Sync)**: Port missing capabilities from `makecindy/cindy-antigravity-plugin@v0.5.0` into built-in Antigravity: generalized quota period parsing (`hourly`, `daily`, `weekly`, `m/min`, `h/hr`, `d/day`, `w/wk`), `LEGACY_PROFILE` (`default`) quota fallback via `agy --settings '{"useG1Credits":false}' --output-format json --print /usage`, custom `agy` binary reconfiguration when already configured, and expanded CLI binary discovery (`~/.npmrc` prefix, `~/.npm-global/bin`, `~/.volta/bin`, `~/.bun/bin`, `pnpm`, `~/.nvm/versions/node/*/bin`).
- **G0-4 (Cmd+K QuickSwitcher)**: Provide a fast keyboard-first QuickSwitcher (`Cmd+K` / `Ctrl+K`) across conversations, projects, and actions with localized UI strings and shortcut registration.
- **G0-5 (Antigravity Subagents & Long-Running Shells in Background Tasks)**: Surface Antigravity subagent activity and long-running background shell commands in Cindy's unified Background Tasks strip and session activity tracking.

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
- `packages/maker-core/src/agents/acp/antigravity-agent.ts` — ACP subagent & background command event projection
- `apps/desktop/src/main/maker-host/claude-session-background-activity.ts` — Antigravity process & subagent background activity tracking
- `apps/desktop/src/renderer/components/chat/BackgroundTasksBar.tsx` — unified background task rendering for Antigravity subagents and shells

## Milestone Checklist

- [x] **MS-A**: Model & Project Persistence + Built-in Antigravity `v0.5.0` Sync (In Progress — `moCode-A`)
- [ ] **MS-B**: `Cmd+K` QuickSwitcher (`moCode-B`)
- [ ] **MS-C**: Antigravity Subagents & Long-Running Shells in Background Tasks (`moCode-C`)

## Acceptance Criteria

- **AC-01**: Retired Cindy group-Auto IDs (e.g. `auto/gemini-3.8-flash`) are recognized as product default tuples and calibrated to active `auto/*` or `auto`; explicit model/provider/effort/fast selections in New Conversation and existing sessions persist to `newMakerDraft` (`localStorage`) across sends, `+ 新建`, `Cmd+N`, and restarts, with full `antigravity` capability wiring.
- **AC-02**: Sending from New Conversation preserves the selected project/target (`workingDir`, `remoteHostId`, `deviceLinkDeviceId`, `deviceLinkDeviceName`, `explicitNoProject`) while clearing transient grants; explicit workspace/device selections keep `lastCreatedTaskWorkspace` in sync, and `CCAgentIndexRedirect` restores the last workspace on `/cc-agent/new` redirects.
- **AC-03**: Built-in Antigravity parses `hourly`, `daily`, `weekly`, `m/min`, `h/hr`, `d/day`, `w/wk` quota windows, reads quota for `LEGACY_PROFILE` (`default`) via `agy --settings '{"useG1Credits":false}' --output-format json --print /usage`, enables Refresh Quota for `default` and CLI reconfiguration when already configured in `ProvidersSection.tsx`, and discovers `agy` across npmrc prefix, npm-global, Volta, Bun, pnpm, and nvm paths.
- **AC-04**: Pressing `Cmd+K` (macOS) / `Ctrl+K` (Windows/Linux) opens the QuickSwitcher from any main workspace route without conflicting with editor inline shortcuts when appropriate.
- **AC-05**: QuickSwitcher fuzzy-searches active tasks, projects, and quick actions with keyboard navigation (`Up`/`Down`/`Enter`/`Escape`) and full i18n coverage.
- **AC-06**: Antigravity ACP subagent invocations emit structured lifecycle events tracked in session background activity state.
- **AC-07**: Long-running Antigravity shell commands (`run_command` background tasks) appear in the Background Tasks UI until completion, cancellation, or session exit.
- **AC-08**: All touched unit tests, typechecks, and test-hygiene checks pass with zero regressions.
