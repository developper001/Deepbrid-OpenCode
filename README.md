# Deepbrid OpenCode provider

This repo is being prepared to publish **`opencode-deepbrid-provider`**, a shareable OpenCode V2 provider package for **Deepbrid**.

## Current shareable repo

Provider package files:

```text
package.json
src/index.ts
README.md
```

Global OpenCode config still lives separately:

```text
~/.config/opencode/opencode.jsonc
```

The original local provider copy remains at:

```text
~/.config/opencode/providers/opencode-deepbrid-provider
```

Do not commit global OpenCode config containing secrets.

## Package shape

```json
{
  "name": "opencode-deepbrid-provider",
  "version": "1.1.0",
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
# Run from the repository root.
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

## Install / setup

Run once after cloning:

```powershell
npm run setup
```

This runs `npm install`, then creates or backs up and updates `~/.config/opencode/opencode.jsonc` with a local provider file URL. The script also detects the OpenCode CLI and restarts its service when available; otherwise it prints installation instructions. Use `--published` to configure the package name instead:

```powershell
npm run install:config -- --published
```

Restart the service afterward:

```powershell
& .\tools\opencode-service-restart.ps1 -Wait
opencode service status
```

Global file used:

```text
~/.config/opencode/opencode.jsonc
```

An example is included as `opencode.example.jsonc`. Copy it to the global location and adjust the provider `package` value:

```powershell
Copy-Item .\opencode.example.jsonc $HOME\.config\opencode\opencode.jsonc
```

For local development, generate the provider file URL from the repository root:

```powershell
node -e "console.log(require('node:url').pathToFileURL(require('node:path').resolve('src/index.ts')).href)"
```

Replace the example `package` URL below with that output. The URL must point to your actual checkout; the example does not require a particular Windows username. Paths beginning with `~` elsewhere in this document denote your home directory, not literal JSON path expansion.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "deepbrid": {
      "name": "Deepbrid",
      "env": ["DEEPBRID_API_KEY"],
      "package": "file:///C:/path/to/Deepbrid-OpenCode/src/index.ts",
      "models": {
        "gpt-6.1-sol": {
          "name": "GPT-6.1 Sol",
          "modelID": "gpt-6.1-sol",
          "type": "chat",
          "limit": { "context": 128000, "output": 16384 },
          "capabilities": {
            "tools": true,
            "input": ["text", "image"],
            "output": ["text"],
            "temperature": true,
            "reasoning": { "supported": true }
          }
        },
        "gpt-6-luna": { "name": "GPT-6 Luna", "modelID": "gpt-6-luna", "type": "chat" },
        "grok-4.7": {
          "name": "Grok 4.7",
          "modelID": "grok-4.7",
          "type": "chat",
          "capabilities": { "reasoning": { "supported": false } }
        },
        "gemini-3.8-flash": { "name": "Gemini 3.8 Flash", "modelID": "gemini-3.8-flash", "type": "chat" },
        "gemini-4-argon": { "name": "Gemini 4 Argon", "modelID": "gemini-4-argon", "type": "chat" }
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

Model metadata is optional but recommended. Deepbrid does not publish context windows, so the `limit` values above are conservative defaults that keep OpenCode's compaction from building oversized requests. `capabilities.tools: true` is what enables the emulated tool protocol, and `reasoning.supported: false` tells OpenCode not to send reasoning controls to models that do not accept them. Keep `type: "chat"` so OpenCode treats the models as conversational.

For a shareable npm package, replace `package` with:

```jsonc
"package": "opencode-deepbrid-provider"
```

OpenCode V2 provider packages are loaded through `providers.<id>.package`. Provider package exports `model(modelID, settings)`. This is separate from `@opencode/plugin` `Plugin.define(...)`, which is used for OpenCode server plugins. No fork of the unofficial VS Code extension is needed.

## Local development: reload `src`

When `opencode.jsonc` uses the file URL generated above, your edits in the repository's `src/` directory are used directly. No copy, `npm link`, or build step is needed.

After editing `src\index.ts`, run:

```powershell
npm run check
# Run from the repository root.
& .\tools\opencode-service-restart.ps1
opencode service status
```

`tools/opencode-service-restart.ps1` starts a separate hidden `pwsh` process and runs `opencode service restart`. It returns immediately instead of blocking the current terminal. It also inherits `DEEPBRID_API_KEY` from the User environment when it is not already set, so the restarted service keeps authenticating. Pass `-Wait` to block until the service responds (bounded by `-TimeoutSeconds`, default 90), and `-TimeoutSeconds N` to change the guard. `opencode service status` should show `http://127.0.0.1:28894` or your configured service address. On Windows PowerShell 5.1, `pwsh` must be on `PATH`; otherwise change `pwsh` to `powershell`.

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

The transcript includes OpenCode's system prompt, every text part, and prior `TOOL CALL` / `TOOL RESULT` parts. Tool schemas are rendered as compact type summaries instead of raw JSON Schema, which keeps the request small.

## Error handling

Deepbrid reports most failures in-band on HTTP 200 (`{"error": 400, "code": "...", "message": "..."}`), so the adapter maps them to typed `AIError` reasons instead of returning empty text:

| Deepbrid `code` / text | OpenCode reason |
| --- | --- |
| `busy`, `rate_limit_exceeded`, `429`, `too many requests` | `RateLimit` |
| `not_premium`, `daily_limit`, quota/plan/premium/subscription messages | `QuotaExceeded` |
| `invalid_api_key`, `unauthorized`, `forbidden`, `401`, `403` | `Authentication` |
| `content_policy`, `safety`, `moderation`, `filter`, `blocked` | `ContentPolicy` |
| `missing_message`, `invalid_request`, `bad_request`, `not_found`, `invalid_model`, `model_not_found`, `400`, `404`, model errors | `InvalidRequest` |
| `context_length_exceeded`, token/payload limits | `InvalidRequest` with `context-overflow` or `payload-too-large` |
| `server_error`, `internal`, `unavailable`, `overload`, `timeout`, `500`, `502`, `503`, `504` | `ProviderInternal` |
| Empty body, invalid JSON, non-JSON payload | `InvalidProviderOutput` |
| HTML page (Cloudflare block, expired session) | `Authentication` |

Retry hints are included in the error message. Non-2xx responses are already classified by the OpenCode HTTP transport. Because Deepbrid often answers with `429 busy` while a previous answer is still running, OpenCode's built-in retry usually recovers on its own.

## Request limits

Deepbrid has no documented context window, so the adapter keeps requests conservative:

- Tool results: 10,000 characters.
- Individual messages: 20,000 characters (newest message: 40,000).
- Whole transcript: 100,000 characters, newest messages kept first.
- Tool descriptions: 600 characters; full tool list: 40,000 characters.
- Error bodies echoed back to OpenCode: 2,000 characters.

Truncated content is marked inline, e.g. `[... 12345 tool result characters truncated ...]`, so the model knows information was removed.

## Transport settings

`model(modelID, settings)` forwards transport overrides through `mergeTransport`. Put them in the provider entry:

```jsonc
"deepbrid": {
  "name": "Deepbrid",
  "env": ["DEEPBRID_API_KEY"],
  "package": "opencode-deepbrid-provider",
  "settings": {
    "timeout": 120000,
    "headerTimeout": 30000,
    "chunkTimeout": 60000,
    "encoding": "gzip"
  },
  "headers": { "X-Custom": "value" },
  "body": { "use_web": false }
}
```

`timeout` is total request time in milliseconds. `headerTimeout` and `chunkTimeout` are passed through as well. `headers` merge with the bearer auth header, and `body` merges into the JSON request body, so `{"use_web": false}` disables Deepbrid web search for every model without code changes. The same keys can be set on a single model entry.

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

1. **Deepbrid web search**: `use_web=true` is sent on every request. Deepbrid may use it internally, but the model does not receive raw search results as tool output, so for reliable live data prefer `webfetch`.
2. **OpenCode `webfetch`**: free, no API key. The model can fetch any URL it constructs (e.g. `https://wttr.in/New+York?format=3`). Allowed in the default config.
3. **OpenCode `websearch`**: requires a provider API key (`EXA_API_KEY`, `FIRECRAWL_API_KEY`, `TAVILY_API_KEY`, `PARALLEL_API_KEY`, `TINYFISH_API_KEY`, etc.) configured via `websearch.provider` in `opencode.jsonc`. The example config does not configure one, so `websearch` is unavailable until you add a provider and key; without a key it fails with HTTP 402. Enable it only if you want open-ended search.
4. **OpenCode `websearch` providers** require a provider, e.g. `exa`, `firecrawl`, `tavily`, `parallel`, `tinyfish`, `random`, or `claude-agent`; set e.g. `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `TAVILY_API_KEY`, `PARALLEL_API_KEY`, `TINYFISH_API_KEY`, or `websearch.provider`. `webfetch` needs no extra key.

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
- `npm run check`
- `npm pack`
- `npm publish --access public`
- share `opencode.jsonc` snippet + package name + `DEEPBRID_API_KEY` instructions.
- Do not share API keys.

## Upgrade ideas

Implemented in this version:

- In-band Deepbrid error mapping (`error`, `code`, `429`, `not_premium`, `not_found`, Cloudflare HTML).
- Request/transcript truncation for long sessions.
- Model metadata (`limit`, `capabilities`, `modelID`, `type`) in `opencode.jsonc`.
- `mergeTransport` pass-through for `timeout`, `headerTimeout`, `chunkTimeout`, `headers`, `body`, `encoding`, `tls`, `query`.
- Unique `tool-call` ids and `request.system` in the transcript.
- Conversation continuity using Deepbrid `conversation_id`: the first request sends the full transcript and stores the returned ID; later requests send only the newest message and reference the existing conversation.

Still open:

- `use_web` per-conversation setting instead of always on.
- Deepbrid SSE streaming.
- `toolChoice`.
- `namespace`.
- tool-call validation/corrective retry.
- `cost` metadata.
- `npm update`.
- OpenCode `websearch.provider`.
