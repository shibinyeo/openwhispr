---
paths:
  - "src/components/settings/Workspace*"
  - "src/components/workspace/**"
  - "src/services/SpacesService.ts"
  - "src/hooks/useWorkspaceSpaces.ts"
---

# Workspace teamspaces

Moved out of CLAUDE.md. Loads automatically when Claude touches a matching file.

## From: React Components (src/components/)

- **settings/WorkspaceTeamspacesSection.tsx**: Settings → Workspace → Teamspaces, the workspace's teamspace directory (`SpacesService.listInWorkspace`, via `useWorkspaceSpaces`): every teamspace, including ones the user isn't in, with its admins (the workspace admins when none is named), Join for an open one and a row menu for Settings and Delete teamspace; Create teamspace needs `workspaceCan(…, "create_spaces")`. Teamspaces carry `is_default` and `is_open`, set when creating and in the settings dialog (`SpaceSettingsDialog`, whose Members tab is `SpaceMembersPanel`: direct, invited and inherited rows, Add members). A default teamspace takes every new workspace member through the API's `workspace_members` INSERT trigger (`add_member_to_default_spaces`, migration 103), so invitations, join requests and SSO all land there and the desktop never adds anyone itself; turning Default on adds nobody already in the workspace. People → Add to teamspace (`workspace/AddToTeamspaceMenu.tsx`) reads `SpacesService.coverage` when it opens (how many of the selected people already have access to each teamspace) to draw none, some or all, then adds with one `addMembers` call per chosen teamspace. Deleting a teamspace is still the soft delete (`DELETE /api/spaces/:id` sets `deleted_at`, and its notes' share links stop resolving): there is no trash or purge in this release. The delete itself waits out the 10 seconds of its Undo toast (`holdSpaceDelete`, `heldSpaceDeletes.ts`, and the toast's `onSettled`): until then the teamspace is only out of this device's view (`hideSpaceInView`, the directory hook), so Undo has nothing to repair, here or on another member's device, whose next sync pass would otherwise purge it (chats scrubbed, unsynced notes forked into Personal). A failed delete brings it back with Try again, unsynced notes that do move to Personal are counted in a toast, and a quit inside the window sends the held delete, best effort and bounded at 1.5 s, except a quit to install an update, which main doesn't hold for (only the page's `beforeunload` tries), so being offline, a slow server, a force-quit or an update install can still leave the teamspace in place. Past the window only the API can restore it. Every directory field is optional, so an older API reads as absent. Tests: `test/components/spaceSettingsDialog.test.js`, `spaceMembersPanel.test.js`, `addToTeamspaceMenu.test.js`
