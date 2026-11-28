# Deepbrid OpenCode provider

Shareable OpenCode V2 provider package for **Deepbrid AI Chat**.

## Quick start
### OpenCode-VsCode extension
First install the OpenCode-VsCode extension from .\Deepbrid-OpenCode\visix\sr-web-studio.opencode-unofficial-0.3.25.vsix or https://open-vsx.org/extension/sr-web-studio/opencode-unofficial or https://github.com/srwebstudiobd/opencode-vscode

### OpenCode account with MFA and CLI
You will need to create an OpenCode account with MFA, and then ensure opencode CLI is properly installed.

### Install Deepbrid models
Install the Deepbrid models :
```powershell
git clone https://github.com/developper001/Deepbrid-OpenCode.git
cd Deepbrid-OpenCode
npm run setup
```

`npm run setup` installs dependencies, creates or updates `~/.config/opencode/opencode.jsonc`, and restarts the OpenCode service when available.

### Deepbrid API key
Set the API key for the OpenCode server process:

```powershell
setx DEEPBRID_API_KEY "your-deepbrid-api-key"
```

Deepbrid AI Chat requires a Premium account. Keys come from `https://www.deepbrid.com/devices`.

### Set Deepbrid models in VSCode and OpenCode 
All Deepbrid models should now be visible after restarting VSCode in the OpenCode Tab.   

What works :
- Deepbrid models can run terminal commands
- Deepbrid models access internet
- Sessions are persisted using Deepbrid APIs

Limits :
- context size is small

## Package shape

```json
{
  "name": "opencode-deepbrid-provider",
  "version": "1.1.0",
  "type": "module",
  "license": "MIT",
  "exports": { ".": "./src/index.ts" },
  "files": ["src/index.ts", "README.md", "opencode.example.jsonc"],
  "dependencies": {
    "@opencode/ai": "^2.4.2",
    "effect": "^4.1.7"
  }
}
```

Tested with OpenCode `v2.4.2`.

## Configuration

Global config: `~/.config/opencode/opencode.jsonc`. An example is included as `opencode.example.jsonc`.

Minimal provider entry:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "deepbrid": {
      "name": "Deepbrid",
      "env": ["DEEPBRID_API_KEY"],
      "package": "opencode-deepbrid-provider",
      "models": {
        "gpt-6.1-sol": {
          "name": "GPT-6.1 Sol",
          "modelID": "gpt-6.1-sol",
          "type": "chat",
          "limit": { "context": 128000, "output": 16384 },
          "capabilities": { "tools": true, "reasoning": { "supported": true } }
        }
      }
    }
  },
  "model": "deepbrid/gpt-6.1-sol",
  "permissions": [
    { "action": "webfetch", "resource": "*", "effect": "allow" }
  ]
}
```

For local development, replace `package` with the file URL printed by:

```powershell
node -e "console.log(require('node:url').pathToFileURL(require('node:path').resolve('src/index.ts')).href)"
```

Model metadata is optional. `capabilities.tools: true` enables the emulated tool protocol.

## Provider behavior

- API: `POST https://www.deepbrid.com/api/v1/ai/chat`
- Auth: `Authorization: Bearer <DEEPBRID_API_KEY>`
- Body: `message`, `model`, `stream: false`, `temporary: false`, `use_web: true`
- Transcript includes OpenCode system prompt, text parts, and prior `TOOL CALL` / `TOOL RESULT` parts.
- Tool schemas are sent as compact type summaries.
- Conversation continuity uses Deepbrid `conversation_id`: the first request sends the full transcript; later requests send only the newest message.

## Limits

- Tool results: 10,000 characters
- Messages: 20,000 characters (newest: 40,000)
- Transcript: 100,000 characters, newest first
- Tool descriptions: 600 characters; tool list: 40,000 characters
- Error bodies: 2,000 characters

## Tool calling

Deepbrid has no native tool calling. The adapter emulates it with strict JSON:

```json
{"opencode_tool":{"name":"shell","input":{"command":"Get-ChildItem -Force"}}}
```

Also supported:

```json
{"deepbrid_tool":"terminal","command":"Get-ChildItem -Force"}
```

Unknown tools are rejected. OpenCode executes tools and applies its normal permissions.

## Errors

Deepbrid failures are mapped to typed OpenCode errors, including rate limits, quota/premium, authentication, content policy, invalid requests, context/payload overflow, provider internal errors, invalid provider output, and HTML/Cloudflare responses. Retry hints are included when provided.

## Transport settings

`model(modelID, settings)` forwards overrides through `mergeTransport`:

```jsonc
"settings": {
  "timeout": 120000,
  "headerTimeout": 30000,
  "chunkTimeout": 60000,
  "encoding": "gzip"
},
"headers": { "X-Custom": "value" },
"body": { "use_web": false }
```

## Internet access

- Deepbrid web search is enabled with `use_web: true`.
- OpenCode `webfetch` works without an API key.
- OpenCode `websearch` needs a configured provider and API key; otherwise it fails with HTTP 402.

## Session recovery

OpenCode sessions are per project directory. To move a session from a sibling old project:

```powershell
Set-Location ..\deepbrid-code
opencode session list
```

Export/import or `tools.opencode.session.move` can be used; relative paths are resolved against the target session directory.

## Development

After editing `src/index.ts`:

```powershell
npm run check
& .\tools\opencode-service-restart.ps1 -Wait
opencode service status
```

Run `npm install` only when dependencies change.

## Sharing

- `npm run check`
- `npm pack`
- `npm publish --access public`
- Share the config snippet, package name, and `DEEPBRID_API_KEY` instructions. Do not share keys.

## Roadmap

Implemented:

- In-band error mapping
- Request/transcript truncation
- Model metadata support
- `mergeTransport` pass-through
- Unique tool-call IDs
- Conversation continuity

Still open:

- Per-conversation `use_web`
- SSE streaming
- `toolChoice`
- `namespace`
- Tool-call validation/corrective retry
- `cost` metadata
- OpenCode `websearch.provider`
