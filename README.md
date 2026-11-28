# Deepbrid OpenCode provider

OpenCode V2 provider for Deepbrid AI Chat: chat, emulated tool calling, conversation continuity, and conservative request handling.

![VS Code Deepbrid Models](screens/VSCodeDeepbridModels.png)
![OpenCode AI Models CLI](screens/OpenCodeAiModelsCli.png)
![VS Code Deepbrid Terminal Commands](screens/VSCodeDeepbridTerminalCommands.png)
![VS Code Deepbrid Chrome MCP](screens/ChromeMCP.png)
![Gemini 4 Argon](screens/Gemini4Argon.png)
![VS Code Deepbrid Internet](screens/VSCodeDeepbridInternet.png)

Shareable OpenCode V2 provider package for **Deepbrid AI Chat**.

## Quick start
The setup will install opencode-unofficial (VsCode extension).
( It is also available at : .\Deepbrid-OpenCode\visix\sr-web-studio.opencode-unofficial-0.3.25.vsix or https://open-vsx.org/extension/sr-web-studio/opencode-unofficial or https://github.com/srwebstudiobd/opencode-vscode )


```powershell
git clone https://github.com/developper001/Deepbrid-OpenCode.git
cd Deepbrid-OpenCode
npm run setup
```

`npm run setup` installs dependencies, creates or updates `~/.config/opencode/opencode.jsonc`, installs the bundled VS Code extension if needed, and restarts OpenCode when available.

Set the API key for the OpenCode server process:

```powershell
setx DEEPBRID_API_KEY "your-deepbrid-api-key"
```

Deepbrid AI Chat requires a Premium account. Keys come from `https://www.deepbrid.com/devices`.   

This should be enough for Deepbrid models. To run other OpenCode models, you will need to create an OpenCode account with MFA, and then ensure opencode CLI is properly installed.


All Deepbrid models should now be visible after restarting VSCode in the OpenCode Tab.   

What works :
- Deepbrid models can run terminal commands
- Deepbrid models access internet
- Sessions are persisted using Deepbrid APIs

Limits :
- context size is small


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
          "name": "Deepbrid GPT-6.1 Sol",
          "modelID": "gpt-6.1-sol",
          "type": "chat",
          "limit": { "context": 128000, "output": 16384 },
          "capabilities": { "tools": true, "reasoning": { "supported": true } }
        }
      }
    }
  },
  "model": "deepbrid/gpt-6.1-sol"
}
```

For local development, replace `package` with the URL printed by:

```powershell
node -e "console.log(require('node:url').pathToFileURL(require('node:path').resolve('src/index.ts')).href)"
```

## Behavior

- API: `POST https://www.deepbrid.com/api/v1/ai/chat`
- Auth: `Authorization: Bearer <DEEPBRID_API_KEY>`
- Body: `message`, `model`, `stream: false`, `temporary: false`, `use_web: true`
- Transcript includes system prompt, text parts, and prior tool calls/results.
- Tool schemas are sent as compact type summaries.
- Conversation continuity uses Deepbrid `conversation_id`.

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

`deepbrid_tool=terminal` is also supported. Unknown tools are rejected, and OpenCode executes tools with its normal permissions.

## Errors

Failures are mapped to typed OpenCode errors: rate limits, quota/premium, authentication, content policy, invalid requests, context/payload overflow, provider internal errors, invalid provider output, and HTML/Cloudflare responses.

## Transport settings

`model(modelID, settings)` forwards overrides through `mergeTransport`, including `timeout`, `headerTimeout`, `chunkTimeout`, `headers`, `body`, `encoding`, `tls`, and `query`.

## Internet access

- Deepbrid web search is enabled with `use_web: true`.
- OpenCode `webfetch` works without an API key.
- OpenCode `websearch` needs a configured provider and API key.

## MCP servers

OpenCode MCP tools are available to Deepbrid through the built-in `execute` tool. With the default Code Mode, ask Deepbrid to call tools such as:

```json
{"opencode_tool":{"name":"execute","input":{"code":"const pages = await tools['chrome-devtools'].list_pages({}); return pages;"}}}
```

Set an MCP server's `codemode` to `false` if you want its tools exposed directly, and allow the relevant tool names in `permissions`. Tool results are truncated to the configured limits.

OpenCode sessions are per project directory. Use export/import or `tools.opencode.session.move` to move sessions between directories.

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

Share the config snippet, package name, and `DEEPBRID_API_KEY` instructions. Do not share keys.

## Roadmap

Still open:

- Per-conversation `use_web`
- SSE streaming
- `toolChoice`
- `namespace`
- Tool-call validation/corrective retry
- `cost` metadata
- OpenCode `websearch.provider`

## License

This project is licensed under the MIT License. See `LICENSE` for details.
