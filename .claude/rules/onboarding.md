---
paths:
  - "src/components/onboarding/**"
  - "src/components/OnboardingFlow.tsx"
  - "src/components/PostMigrationOnboarding.tsx"
  - "src/helpers/permissionGuide*.js"
  - "src/helpers/settingsWindowState.js"
  - "src/helpers/computerProfile.js"
  - "src/helpers/localSetupSpace.js"
  - "src/helpers/postMigrationDetector.js"
  - "src/config/localSetup.ts"
  - "src/models/localSetupTable.json"
  - "src/hooks/useComputerProfile.ts"
  - "resources/macos-window-bounds.swift"
---

# Onboarding, local setup and permission guide

Moved out of CLAUDE.md. Loads automatically when Claude touches a matching file.

## From: Native Resources (resources/)

- **macos-window-bounds.swift**: Swift source for the System Settings window reporter used by the onboarding permission guide. Prints the dialog's bounds, whether a sheet or authorization prompt is in front, which app owns the front window (`settings` / `self` / `other`, attributed by process because window owner names are localized) and whether System Settings is running. CoreGraphics window list only, so it needs neither Accessibility nor Screen Recording

## From: Helper Modules (src/helpers/)

- **postMigrationDetector.js**: Detects users returning from the pre-Gizmo bundle ID via a `.bundle-migrated` sentinel in userData; consumed by `ipcHandlers.js` to drive the `PostMigrationOnboarding` modal
- **permissionGuideManager.js**: macOS onboarding permission overlay — a frameless always-on-top window anchored to the bottom of the System Settings window (placement in `permissionGuidePlacement.js`, pure), polled one read at a time via `settingsWindowState.js` (exec of `macos-window-bounds`). Steps aside for authorization prompts, other apps and a dialog on another Space; closes when the dialog closes; never subscribes to the control panel's `hide` (occlusion fires it), so `hideControlPanelToTray()` closes it explicitly. Renderer side: `permissionGuideController.ts` (pure state machine, unit-tested) + `usePermissionGuide.ts`
- **computerProfile.js**: Reads the computer for onboarding's local setup in the main process, cached (`get-computer-profile`): model name (never the hostname or serial), chip or processor, installed memory, graphics, Parakeet support and every preferred system language as tags. Each read fails soft with a default, the GPU read is capped at 3 s, and nothing is logged or sent. Renderer side: `src/hooks/useComputerProfile.ts`
- **localSetupSpace.js**: Free disk space for local setup (`get-local-setup-space`) plus the unpack factors the downloads reserve (shared with `whisper.js`, `parakeet.js` and `gpuBinaryManager.js`). A folder that doesn't exist yet reads from its nearest parent; a failed read counts as room to spare, as the downloads' own check does. Renderer side: `useLocalSetupSpace.ts`

## From: React Components (src/components/)

- **OnboardingFlow.tsx**: First-time setup wizard over a versioned, route-based step machine (`src/components/onboarding/flow.ts`; session persisted in `onboardingSessionV2`). Routes vary by auth path (account vs guest), policy (agent allowed), and setup mode (cloud / BYOK / local / enterprise); step components live in `src/components/onboarding/`

- **onboarding/LocalSetupStep.tsx**: The "We recommend these settings" screen, the one step of the Local route. `src/config/localSetup.ts` (pure) picks from `src/models/localSetupTable.json` (data only, keyed by machine type; Macs by chip): dictation by language and allow-list, cleanup and the assistant by machine, hiding rows the policy doesn't approve. A row too slow for the computer reads as "Not enough memory" with no figures and shows no switch; one short of memory shows the figures. `useLocalSetupDownloads.ts` and `localSetupDownloadState.ts` run the downloads one at a time, and on an NVIDIA PC the Vulkan pack (`graphicsPack`) rides with the first text row but still downloads if that row fails. Nothing is written before Proceed, which opens once dictation is on disk: `localSetupSettings.ts` writes every switched-off, unavailable or hidden scope as mode `local` with no model, never `openwhispr`, and rows still downloading stay off until their model lands. `BackgroundModelDownloadTray.tsx` carries on after Proceed and across a quit: it resumes a pending row (`pendingLocalModels.ts`) unless Settings has since answered its scopes or policy denies it, stops retrying by itself after 3 failures (the row keeps a Retry), and fetches a pack still on its way. Under `AppRouter`, a policy refetch for the same account keeps a download-owning step mounted (`keepsOnboardingStepThroughPolicyRefetch`)
- **PostMigrationOnboarding.tsx**: One-time modal for users returning from the pre-Gizmo bundle ID; reuses `PermissionsSection` to walk through re-granting Microphone, Accessibility, and System Audio. Triggered by `postMigrationDetector.js` (see Helper Modules)
