# Deepbrid OpenCode provider

This repo is being prepared to publish **`opencode-deepbrid-provider`**, a shareable OpenCode V2 provider package for **Deepbrid**.

## Current shareable repo

Provider package files:

```text
C:\Users\l\Dev\Deepbrid-OpenCode\package.json
C:\Users\l\Dev\Deepbrid-OpenCode\src\index.ts
C:\Users\l\Dev\Deepbrid-OpenCode\README.md
```

Global OpenCode config still lives separately:

```text
C:\Users\l\.config\opencode\opencode.jsonc
```

The original local provider copy remains at:

```text
C:\Users\l\.config\opencode\providers\opencode-deepbrid-provider
```

Do not commit global OpenCode config containing secrets.

## Package shape

```json
{
  "name": "opencode-deepbrid-provider",
  "version": "1.0.0",
  "type": "module",
  "license": "MIT",
  "exports": { ".": "./src/index.ts" },
  "files": ["src/index.ts", "README.md"],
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
Set-Location C:\Users\l\Dev\Deepbrid-OpenCode
& .\tools\opencode-service-restart.ps1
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
C:\Users\l\.config\opencode\opencode.jsonc
```

Local package reference currently used:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "deepbrid": {
      "name": "Deepbrid",
      "env": ["DEEPBRID_API_KEY"],
      "package": "file:///C:/Users/l/Dev/Deepbrid-OpenCode/src/index.ts",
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

## Local development: reload `src`

When `opencode.jsonc` uses `file:///C:/Users/l/Dev/Deepbrid-OpenCode/src/index.ts`, your edits in `C:\Users\l\Dev\Deepbrid-OpenCode\src` are used directly. No copy, `npm link`, or build step is needed.

After editing `src\index.ts`, run:

```powershell
Set-Location C:\Users\l\Dev\Deepbrid-OpenCode
& .\tools\opencode-service-restart.ps1
opencode service status
```

`tools/opencode-service-restart.ps1` starts a separate hidden `pwsh` process and runs `opencode service restart`. It returns immediately instead of blocking the current terminal. `opencode service status` should show `http://127.0.0.1:28894` or your configured service address. On Windows PowerShell 5.1, `pwsh` must be on `PATH`; otherwise change `pwsh` to `powershell`.

Only run `npm install` if `package.json` dependencies changed:

```powershell
npm install
& .\tools\opencode-service-restart.ps1
```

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

`deepbrid_tool=terminal` maps to OpenCode `shell`. `deepbrid_tool=opencode` plus `name` + `input` is supported. Unknown tool names are rejected. Native `providerExecuted=false`; OpenCode executes tools. `id` is currently `call_1`. Reliability depends on Deepbrid producing exact JSON.

OpenCode shell/tool permissions still apply. `shell` has host filesystem/process/network authority when allowed. `always` approvals are only safe for trusted commands.

## Internet access

Two separate layers:

1. **Deepbrid web search**: `use_web=true`.
2. **OpenCode web tools**: `webfetch` and `websearch`; current `opencode.jsonc` allows both with `permissions`.
3. **OpenCode `websearch` providers** require a provider, e.g. `exa`, `firecrawl`, `tavily`, `parallel`, `tinyfish`, `random`, or `claude-agent`; set e.g. `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `TAVILY_API_KEY`, `PARALLEL_API_KEY`, `TINYFISH_API_KEY`, or `websearch.provider`. `webfetch` needs no extra key.

Chrome DevTools MCP is separate from model provider and web search.

## OpenCode session recovery

Sessions are **per project directory**. `C:\Users\l\Dev\Deepbrid-OpenCode` is a new empty repo, so old sessions from `C:\Users\l\Dev\deepbrid-code` are not automatically shown.

Check old directory:

```powershell
# Run inside the old directory:
Set-Location C:\Users\l\Dev\deepbrid-code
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
  opencode session import session.json --directory C:\Users\l\Dev\Deepbrid-OpenCode
  ```

- Or move session using OpenCode Code Mode `tools.opencode.session.move({ sessionID: "ses_EXAMPLE", directory: "C:\\Users\\l\\Dev\\Deepbrid-OpenCode" })`. Omit `sessionID` to move current session.

Export/import can lose or transform some data; `--sanitize` redacts sensitive transcript/file data. The provider README preserves important facts without moving the old session.

## Sharing / publishing

- npm provider package, not necessarily `@opencode/plugin`.
- `npm pack`
- `npm publish --access public`
- share `opencode.jsonc` snippet + package name + `DEEPBRID_API_KEY` instructions.
- Do not share API keys.

## Upgrade ideas

- `use_web` setting.
- conversation continuity `conversation_id`.
- Deepbrid SSE streaming.
- unique `tool-call` ids.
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
