# Weld Companion AI Plugin Setup

Weld Companion includes a loopback plugin bridge (`bridge/weld-bridge.js`) and one-command setup CLI (`bridge/weld-plugin-setup.js`) so external AI apps can connect to any live Perchance tab and read, edit, save, and control both the Perchance editor and the cross-origin generator preview iframe (`#outputIframeEl`).

## Quick Start

1. Run the plugin setup generator (auto-detects port conflicts and writes token-free local configs to `bridge/generated-configs/`):

```bash
npm run plugin:setup
```

2. Start the local bridge:

```bash
npm run bridge
```

3. Verify the bridge is healthy:

```bash
npm run plugin:check
```

4. In your browser on `perchance.org`, open **Weld -> Dev -> Agent bridge**:
   - Confirm the **Bridge URL** matches the port printed by `npm run plugin:setup` (for example `http://127.0.0.1:8766` if `8765` is used by another app).
   - Click **Connect** (Weld pairs automatically via `X-Weld-Pair`).
   - Optionally tick **Reconnect automatically when I open Perchance**.
   - To allow full AI control inside the webpage, enable:
     - **Let agents edit & save directly** (enables `weld_apply_edit` and `weld_save`; `Ctrl+Z` still undoes)
     - **Let agents control the webpage** (enables `weld_dom_action`, `weld_eval`, `weld_storage`, `weld_navigate`, `weld_reload_preview`)

## Supported AI App Protocols

The bridge exposes three loopback protocols behind the same secret token in `bridge/.weld-bridge.json`:

| Protocol | Endpoint / Adapter | Best For |
| --- | --- | --- |
| **MCP Stdio (token-free)** | `bridge/weld-mcp-stdio.js` (`bridge/generated-configs/mcp-stdio.json`) | Claude Desktop, Claude Code, Codex CLI, LM Studio, Antigravity, Gemini macOS, Cursor, VS Code Copilot |
| **MCP Streamable HTTP** | `POST /mcp/<token>` | Streamable HTTP MCP clients and gateways |
| **REST / OpenAPI 3.1** | `GET /plugin/<token>/manifest.json`, `GET /plugin/<token>/openapi.json`, `GET /plugin/<token>/tools`, `POST /plugin/<token>/call/<toolName>` | Open WebUI, Hermes, LangChain, CrewAI, Python/JS scripts, and custom AI apps |

## Available Tools (22 Total)

### Read & Analyze (always available when connected)
- `weld_status` — list connected tabs, slugs, `tabId`s, and editor state
- `weld_get_primer` — Perchance syntax and editing rules
- `weld_get_source` — read live DSL / HTML editor panes with line numbers
- `weld_get_findings`, `weld_get_outline`, `weld_find_usages`, `weld_search`, `weld_get_imports`, `weld_get_html_map` — static analysis
- `weld_page_info` — inspect URL, title, slug, editor mode, preview iframe status, and live rendered output text
- `weld_dom_query` — query elements in the `preview` iframe or `top` page by CSS selector
- `weld_console` — read captured console logs/warnings/errors/uncaught exceptions from `preview` or `top`

### Proposal Workflow (requires `allowPropose`, on by default)
- `weld_propose_edit` — queue a diff proposal for manual review in Weld
- `weld_proposal_status` — check proposal status (`pending`, `applied`, `rejected`, `stale`)

### Direct Editor Control (requires `allowDirectEdit`, opt-in)
- `weld_apply_edit` — apply full-pane or line-range edits directly to `dsl` or `html` via CodeMirror (`Ctrl+Z` undoes), with optional `save: true`
- `weld_save` — trigger Perchance's built-in Save (`Ctrl/Cmd+S`)

### Full Webpage & Preview Control (requires `allowPageControl`, opt-in)
- `weld_dom_action` — `click`, `set_value`, `set_text`, `set_html`, `set_attr`, `remove_attr`, `set_style`, `add_class`, `remove_class`, `remove`, `focus`, `scroll`, `dispatch_event`, `press_key` in `preview` or `top`
- `weld_eval` — execute sync or async JavaScript inside the `preview` iframe or `top` page and return JSON-safe results
- `weld_navigate` — navigate to a Perchance generator slug, toggle `#edit`/`view`, or open a Weld drawer tab
- `weld_storage` — list, read, write, or delete `localStorage`/`sessionStorage` (Weld secret keys are always blocked)
- `weld_reload_preview` — re-run `update()` or hard-reload the preview iframe (also allowed when `allowSample` is on)
- `weld_sample` — re-roll the generator and collect variety stats (requires `allowSample`)

## Security Boundaries
- Loopback-only (`127.0.0.1`), DNS-rebinding `Host`/`Origin` validation, timing-safe token check.
- `bridge/.weld-bridge.json` and `bridge/generated-configs/` are git-ignored and created with `0600` permissions.
- Secret storage keys (`token`, `secret`, `apikey`, `ghToken`, `bridge`, `password`) are blocked from `weld_storage`.
- Direct edit and full webpage control default to OFF and require explicit opt-in checkboxes in Weld.
