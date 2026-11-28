import { Effect, Schema } from "effect";
import {
  AuthOptions,
  Endpoint,
  Framing,
  mergeTransport,
  Protocol,
  Route,
} from "@opencode/ai/route";
import {
  AIError,
  AuthenticationError,
  ContentPolicyError,
  InvalidProviderOutputError,
  InvalidRequestError,
  ProviderID,
  ProtocolID,
  ProviderInternalError,
  QuotaExceededError,
  RateLimitError,
  UnknownProviderError,
} from "@opencode/ai";

const API_BASE_URL = "https://www.deepbrid.com/api/v1/ai";
const ROUTE_ID = "deepbrid-chat";
const DEFAULT_MODEL = "gpt-6.1-sol";

// Keep requests comfortably below provider/proxy limits. Deepbrid has no
// documented context window, so these are deliberately conservative.
const MAX_TOOL_RESULT_CHARS = 10_000;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_LAST_MESSAGE_CHARS = 40_000;
const MAX_TRANSCRIPT_CHARS = 100_000;
const MAX_TOOL_DESCRIPTION_CHARS = 600;
const MAX_TOOL_LIST_CHARS = 40_000;
const MAX_ERROR_BODY_CHARS = 2_000;

const conversationStore = new Map<
  string,
  { conversationId: string; sentCount: number; lastMessageHash: string }
>();

function simpleHash(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash) ^ value.charCodeAt(index);
  }
  return (hash >>> 0).toString(36);
}

function conversationKey(request: any): string {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const firstUser = messages.find((message: any) => message?.role === "user");
  const seed = firstUser
    ? messageToText(firstUser, MAX_MESSAGE_CHARS)
    : systemText(request);
  const modelId = String(request?.model?.id ?? request?.model?.modelID ?? DEFAULT_MODEL);
  return `${simpleHash(seed)}:${simpleHash(modelId)}`;
}

function coerceConversationId(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const trimmed = value.trim();
  try {
    return /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
  } catch {
    return trimmed;
  }
}

type ToolRequest = {
  name: string;
  input: unknown;
};

type ToolState = {
  availableToolNames: Set<string>;
  conversationKey: string;
  sentCount: number;
  conversationId?: string;
  isNewConversation: boolean;
};

type DeepbridErrorInfo = {
  code: string;
  message: string;
  status?: string;
  retryAfterMs?: number;
};

type DeepbridErrorReason = AIError["reason"];

function truncateText(text: string, max: number, label = "content"): string {
  if (text.length <= max) return text;
  const head = Math.max(0, Math.floor(max * 0.7));
  const tail = Math.max(0, max - head - 120);
  const omitted = Math.max(0, text.length - head - tail);
  const ending = tail > 0 ? `\n\n${text.slice(text.length - tail)}` : "";
  return `${text.slice(0, head)}\n\n[... ${omitted} ${label} characters truncated ...]${ending}`;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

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

function toolResultToText(part: any): string {
  const result = part?.result;
  let text: string;

  if (!result || typeof result !== "object") {
    text = stringify(result);
  } else if (result.type === "text") {
    text = typeof result.value === "string" ? result.value : stringify(result.value);
  } else if (result.type === "json") {
    text = stringify(result.value);
  } else if (result.type === "error") {
    text = `ERROR: ${stringify(result.value)}`;
  } else if (result.type === "content") {
    text = stringify(result.value);
  } else {
    text = stringify(result);
  }

  return truncateText(text, MAX_TOOL_RESULT_CHARS, "tool result");
}

function messageToText(message: any, maxChars = MAX_MESSAGE_CHARS): string {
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

  return truncateText(chunks.join("\n"), maxChars, "message");
}

function systemText(request: any): string {
  const parts = Array.isArray(request?.system) ? request.system : [];
  const text = parts
    .map((part: any) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n\n");
  return truncateText(text, MAX_MESSAGE_CHARS, "system prompt");
}

function transcript(request: any): string {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const entries: string[] = [];
  let lastNonEmpty = -1;

  // Find the newest non-empty message so it gets a larger budget.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messageToText(messages[index], MAX_LAST_MESSAGE_CHARS).trim()) {
      lastNonEmpty = index;
      break;
    }
  }

  for (let index = 0; index < messages.length; index += 1) {
    const maxChars = index === lastNonEmpty ? MAX_LAST_MESSAGE_CHARS : MAX_MESSAGE_CHARS;
    const text = messageToText(messages[index], maxChars);
    if (!text.trim()) continue;
    const role = String(messages[index]?.role ?? "user").toUpperCase();
    entries.push(`${role}:\n${text}`);
  }

  // Keep the newest messages that fit, then note how many older ones were omitted.
  const kept: string[] = [];
  let total = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const cost = entry.length + 2;
    if (kept.length > 0 && total + cost > MAX_TRANSCRIPT_CHARS) break;
    kept.unshift(entry);
    total += cost;
  }

  const omitted = entries.length - kept.length;
  const prefix =
    omitted > 0
      ? `[Earlier ${omitted} message(s) omitted to fit the context window.]\n\n`
      : "";
  return `${prefix}${kept.join("\n\n")}`;
}

function summarizeSchema(schema: any, depth = 0): string {
  if (!schema || typeof schema !== "object") return "any";
  if (depth > 4) return "...";

  if (Array.isArray(schema.enum)) {
    return schema.enum.map((value: unknown) => JSON.stringify(value)).join(" | ");
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((item: unknown) => summarizeSchema(item, depth + 1)).join(" | ");
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.map((item: unknown) => summarizeSchema(item, depth + 1)).join(" | ");
  }
  if (schema.type === "array" || schema.items) {
    return `Array<${summarizeSchema(schema.items, depth + 1)}>`;
  }
  if (schema.type === "object" || schema.properties) {
    const properties =
      schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const keys = Object.keys(properties);
    const shown = keys
      .slice(0, 25)
      .map((key) => {
        const optional = required.has(key) ? "" : "?";
        return `${key}${optional}: ${summarizeSchema(properties[key], depth + 1)}`;
      });
    const more = keys.length > 25 ? ", ..." : "";
    return `{ ${shown.join(", ")}${more} }`;
  }
  if (Array.isArray(schema.type)) return schema.type.join(" | ");
  if (typeof schema.type === "string") return schema.type;
  return "any";
}

function toolInstructions(tools: any[]): string {
  const available = flattenTools(tools);
  if (available.length === 0) return "";

  const toolList = available
    .map((tool) => {
      const description = truncateText(
        String(tool.description ?? ""),
        MAX_TOOL_DESCRIPTION_CHARS,
        "tool description",
      );
      return [
        `name=${tool.name}`,
        `description=${description}`,
        `inputSchema=${summarizeSchema(tool.inputSchema ?? {})}`,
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
${truncateText(toolList, MAX_TOOL_LIST_CHARS, "tool list")}`;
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

function looksLikeHtml(text: string): boolean {
  return /^\s*<(?:!doctype\s+html|html|head|body)/i.test(text);
}

function safeBody(response: any): string | undefined {
  try {
    const text = typeof response === "string" ? response : JSON.stringify(response);
    return text ? truncateText(text, MAX_ERROR_BODY_CHARS, "response") : undefined;
  } catch {
    return undefined;
  }
}

function parseDeepbridResponse(raw: string): { value: any } | { error: AIError } {
  const text = raw.trim();
  if (!text) {
    return {
      error: new AIError({
        reason: new InvalidProviderOutputError({
          message: "Deepbrid returned an empty response body.",
          route: ROUTE_ID,
        }),
      }),
    };
  }

  if (looksLikeHtml(text)) {
    return {
      error: new AIError({
        reason: new AuthenticationError({
          message:
            "Deepbrid returned an HTML page instead of JSON. This usually means Cloudflare blocked the request, the session expired, or DEEPBRID_API_KEY is invalid. Start a new session or check the key.",
          body: truncateText(text, MAX_ERROR_BODY_CHARS, "response"),
        }),
      }),
    };
  }

  try {
    return { value: JSON.parse(text) };
  } catch {
    return {
      error: new AIError({
        reason: new InvalidProviderOutputError({
          message: "Deepbrid returned invalid JSON.",
          body: truncateText(text, MAX_ERROR_BODY_CHARS, "response"),
          route: ROUTE_ID,
        }),
      }),
    };
  }
}

function extractContent(response: any): string {
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object") return "";

  const message = response.message;
  if (message && typeof message === "object" && typeof message.content === "string") {
    return message.content;
  }
  if (typeof message === "string") return message;
  if (typeof response.content === "string") return response.content;
  if (typeof response.text === "string") return response.text;
  return "";
}

function isTruthyError(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "0" && value !== "";
}

function extractDeepbridError(response: any, content: string): DeepbridErrorInfo | null {
  if (!response || typeof response !== "object") return null;

  const rawError = response.error;
  const codeValue = response.code;
  const messageValue = response.message;
  const hasError = isTruthyError(rawError);
  const code =
    typeof codeValue === "string" || typeof codeValue === "number"
      ? String(codeValue)
      : typeof rawError === "string"
        ? rawError
        : "";
  const isSuccessCode = /^(0|200|ok|success|true)$/i.test(code);

  // Deepbrid uses `error` as the error flag. A `code` alone is only treated as
  // an error when the response has no content, which avoids false positives.
  if (!hasError && (content.trim() || !isTruthyError(codeValue) || isSuccessCode)) {
    return null;
  }

  const message =
    typeof messageValue === "string" && messageValue.trim()
      ? messageValue
      : typeof rawError === "string" && rawError.trim()
        ? rawError
        : "Deepbrid AI Chat failed.";

  const retryAfterMs = Number(response.retry_after_ms ?? response.retryAfterMs);
  const retryAfterSeconds = Number(response.retry_after ?? response.retryAfter);
  const retryAfter = Number.isFinite(retryAfterMs)
    ? retryAfterMs
    : Number.isFinite(retryAfterSeconds)
      ? retryAfterSeconds * 1000
      : undefined;

  // `error` is normally an HTTP-like status code, so keep it for classification.
  const status =
    typeof rawError === "number" || /^\d{3}$/.test(String(rawError ?? ""))
      ? String(rawError)
      : undefined;

  return {
    code: code || "chat_error",
    message,
    ...(status ? { status } : {}),
    ...(retryAfter !== undefined ? { retryAfterMs: Math.max(0, retryAfter) } : {}),
  };
}

function classifyDeepbridError(info: DeepbridErrorInfo): DeepbridErrorReason {
  const text = `${info.status ?? ""} ${info.code} ${info.message}`.toLowerCase();
  // `retryAfterMs` is surfaced in the message rather than passed to the AIError
  // constructors: those validate it against a branded integer schema that can
  // reject plain numbers depending on how Effect is resolved at runtime.
  const retryHint =
    info.retryAfterMs !== undefined && info.retryAfterMs > 0
      ? ` Retry in about ${Math.max(1, Math.round(info.retryAfterMs / 1000))}s.`
      : "";
  const message = `${info.message} (${info.code}).${retryHint}`;

  if (/not[_\s-]?premium|premium|subscription|upgrade|plan|daily[_\s-]?limit|quota/.test(text)) {
    const suffix = /premium|subscription|upgrade|plan/.test(text)
      ? " Deepbrid AI Chat requires a Premium account."
      : "";
    return new QuotaExceededError({ message: `${message}.${suffix}` });
  }

  if (/unauthor|invalid[_\s-]?api[_\s-]?key|forbidden|401|403/.test(text)) {
    return new AuthenticationError({ message });
  }

  // Context/payload errors are checked before rate limits because messages like
  // "too many tokens" would otherwise look like "too many requests".
  if (/context|token|too[_\s-]?long|length|payload|too[_\s-]?large/.test(text)) {
    const classification = /payload|too[_\s-]?large/.test(text)
      ? "payload-too-large"
      : "context-overflow";
    return new InvalidRequestError({ message, classification });
  }

  if (/rate[_\s-]?limit|too[_\s-]?many[_\s-]?request|busy|429/.test(text)) {
    return new RateLimitError({ message });
  }

  if (/content[_\s-]?policy|safety|moderation|filter|blocked/.test(text)) {
    return new ContentPolicyError({ message });
  }

  if (
    /not[_\s-]?found|invalid[_\s-]?model|model[_\s-]?not[_\s-]?found|missing[_\s-]?message|invalid[_\s-]?request|bad[_\s-]?request|400|404/.test(
      text,
    )
  ) {
    return new InvalidRequestError({ message });
  }

  if (/server|internal|unavailable|overload|timeout|500|502|503|504/.test(text)) {
    return new ProviderInternalError({ message });
  }

  return new UnknownProviderError({ message });
}

function extractUsage(response: any): Record<string, number> | undefined {
  const usage = response?.usage ?? response?.message?.usage;
  if (!usage || typeof usage !== "object") return undefined;

  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.inputTokens);
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.outputTokens);
  const total = Number(usage.total_tokens ?? usage.totalTokens);

  const result: Record<string, number> = {};
  if (Number.isFinite(input)) result.inputTokens = input;
  if (Number.isFinite(output)) result.outputTokens = output;
  if (Number.isFinite(total)) result.totalTokens = total;
  return Object.keys(result).length > 0 ? result : undefined;
}

let toolCallCounter = 0;

function nextToolCallId(): string {
  toolCallCounter += 1;
  return `call_${Date.now().toString(36)}_${toolCallCounter.toString(36)}`;
}

function transportOptions(settings: any) {
  const hasTimeout =
    settings?.timeout !== undefined ||
    settings?.headerTimeout !== undefined ||
    settings?.chunkTimeout !== undefined;
  const hasHttp =
    settings?.body !== undefined ||
    settings?.encoding !== undefined ||
    settings?.tls !== undefined ||
    settings?.query !== undefined;

  return mergeTransport({
    headers: settings?.headers,
    timeout: hasTimeout
      ? {
          total: settings?.timeout,
          headers: settings?.headerTimeout,
          chunk: settings?.chunkTimeout,
        }
      : undefined,
    http: hasHttp
      ? {
          body: settings?.body,
          encoding: settings?.encoding,
          tls: settings?.tls,
          query: settings?.query,
        }
      : undefined,
  });
}

const DeepbridProtocol = Protocol.make<Record<string, unknown>, string, string, ToolState>({
  id: ProtocolID.make(ROUTE_ID),
  body: {
    schema: Schema.Any,
    from: (request: any) => {
            const tools = flattenTools(request?.tools ?? []);
      const messages = Array.isArray(request?.messages) ? request.messages : [];
      const key = conversationKey(request);
      const stored = conversationStore.get(key);
      const isContinuation =
        Boolean(stored?.conversationId) && messages.length > (stored?.sentCount ?? 0);

      let message: string;
      if (isContinuation) {
        const lastMessage = messages[messages.length - 1];
        message = messageToText(lastMessage, MAX_LAST_MESSAGE_CHARS).trim()
          ? `${String(messages[messages.length - 1]?.role ?? "user").toUpperCase()}:\n${messageToText(
              lastMessage,
              MAX_LAST_MESSAGE_CHARS,
            )}`
          : "";
      } else {
        message = [systemText(request), transcript(request), toolInstructions(tools)]
          .filter((part) => part && part.trim().length > 0)
          .join("\n\n");
      }

      if (!message.trim()) {
        return Effect.fail(
          new AIError({
            reason: new InvalidRequestError({
              message: "Deepbrid request has no messages.",
            }),
          }),
        );
      }

      const body: Record<string, unknown> = {
        message,
        stream: false,
        temporary: false,
      };

      if (isContinuation && stored?.conversationId) {
        const conversationId = coerceConversationId(stored.conversationId);
        if (conversationId !== undefined) body.conversation_id = conversationId;
      } else {
        body.model = request?.model?.id ?? request?.model?.modelID ?? DEFAULT_MODEL;
        body.use_web = true;
      }

      return Effect.succeed(body);
    },
  },
  stream: {
    event: Schema.String,
    initial: (request: any) => {
      const messages = Array.isArray(request?.messages) ? request.messages : [];
      const key = conversationKey(request);
      const stored = conversationStore.get(key);
      const isContinuation =
        Boolean(stored?.conversationId) && messages.length > (stored?.sentCount ?? 0);
      return {
        availableToolNames: new Set<string>(
          flattenTools(request?.tools ?? [])
            .map((tool) => tool?.name)
            .filter((name: unknown): name is string => typeof name === "string"),
        ),
        conversationKey: key,
        sentCount: messages.length,
        conversationId: stored?.conversationId,
        isNewConversation: !isContinuation,
      };
    },
    step: (state, rawResponse: string) => {
      const parsed = parseDeepbridResponse(rawResponse);
      if ("error" in parsed) return Effect.fail(parsed.error);

      const response = parsed.value;
      const returnedConversationId =
        response?.conversation_id ??
        response?.message?.conversation_id ??
        response?.conversationId;
      if (returnedConversationId !== undefined && returnedConversationId !== null && state?.conversationKey) {
        conversationStore.set(state.conversationKey, {
          conversationId: String(returnedConversationId),
          sentCount: state.sentCount,
          lastMessageHash: "",
        });
      }
      const content = extractContent(response);
      const errorInfo = extractDeepbridError(response, content);
      if (errorInfo) {
        return Effect.fail(new AIError({ reason: classifyDeepbridError(errorInfo) }));
      }

      if (!content.trim()) {
        return Effect.fail(
          new AIError({
            reason: new InvalidProviderOutputError({
              message:
                "Deepbrid returned an empty response. The model may be busy, the request may have been filtered, or the conversation may have hit a provider limit.",
              body: safeBody(response),
              route: ROUTE_ID,
            }),
          }),
        );
      }

      const usage = extractUsage(response);
      const toolRequest = findToolRequest(content, state.availableToolNames);

      if (toolRequest) {
        const events: any[] = [
          { type: "step-start", index: 0 },
          {
            type: "tool-call",
            id: nextToolCallId(),
            name: toolRequest.name,
            input: toolRequest.input,
            providerExecuted: false,
          },
          {
            type: "step-finish",
            index: 0,
            reason: { normalized: "tool-calls" },
            ...(usage ? { usage } : {}),
          },
          {
            type: "finish",
            reason: { normalized: "tool-calls" },
            ...(usage ? { usage } : {}),
          },
        ];
        return Effect.succeed([state, events] as const);
      }

      const events: any[] = [
        { type: "step-start", index: 0 },
        { type: "text-start", id: "text-0" },
        { type: "text-delta", id: "text-0", text: content },
        { type: "text-end", id: "text-0", text: content },
        {
          type: "step-finish",
          index: 0,
          reason: { normalized: "stop" },
          ...(usage ? { usage } : {}),
        },
        {
          type: "finish",
          reason: { normalized: "stop" },
          ...(usage ? { usage } : {}),
        },
      ];
      return Effect.succeed([state, events] as const);
    },
  },
});

export const model = (modelID: string, settings: any = {}) => {
  const route = Route.make({
    id: ROUTE_ID,
    provider: ProviderID.make("deepbrid"),
    protocol: DeepbridProtocol,
    endpoint: Endpoint.path("/chat", {
      baseURL: settings?.baseURL ?? API_BASE_URL,
    }),
    auth: AuthOptions.bearer(settings, ["DEEPBRID_API_KEY"]),
    framing: Framing.document,
    options: transportOptions(settings),
  });

  return route.model({
    id: modelID,
    capabilities: { tools: { supported: true } },
  });
};

// Exported for local regression checks. Not part of the provider API.
export const __test = {
  truncateText,
  summarizeSchema,
  messageToText,
  systemText,
  transcript,
  toolInstructions,
  findToolRequest,
  parseDeepbridResponse,
  extractContent,
  extractDeepbridError,
  classifyDeepbridError,
  extractUsage,
  transportOptions,
};
