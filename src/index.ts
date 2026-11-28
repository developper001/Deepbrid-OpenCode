import { Effect, Schema } from "effect";
import { AuthOptions, Endpoint, Framing, Protocol, Route } from "@opencode/ai/route";
import { ProtocolID, ProviderID } from "@opencode/ai";

const API_BASE_URL = "https://www.deepbrid.com/api/v1/ai";

type ToolRequest = {
  name: string;
  input: unknown;
};

type ToolState = {
  availableToolNames: Set<string>;
};

function flattenTools(tools: any[]): any[] {
  const result: any[] = [];
  for (const tool of tools ?? []) {
    if (tool?.type === "namespace" && Array.isArray(tool.tools)) {
      result.push(...flattenTools(tool.tools));
    } else if (tool?.type === "tool" || tool?.name) {
      result.push(tool);
    }
  }
  return result;
}

function textOfPart(part: any): string {
  if (part?.type === "text" && typeof part?.text === "string") return part.text;
  return "";
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toolResultToText(part: any): string {
  const result = part?.result;
  if (!result || typeof result !== "object") return stringify(result);
  if (result.type === "text") return typeof result.value === "string" ? result.value : stringify(result.value);
  if (result.type === "json") return stringify(result.value);
  if (result.type === "error") return `ERROR: ${stringify(result.value)}`;
  if (result.type === "content") return stringify(result.value);
  return stringify(result);
}

function messageToText(message: any): string {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const chunks: string[] = [];

  for (const part of parts) {
    if (part?.type === "text") {
      const text = textOfPart(part);
      if (text) chunks.push(text);
      continue;
    }

    if (part?.type === "tool-call") {
      chunks.push(
        [
          "TOOL CALL",
          `name=${part?.name ?? ""}`,
          `id=${part?.id ?? ""}`,
          `input=${stringify(part?.input ?? {})}`,
        ].join("\n"),
      );
      continue;
    }

    if (part?.type === "tool-result") {
      chunks.push(
        [
          "TOOL RESULT",
          `name=${part?.name ?? ""}`,
          `id=${part?.id ?? ""}`,
          toolResultToText(part),
        ].join("\n"),
      );
    }
  }

  return chunks.join("\n");
}

function transcript(request: any): string {
  const lines: string[] = [];
  for (const message of request?.messages ?? []) {
    const text = messageToText(message);
    if (!text) continue;
    const role = String(message?.role ?? "user").toUpperCase();
    lines.push(`${role}:\n${text}`);
  }
  return lines.join("\n\n");
}

function toolInstructions(tools: any[]): string {
  const available = flattenTools(tools);
  if (available.length === 0) return "";

  const toolList = available
    .map((tool) => {
      return [
        `name=${tool.name}`,
        `description=${tool.description ?? ""}`,
        `inputSchema=${stringify(tool.inputSchema ?? {})}`,
      ].join("\n");
    })
    .join("\n\n");

  return `

OPEN CODE TOOL CALLING PROTOCOL
You do not have native function calling in Deepbrid. Use this exact text protocol instead.
When you need to use a tool, reply with ONLY this JSON object and no Markdown:
{"opencode_tool":{"name":"TOOL_NAME","input":{}}}
- TOOL_NAME must exactly match one available tool name below.
- input must be a JSON object matching that tool's inputSchema.
- Do not invent tool names.
- Do not put shell operators or extra fields in input unless the schema allows them.
- After OpenCode runs the tool, it will send you a TOOL RESULT. Then continue.
- If no tool is needed, answer normally in plain text.
- For a shell/terminal command, use the shell tool if available, with a precise command. OpenCode will ask for permission when required.
AVAILABLE TOOLS:
${toolList}`;
}

function stripCodeFence(text: string): string {
  return text
    .replace(/```(?:json|JSON)?\s*/g, "")
    .replace(/```/g, "")
    .trim();
}

function findObjectEnd(text: string, start: number): number | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let position = start; position < text.length; position++) {
    const character = text[position];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth++;
    else if (character === "}") {
      depth--;
      if (depth === 0) return position;
    }
  }
  return null;
}

function* scanBalancedObjects(text: string): Generator<unknown> {
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start < 0) return;
    const end = findObjectEnd(text, start);
    if (end === null) return;
    const snippet = text.slice(start, end + 1);
    try {
      yield JSON.parse(snippet);
    } catch {
      // Ignore malformed JSON and continue scanning.
    }
    index = end + 1;
  }
}

function* iterJsonObjects(text: string): Generator<unknown> {
  const stripped = text.trim();
  if (!stripped) return;

  try {
    yield JSON.parse(stripped);
    return;
  } catch {
    // Continue with fenced/prose extraction.
  }

  const unfenced = stripCodeFence(stripped);
  try {
    yield JSON.parse(unfenced);
    return;
  } catch {
    // Continue scanning balanced objects.
  }

  yield* scanBalancedObjects(stripped);
}

function normalizeToolRequest(value: any, availableToolNames: Set<string>): ToolRequest | null {
  if (!value || typeof value !== "object") return null;

  // Support OpenCode-native-shaped output.
  if (value.type === "tool-call" && typeof value.name === "string") {
    if (!availableToolNames.has(value.name)) return null;
    return { name: value.name, input: value.input ?? {} };
  }

  // Main emulated protocol.
  const wrapped = value.opencode_tool ?? value.tool_call ?? value.tool;
  if (wrapped && typeof wrapped === "object" && typeof wrapped.name === "string") {
    if (!availableToolNames.has(wrapped.name)) return null;
    return { name: wrapped.name, input: wrapped.input ?? wrapped.arguments ?? {} };
  }

  // Support the local Deepbrid-Code terminal protocol.
  if (value.deepbrid_tool === "terminal" && typeof value.command === "string") {
    if (!availableToolNames.has("shell")) return null;
    return {
      name: "shell",
      input: {
        command: value.command,
        ...(typeof value.workdir === "string" ? { workdir: value.workdir } : {}),
        ...(typeof value.cwd === "string" ? { workdir: value.cwd } : {}),
      },
    };
  }

  if (value.deepbrid_tool === "opencode" && typeof value.name === "string") {
    if (!availableToolNames.has(value.name)) return null;
    return { name: value.name, input: value.input ?? value.arguments ?? {} };
  }

  return null;
}

function findToolRequest(content: string, availableToolNames: Set<string>): ToolRequest | null {
  if (!content.trim()) return null;
  for (const value of iterJsonObjects(content)) {
    const request = normalizeToolRequest(value, availableToolNames);
    if (request) return request;
  }
  return null;
}

const DeepbridProtocol = Protocol.make<Record<string, unknown>, string, any, ToolState>({
  id: ProtocolID.make("deepbrid-chat"),
  body: {
    schema: Schema.Any,
    from: (request: any) => {
      const tools = flattenTools(request?.tools ?? []);
      const message = `${transcript(request)}${toolInstructions(tools)}`;
      return Effect.succeed({
        message,
        model: request?.model?.id ?? request?.model?.modelID ?? "gpt-6.1-sol",
        stream: false,
        temporary: false,
        use_web: true,
      });
    },
  },
  stream: {
    event: Protocol.jsonEvent(Schema.Any),
    initial: (request: any) => ({
      availableToolNames: new Set<string>(
        flattenTools(request?.tools ?? [])
          .map((tool) => tool?.name)
          .filter((name: unknown): name is string => typeof name === "string"),
      ),
    }),
    step: (state, response: any) => {
      const message = response?.message;
      const content =
        typeof message?.content === "string"
          ? message.content
          : typeof response?.content === "string"
            ? response.content
            : "";

      const toolRequest = findToolRequest(content, state.availableToolNames);
      if (toolRequest) {
        return Effect.succeed([
          state,
          [
            { type: "step-start", index: 0 },
            {
              type: "tool-call",
              id: "call_1",
              name: toolRequest.name,
              input: toolRequest.input,
              providerExecuted: false,
            },
            { type: "step-finish", index: 0, reason: { normalized: "tool-calls" } },
            { type: "finish", reason: { normalized: "tool-calls" } },
          ],
        ] as const);
      }

      return Effect.succeed([
        state,
        [
          { type: "step-start", index: 0 },
          { type: "text-start", id: "text-0" },
          { type: "text-delta", id: "text-0", text: content },
          { type: "text-end", id: "text-0", text: content },
          { type: "step-finish", index: 0, reason: { normalized: "stop" } },
          { type: "finish", reason: { normalized: "stop" } },
        ],
      ] as const);
    },
  },
});

export const model = (modelID: string, settings: any = {}) => {
  const route = Route.make({
    id: "deepbrid-chat",
    provider: ProviderID.make("deepbrid"),
    protocol: DeepbridProtocol,
    endpoint: Endpoint.path("/chat", {
      baseURL: settings?.baseURL ?? API_BASE_URL,
    }),
    auth: AuthOptions.bearer(settings, ["DEEPBRID_API_KEY"]),
    framing: Framing.document,
  });

  return route.model({ id: modelID });
};
