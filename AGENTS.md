# AGENTS.md

Shared instructions for every AI coding agent in this repo (Codex, Claude Code,
Gemini, Grok, opencode, Copilot).

## Project

Weld Companion: a browser userscript (pre-bundled in **AetherMonkey**, and compatible
with Tampermonkey / Violentmonkey) that adds features to any perchance.org generator.
It relies on undocumented Perchance internals, so every feature must be feature-detected
and fail soft. Never break the host page.

- `weld-companion.user.js` is the installable script (also synced into
  `AetherMonkey/extension/bundled-scripts/weld-companion.user.js` when shipped there).
  Users auto-update from the raw GitHub URL in `@updateURL`, so whatever lands on `main` ships.
- `src/studio-*.js` (Studio), `src/project-*.js` (Project tab), `src/dev-*.js`
  (Dev tab) and `src/skills-*.js` (Skills tab) are copied into the userscript between
  `/* BEGIN GENERATED STUDIO */` ... `/* END GENERATED STUDIO */` and the matching
  `PROJECT`, `DEV` and `SKILLS` markers by
  `npm run build`. Edit `src/`, then build. Don't hand-edit the generated blocks.
- `bridge/weld-bridge.js` is the local 22-tool MCP bridge for AI agents (Node, no
  dependencies; `npm run bridge`). It binds to `127.0.0.1:8766` only and its token lives in
  `bridge/.weld-bridge.json` (git-ignored). Never log the token, put it in a state
  export (`bridge` is in `STATE_SECRET_KEYS`), or let an agent edit the editor
  without a diff review: `weld_propose_edit` only queues a proposal.
- `weld-page/` and `weld-skybridge/` hold Perchance generator code (not plain JS).
  Personal generator backups live in the separate `perchance_backups` repo, not here;
  don't add generator folders to this repo. Guides are in `docs/`.
- Remotes: `origin` = JawlessEel fork (push here); `upstream` =
  therealwestninja/weld-companion (read-only; send changes as PRs from a branch).

## Rules

- Read the surrounding code and its callers before editing; the userscript is
  one large file with shared state.
- Don't remove existing features, settings, storage keys or code paths unless
  asked. Flag dead-looking code instead.
- Storage keys (`GM_setValue`, IndexedDB names) are a compatibility contract with
  installed users. Don't rename them without a migration.
- Secrets: the GitHub token (`weldCompanion:ghToken`) and AI keys must never be
  exported, logged, or sent anywhere except the service they belong to.
- Bump `@version` (and the README badge) when you change the shipped script.
- Keep Perchance-specific syntax intact in generator files; it isn't plain JS.

## Verify

```powershell
npm run check   # stale-bundle check + node --check + all tests (same as CI)
npm test
```

CI (`.github/workflows/test.yml`) runs `npm run check` on every push and PR.
Say plainly when a change was not tried in a real userscript manager.

## Git

Aaron grants Codex standing permission (2026-10-03) to finish requested
implementation, repair, setup, installation and sync tasks with scoped commits,
normal pushes (including `main`), PRs and verified merges without repeated
approval. Pushing the validated userscript to `main` is included when delivering
a requested Weld change. This supersedes older blanket commit/push approval
rules; newer task-specific restrictions and read-only requests take precedence.
Preserve unrelated uncommitted work, secrets, required checks/reviews and the
upstream push block. Force-push, shared-history rewrites, destructive deletion,
discarding other work and access/security changes still need separate approval.

## Running the bridge on Aaron's hosts (updated 2026-12-17)
Deploying, autostarting or changing the bridge is MCP server work: follow `D:\projects\MCP_server\MCP_SERVER_OPERATIONS.md` on the ASUS or `/Volumes/MacMoneyMakerSSD/Ai_apps/mcp-servers/active/Skill_Library/MCP_SERVER_OPERATIONS.md` on the Mac / skill `mcp-server-operations`, with Aaron's OK first.
- **Active loopback topology (`weld.*` / `perchance.*` in Gemini Skills Hub):** Mac mini runs `com.weld.bridge` on `127.0.0.1:8766`, and Windows ASUS runs the headless Scheduled Task `WeldCompanionBridge` (`conhost.exe --headless`, `127.0.0.1:8766`), tunneled to Mac `127.0.0.1:8768` via `com.aw.weld-asus-tunnel` so **Gemini Skills Hub** fails over seamlessly across both machines without any separate public Funnel origin.
- **Retired legacy launchers (do NOT revive):** ASUS Startup `Weld bridge.vbs` (`:8765`), `bridge\install-autostart.ps1`, and `Weld Remote` (`:3911` / Funnel `:8443`, `/weld/mcp`) were retired in Nov 2026 because separate OAuth origins broke Gemini connectors. Never run `bridge\install-autostart.ps1` or publish a separate Funnel port for Weld.
