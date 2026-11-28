# Deepbrid OpenCode provider

This repo is being prepared to publish **`opencode-deepbrid-provider`**, a shareable OpenCode V2 provider package for **Deepbrid**.

## Current local provider source

The working local provider currently lives at:

```text
~/.config/opencode/providers/opencode-deepbrid-provider
```

Important files:

```text
~/.config/opencode/providers/opencode-deepbrid-provider/package.json
~/.config/opencode/providers/opencode-deepbrid-provider/index.ts
~/.config/opencode/opencode.jsonc
```

Target shareable repo:

```text
Deepbrid-OpenCode/
```

Provider README should be added at repo root or in `prompts/README.md`. This file is `prompts/README.md`.

## Package shape

```json
{
  "name": "opencode-deepbrid-provider",
  "version": "1.1.0",
  "type": "module",
  "license": "MIT",
  "exports": { ".": "./index.ts" },
  "files": ["index.ts", "README.md"],
  "dependencies": {
    "@opencode/ai": "^2.4.2",
    "effect": "^4.1.7"
  }
}
```

Current OpenCode version tested: `opencode v2.4.2`.

## Required credential

Set `DEEPBRID_API_KEY` for the **OpenCode server process**.

PowerShell, current user:

```powershell
setx DEEPBRID_API_KEY "your-deepbrid-api-key"
```

PowerShell, current session only:

```powershell
$env:DEEPBRID_API_KEY = "your-deepbrid-api-key"
```

Then restart OpenCode / VS Code or restart the service:

```powershell
opencode service restart
```

Never commit `DEEPBRID_API_KEY`, `.npmrc`, `node_modules`, session data, Cloudflare data, or `opencode` auth files. Do not print the key in logs. Deepbrid AI Chat requires a Premium account. Keys come from `https://www.deepbrid.com/devices`.

Provider `opencode.jsonc` should read the env var, not inline the secret:

```jsonc
"env": ["DEEPBRID_API_KEY"]
```

Auth used by provider:

```ts
AuthOptions.bearer(settings, ["DEEPBRID_API_KEY"])
```

## OpenCode config

Global file used:

```text
~/.config/opencode/opencode.jsonc
```

For the original local provider layout described here, generate the package file URL with:

```powershell
node -e "console.log(require('node:url').pathToFileURL(require('node:path').join(require('node:os').homedir(), '.config', 'opencode', 'providers', 'opencode-deepbrid-provider', 'index.ts')).href)"
```

Replace the example `package` URL below with that output. Paths beginning with `~` in this document denote your home directory; do not assume JSON expands them. For the repository's current `src/index.ts` layout, use the root README instead.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "deepbrid": {
      "name": "Deepbrid",
      "env": ["DEEPBRID_API_KEY"],
      "package": "file:///C:/path/to/opencode-deepbrid-provider/index.ts",
      "models": {
        "gpt-6.1-sol": { "name": "GPT-6.1 Sol" },
        "gpt-6-luna": { "name": "GPT-6 Luna" },
        "grok-4.7": { "name": "Grok 4.7" },
        "gemini-3.8-flash": { "name": "Gemini 3.8 Flash" },
        "gemini-4-argon": { "name": "Gemini 4 Argon" }
      }
    }
  },
  "model": "deepbrid/gpt-6.1-sol",
  "permissions": [
    { "action": "webfetch", "resource": "*", "effect": "allow" },
    { "action": "websearch", "resource": "*", "effect": "allow" }
  ]
}
```

For a shareable npm package, replace `package` with:

```jsonc
"package": "opencode-deepbrid-provider"
```

OpenCode V2 provider packages are loaded through `providers.<id>.package`. Provider package exports `model(modelID, settings)`. This is separate from `@opencode/plugin` `Plugin.define(...)`, which is used for OpenCode server plugins. No fork of the unofficial VS Code extension is needed.

## Provider behavior

Package entry `index.ts` exports:

```ts
model(modelID: string, settings: any)
```

It uses `@opencode/ai` `Route.make`, `Protocol.make`, `Endpoint`, `Framing`, `AuthOptions`, `ProtocolID`, `ProviderID`.

Deepbrid API:

```text
POST https://www.deepbrid.com/api/v1/ai/chat
Authorization: Bearer <DEEPBRID_API_KEY>
Content-Type: application/json
```

Body sent:

```json
{
  "message": "...",
  "model": "gpt-6.1-sol",
  "stream": false,
  "temporary": false,
  "use_web": true
}
```

`use_web: true` enables **Deepbrid web search** for new conversations. `message` can also start with `/web` or `/no-web`, but `use_web` is what this adapter sets. `stream=false`, `Framing.document`, `temporary=false`. No `conversation_id` is persisted by the current adapter; full transcript is rebuilt and sent each request.

Other Deepbrid endpoints relevant for upgrades:

```text
GET https://www.deepbrid.com/api/v1/ai/models
GET https://www.deepbrid.com/api/v1/ai/conversations
PATCH https://www.deepbrid.com/api/v1/ai/conversations?id=ID
GET https://www.deepbrid.com/api/v1/ai/messages?conversation_id=ID
POST https://www.deepbrid.com/api/v1/ai/stop
POST https://www.deepbrid.com/api/v1/ai/upload
POST https://www.deepbrid.com/api/v1/ai/image
```

## Tool calling

Deepbrid has no official native tool calling. This adapter emulates OpenCode tool calls with strict text JSON.

1. `request.tools` are flattened.
2. Available tool names, descriptions, and `inputSchema`s are added to `message`.
3. `initial(request)` stores available tool names in `ToolState`.
4. Model output is scanned for balanced JSON objects, including fenced JSON and prose.
5. Recognized output becomes OpenCode `tool-call`.
6. `step-finish` / `finish` use `reason.normalized = "tool-calls"`.
7. OpenCode applies normal permissions, runs the tool, sends `tool-result`, and calls Deepbrid again.
8. `TOOL CALL` and `TOOL RESULT` are included in transcript for later turns.

Emulated protocol:

```json
{"opencode_tool":{"name":"shell","input":{"command":"Get-ChildItem -Force"}}}
```

Also supported:

```json
{"deepbrid_tool":"terminal","command":"Get-ChildItem -Force"}
```

`deepbrid_tool=terminal` maps to OpenCode `shell`. `deepbrid_tool=opencode` plus `name` + `input` is supported. Unknown tool names are rejected. Native `providerExecuted=false`; OpenCode executes tools. Tool call ids are unique per call (`call_<time>_<n>`). Reliability depends on Deepbrid producing exact JSON.

OpenCode shell/tool permissions still apply. `shell` has host filesystem/process/network authority when allowed. `always` approvals are only safe for trusted commands.

## Internet access

Internet access layers:

1. **Deepbrid web search**: `use_web=true`.
2. **OpenCode web tools**: `webfetch` and `websearch`; current `opencode.jsonc` allows both with `permissions`.
3. **OpenCode `websearch` providers** require a provider, e.g. `exa`, `firecrawl`, `tavily`, `parallel`, `tinyfish`, `random`, or `claude-agent`; set e.g. `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `TAVILY_API_KEY`, `PARALLEL_API_KEY`, `TINYFISH_API_KEY`, or `websearch.provider`. `webfetch` needs no extra key.

Chrome DevTools MCP is separate from model provider and web search.

## OpenCode session recovery

Sessions are **per project directory**. Sessions from a different checkout or an older project directory are not automatically shown in this repository.

Check old directory:

```powershell
# From this repository root, if the old project is a sibling directory:
Set-Location ..\deepbrid-code
opencode session list
```

Options:

- Reopen old project directory and pick old session.
- Export old session:

  ```powershell
  opencode session export ses_EXAMPLE --sanitize > session.json
  ```

- Import into target directory:

  ```powershell
  # Run from the target repository root; supply the exported file's actual path.
  opencode session import ../deepbrid-code/session.json --directory .
  ```

- Or move a session using OpenCode Code Mode `tools.opencode.session.move({ sessionID: "ses_EXAMPLE", directory: "../Deepbrid-OpenCode" })` when the target session is currently in the sibling old project directory. Relative paths are resolved against the target session's directory. Omit `sessionID` to move the current session.

Export/import can lose or transform some data; `--sanitize` redacts sensitive transcript/file data. The provider README preserves important facts without moving the old session.

## Sharing / publishing

- npm provider package, not necessarily `@opencode/plugin`.
- `npm pack`
- `npm publish --access public`
- share `opencode.jsonc` snippet + package name + `DEEPBRID_API_KEY` instructions.
- Do not share API keys.

## Upgrade ideas

- `use_web` per-conversation setting instead of always on.
- conversation continuity `conversation_id`.
- Deepbrid SSE streaming.

- `toolChoice`.
- `namespace`.
- tool-call validation/corrective retry.
- truncate tool outputs / Chrome snapshots for Cloudflare safety.
- `limit`, `capabilities`, `cost`, `modelID`, `headers`, `body`.
- `@opencode/ai` `mergeTransport` for `timeout`, `headerTimeout`, `chunkTimeout`, `transport`, `encoding`, `tls`, `cache`, `compaction`.
- provider `headers` and `body`.
- `Effect.fail` for Deepbrid `error`, `code`, `429`, `not_premium`, `not_found`, Cloudflare HTML.
- `npm update`.
- OpenCode `websearch.provider`.
- `opencode service restart`.
