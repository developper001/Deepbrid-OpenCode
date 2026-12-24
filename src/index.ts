import { Effect, Stream } from "effect";
import { Api, Provider, AIError } from "@opencode/ai";
import { appendFileSync } from "node:fs";

const API_BASE_URL = "https://www.deepbrid.com/api/v1/ai";
const ROUTE_ID = "deepbrid-chat";
const DEFAULT_MODEL = "gpt-6.1-sol";

const MAX_TOOL_RESULT_CHARS = 10_000;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_LAST_MESSAGE_CHARS = 40_000;
const MAX_TRANSCRIPT_CHARS = 100_000;
const MAX_TOOL_DESCRIPTION_CHARS = 600;
const MAX_TOOL_LIST_CHARS = 40_000;
const MAX_ERROR_BODY_CHARS = 2_000;

type ToolRequest = {
  name: string;
  input: unknown;
};

type DeepbridErrorInfo = {
  code: string;
  message: string;
  status?: string;
  retryAfterMs?: number;
};

function truncateText(text, max, label = "content") {
  if (text.length <= max) return text;
  const head = Math.max(0, Math.floor(max * 0.7));
  const tail = Math.max(0, max - head - 120);
  const omitted = Math.max(0, text.length - head - tail);
  const ending = tail > 0 ? `\n\n${text.slice(text.length - tail)}` : "";
  return `${text.slice(0, head)}\n\n[... ${omitted} ${label} characters truncated ...]${ending}`;
}

function stringify(value) {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function flattenTools(tools) {
  const result = [];
  for (const tool of tools ?? []) {
    if (tool?.type === "namespace" && Array.isArray(tool.tools)) {
      result.push(...flattenTools(tool.tools));
    } else if (tool?.type === "tool" || tool?.name) {
      result.push(tool);
    }
  }
  return result;
}

function textOfPart(part) {
  if (part?.type === "text" && typeof part?.text === "string") return part.text;
  return "";
}

function toolResultToText(part) {
  const result = part?.result;
  let text;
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

function messageToText(message, maxChars = MAX_MESSAGE_CHARS) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const chunks = [];
  for (const part of parts) {
    if (part?.type === "text") {
      const text = textOfPart(part);
      if (text) chunks.push(text);
      continue;
    }
    if (part?.type === "tool-call") {
      chunks.push(["TOOL CALL", `name=${part?.name ?? ""}`, `id=${part?.id ?? ""}`, `input=${stringify(part?.input ?? {})}`].join("\n"));
      continue;
    }
    if (part?.type === "tool-result") {
      chunks.push(["TOOL RESULT", `name=${part?.name ?? ""}`, `id=${part?.id ?? ""}`, toolResultToText(part)].join("\n"));
    }
  }
  return truncateText(chunks.join("\n"), maxChars, "message");
}

function systemText(request) {
  const parts = Array.isArray(request?.system) ? request.system : [];
  const text = parts.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n\n");
  return truncateText(text, MAX_MESSAGE_CHARS, "system prompt");
}

function transcript(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const entries = [];
  let lastNonEmpty = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messageToText(messages[index], MAX_LAST_MESSAGE_CHARS).trim()) { lastNonEmpty = index; break; }
  }
  for (let index = 0; index < messages.length; index += 1) {
    const maxChars = index === lastNonEmpty ? MAX_LAST_MESSAGE_CHARS : MAX_MESSAGE_CHARS;
    const text = messageToText(messages[index], maxChars);
    if (!text.trim()) continue;
    const role = String(messages[index]?.role ?? "user").toUpperCase();
    entries.push(`${role}:\n${text}`);
  }
  const kept = [];
  let total = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const cost = entry.length + 2;
    if (kept.length > 0 && total + cost > MAX_TRANSCRIPT_CHARS) break;
    kept.unshift(entry);
    total += cost;
  }
  const omitted = entries.length - kept.length;
  const prefix = omitted > 0 ? `[Earlier ${omitted} message(s) omitted to fit the context window.]\n\n` : "";
  return `${prefix}${kept.join("\n\n")}`;
}

function summarizeSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object") return "any";
  if (depth > 4) return "...";
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (Array.isArray(schema.anyOf)) return schema.anyOf.map((item) => summarizeSchema(item, depth + 1)).join(" | ");
  if (Array.isArray(schema.oneOf)) return schema.oneOf.map((item) => summarizeSchema(item, depth + 1)).join(" | ");
  if (schema.type === "array" || schema.items) return `Array<${summarizeSchema(schema.items, depth + 1)}>`;
  if (schema.type === "object" || schema.properties) {
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const keys = Object.keys(properties);
    const shown = keys.slice(0, 25).map((key) => {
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

function toolInstructions(tools) {
  const available = flattenTools(tools);
  if (available.length === 0) return "";
  const toolList = available.map((tool) => {
    const description = truncateText(String(tool.description ?? ""), MAX_TOOL_DESCRIPTION_CHARS, "tool description");
    return [`name=${tool.name}`, `description=${description}`, `inputSchema=${summarizeSchema(tool.inputSchema ?? {})}`].join("\n");
  }).join("\n\n");
  return `\n\nOPEN CODE TOOL CALLING PROTOCOL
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

function stripCodeFence(text) {
  return text.replace(/```(?:json|JSON)?\s*/g, "").replace(/```/g, "").trim();
}

function findObjectEnd(text, start) {
  let depth = 0; let inString = false; let escaped = false;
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
    else if (character === "}") { depth--; if (depth === 0) return position; }
  }
  return null;
}

function* scanBalancedObjects(text) {
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start < 0) return;
    const end = findObjectEnd(text, start);
    if (end === null) return;
    const snippet = text.slice(start, end + 1);
    try { yield JSON.parse(snippet); } catch {}
    index = end + 1;
  }
}

function* iterJsonObjects(text) {
  const stripped = text.trim();
  if (!stripped) return;
  try { yield JSON.parse(stripped); return; } catch {}
  const unfenced = stripCodeFence(stripped);
  try { yield JSON.parse(unfenced); return; } catch {}
  yield* scanBalancedObjects(stripped);
}

function normalizeToolRequest(value, availableToolNames) {
  if (!value || typeof value !== "object") return null;
  if (value.type === "tool-call" && typeof value.name === "string") {
    if (!availableToolNames.has(value.name)) return null;
    return { name: value.name, input: value.input ?? {} };
  }
  const wrapped = value.opencode_tool ?? value.tool_call ?? value.tool;
  if (wrapped && typeof wrapped === "object" && typeof wrapped.name === "string") {
    if (!availableToolNames.has(wrapped.name)) return null;
    return { name: wrapped.name, input: wrapped.input ?? wrapped.arguments ?? {} };
  }
  if (value.deepbrid_tool === "terminal" && typeof value.command === "string") {
    if (!availableToolNames.has("shell")) return null;
    return { name: "shell", input: { command: value.command, ...(typeof value.workdir === "string" ? { workdir: value.workdir } : {}), ...(typeof value.cwd === "string" ? { workdir: value.cwd } : {}) } };
  }
  if (value.deepbrid_tool === "opencode" && typeof value.name === "string") {
    if (!availableToolNames.has(value.name)) return null;
    return { name: value.name, input: value.input ?? value.arguments ?? {} };
  }
  return null;
}

function findToolRequest(content, availableToolNames) {
  if (!content.trim()) return null;
  for (const value of iterJsonObjects(content)) {
    const request = normalizeToolRequest(value, availableToolNames);
    if (request) return request;
  }
  return null;
}

function looksLikeHtml(text) {
  return /^\s*<(?:!doctype\s+html|html|head|body)/i.test(text);
}

function safeBody(response) {
  try {
    const text = typeof response === "string" ? response : JSON.stringify(response);
    return text ? truncateText(text, MAX_ERROR_BODY_CHARS, "response") : undefined;
  } catch { return undefined; }
}

function extractContent(response) {
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object") return "";
  const message = response.message;
  if (message && typeof message === "object" && typeof message.content === "string") return message.content;
  if (typeof message === "string") return message;
  if (typeof response.content === "string") return response.content;
  if (typeof response.text === "string") return response.text;
  return "";
}

function isTruthyError(value) {
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "0" && value !== "";
}

function extractDeepbridError(response, content) {
  if (!response || typeof response !== "object") return null;
  const rawError = response.error;
  const codeValue = response.code;
  const messageValue = response.message;
  const hasError = isTruthyError(rawError);
  const code = typeof codeValue === "string" || typeof codeValue === "number" ? String(codeValue) : typeof rawError === "string" ? rawError : "";
  const isSuccessCode = /^(0|200|ok|success|true)$/i.test(code);
  if (!hasError && (content.trim() || !isTruthyError(codeValue) || isSuccessCode)) return null;
  const message = typeof messageValue === "string" && messageValue.trim() ? messageValue : typeof rawError === "string" && rawError.trim() ? rawError : "Deepbrid AI Chat failed.";
  const retryAfterMs = Number(response.retry_after_ms ?? response.retryAfterMs);
  const retryAfterSeconds = Number(response.retry_after ?? response.retryAfter);
  const retryAfter = Number.isFinite(retryAfterMs) ? retryAfterMs : Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1000 : undefined;
  const status = typeof rawError === "number" || /^\d{3}$/.test(String(rawError ?? "")) ? String(rawError) : undefined;
  return { code: code || "chat_error", message, ...(status ? { status } : {}), ...(retryAfter !== undefined ? { retryAfterMs: Math.max(0, retryAfter) } : {}) };
}

function classifyDeepbridError(info) {
  const text = `${info.status ?? ""} ${info.code} ${info.message}`.toLowerCase();
  const retryHint = info.retryAfterMs !== undefined && info.retryAfterMs > 0 ? ` Retry in about ${Math.max(1, Math.round(info.retryAfterMs / 1000))}s.` : "";
  const message = `${info.message} (${info.code}).${retryHint}`;
  const base = { message, code: info.code, body: undefined };

  if (/not[_\s-]?premium|premium|subscription|upgrade|plan|daily[_\s-]?limit|quota/.test(text)) {
    const suffix = /premium|subscription|upgrade|plan/.test(text) ? " Deepbrid AI Chat requires a Premium account." : "";
    return new AIError.QuotaExceeded({ ...base, message: `${message}${suffix}` });
  }
  if (/unauthor|invalid[_\s-]?api[_\s-]?key|forbidden|401|403/.test(text)) {
    return new AIError.Authentication(base);
  }
  if (/context|token|too[_\s-]?long|length/.test(text)) {
    return new AIError.ContextOverflow(base);
  }
  if (/payload|too[_\s-]?large/.test(text)) {
    return new AIError.PayloadTooLarge(base);
  }
  if (/rate[_\s-]?limit|too[_\s-]?many[_\s-]?request|busy|429/.test(text)) {
    return new AIError.RateLimit({ ...base, retryAfterMs: info.retryAfterMs });
  }
  if (/content[_\s-]?policy|safety|moderation|filter|blocked/.test(text)) {
    return new AIError.ContentFilter(base);
  }
  if (/not[_\s-]?found|invalid[_\s-]?model|model[_\s-]?not[_\s-]?found|missing[_\s-]?message|invalid[_\s-]?request|bad[_\s-]?request|400|404/.test(text)) {
    return new AIError.InvalidRequest(base);
  }
  if (/server|internal|unavailable|overload|timeout|500|502|503|504/.test(text)) {
    return new AIError.Provider({ ...base, problem: "internal", retryAfterMs: info.retryAfterMs });
  }
  return new AIError.Provider({ ...base, problem: "unknown" });
}

function parseDeepbridResponse(raw) {
  const text = raw.trim();
  if (!text) {
    return { error: new AIError.InvalidOutput({ message: "Deepbrid returned an empty response body.", route: ROUTE_ID }) };
  }
  if (looksLikeHtml(text)) {
    return { error: new AIError.Authentication({ message: "Deepbrid returned an HTML page instead of JSON. This usually means Cloudflare blocked the request, the session expired, or DEEPBRID_API_KEY is invalid. Start a new session or check the key.", body: truncateText(text, MAX_ERROR_BODY_CHARS, "response") }) };
  }
  try { return { value: JSON.parse(text) }; } catch {
    return { error: new AIError.InvalidOutput({ message: "Deepbrid returned invalid JSON.", body: truncateText(text, MAX_ERROR_BODY_CHARS, "response"), route: ROUTE_ID }) };
  }
}

function extractUsage(response) {
  const usage = response?.usage ?? response?.message?.usage;
  if (!usage || typeof usage !== "object") return undefined;
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.inputTokens);
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.outputTokens);
  const total = Number(usage.total_tokens ?? usage.totalTokens);
  const result = {};
  if (Number.isFinite(input)) result.inputTokens = input;
  if (Number.isFinite(output)) result.outputTokens = output;
  if (Number.isFinite(total)) result.totalTokens = total;
  return Object.keys(result).length > 0 ? result : undefined;
}

let toolCallCounter = 0;
function nextToolCallId() {
  toolCallCounter += 1;
  return `call_${Date.now().toString(36)}_${toolCallCounter.toString(36)}`;
}

function buildMessage(request) {
  const tools = flattenTools(request?.tools ?? []);
  return [systemText(request), transcript(request), toolInstructions(tools)].filter((part) => part && part.trim().length > 0).join("\n\n");
}

async function doChat(request, context) {
  const message = buildMessage(request);
  if (!message.trim()) {
    throw new AIError({ reason: new AIError.InvalidRequest({ message: "Deepbrid request has no messages." }) });
  }

  const baseURL = request?.model?.options?.baseURL ?? request?.settings?.baseURL ?? API_BASE_URL;
  const url = `${String(baseURL).replace(/\/+$/, "")}/chat`;
  const headers = {
    "Content-Type": "application/json",
    ...(context?.apiKey ? { Authorization: `Bearer ${context.apiKey}` } : {}),
    ...(request?.model?.options?.headers ?? {}),
  };
  const body = {
    message,
    model: request?.model?.id ?? request?.model?.modelID ?? DEFAULT_MODEL,
    stream: false,
    temporary: false,
    use_web: true,
    ...(request?.model?.options?.body ?? {}),
  };

  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const raw = await response.text();

  if (!response.ok) {
    // Let opencode see HTTP errors as provider errors.
    const parsed = parseDeepbridResponse(raw);
    if ("error" in parsed) throw new AIError({ reason: parsed.error });
    const info = extractDeepbridError(parsed.value, extractContent(parsed.value));
    if (info) throw new AIError({ reason: classifyDeepbridError(info) });
    throw new AIError({ reason: new AIError.Provider({ message: `Deepbrid HTTP ${response.status}: ${truncateText(raw, MAX_ERROR_BODY_CHARS, "response")}`, problem: "internal" }) });
  }

  const parsed = parseDeepbridResponse(raw);
  if ("error" in parsed) throw new AIError({ reason: parsed.error });
  const value = parsed.value;
  const content = extractContent(value);
  const errorInfo = extractDeepbridError(value, content);
  if (errorInfo) throw new AIError({ reason: classifyDeepbridError(errorInfo) });
  if (!content.trim()) {
    throw new AIError({ reason: new AIError.InvalidOutput({ message: "Deepbrid returned an empty response. The model may be busy, the request may have been filtered, or the conversation may have hit a provider limit.", body: safeBody(value), route: ROUTE_ID }) });
  }

  const usage = extractUsage(value);
  const availableToolNames = new Set(flattenTools(request?.tools ?? []).map((tool) => tool?.name).filter((name) => typeof name === "string"));
  const toolRequest = findToolRequest(content, availableToolNames);

  if (toolRequest) {
    return [
      { type: "step-start", index: 0 },
      { type: "tool-call", id: nextToolCallId(), name: toolRequest.name, input: toolRequest.input, providerExecuted: false },
      { type: "step-finish", index: 0, reason: { normalized: "tool-calls" }, ...(usage ? { usage } : {}) },
      { type: "finish", reason: { normalized: "tool-calls" }, ...(usage ? { usage } : {}) },
    ];
  }

  return [
    { type: "step-start", index: 0 },
    { type: "text-start", id: "text-0" },
    { type: "text-delta", id: "text-0", text: content },
    { type: "text-end", id: "text-0", text: content },
    { type: "step-finish", index: 0, reason: { normalized: "stop" }, ...(usage ? { usage } : {}) },
    { type: "finish", reason: { normalized: "stop" }, ...(usage ? { usage } : {}) },
  ];
}

const deepbridApi = Api.make({
  name: ROUTE_ID,
  kind: "language",
  stream(request, context) {
    return Stream.unwrap(
      Effect.tryPromise({
        try: () => doChat(request, context),
        catch: (error) => {
          if (error && typeof error === "object" && "_tag" in error && String(error._tag).startsWith("AI.Error")) return error;
          return new AIError({ reason: new AIError.Network({ message: error instanceof Error ? error.message : String(error), transport: "http", operation: "request" }) });
        },
      }).pipe(Effect.map((events) => Stream.fromIterable(events)))
    );
  },
});

const deepbrid = Provider.make({
  id: "deepbrid",
  name: "Deepbrid",
  baseURL: API_BASE_URL,
  auth: Provider.apiKey("DEEPBRID_API_KEY"),
  apis: { language: deepbridApi },
});

// OpenCode may load this provider with a different @opencode/ai module instance
// than the one imported here. The public API view uses an instance-local Symbol,
// so the runtime's internal() can't unwrap it and rejects the model. Merge the
// internal record onto the view so cross-copy internal() accepts it via "run".
function exposeInternalApi(api) {
  if (!api || typeof api !== "object") return api;
  if (Object.prototype.hasOwnProperty.call(api, "__deepbridCrossCopy")) return api;
  const sym = Object.getOwnPropertySymbols(api).find((s) => String(s) === "Symbol(opencode.ai.api)");
  if (!sym) return api;
  const record = api[sym];
  if (!record || typeof record !== "object" || (!("run" in record) && !("protocol" in record))) return api;
  for (const [key, value] of Object.entries(record)) {
    if (!(key in api)) api[key] = value;
  }
  // view.with() returns a fresh view; wrap it so the result stays cross-copy safe.
  const originalWith = api.with;
  if (typeof originalWith === "function") {
    api.with = (patch) => exposeInternalApi(originalWith(patch));
  }
  Object.defineProperty(api, "__deepbridCrossCopy", { value: true, enumerable: false });
  return api;
}

function exposeModelApi(value) {
  if (!value || typeof value !== "object") return value;
  if ("api" in value) exposeInternalApi(value.api);
  return value;
}

const baseModel = Provider.entrypoint(deepbrid);

function resolveRuntimeApiKey(request, runtime) {
  let key = request?.apiKey ?? runtime?.apiKey ?? runtime?.auth?.key;
  if (key && typeof key === "object") {
    if (typeof key.value === "string") key = key.value;
    else if (typeof key.secret === "string") key = key.secret;
    else if (typeof key.key === "string") key = key.key;
    else key = undefined;
  }
  if (typeof key !== "string" || !key) key = process.env.DEEPBRID_API_KEY;
  return key;
}

export const model = (modelID, ...settings) => {
  const m = baseModel(modelID, ...settings);
  exposeModelApi(m);
  // Cross-copy runtime may consume run() as an async iterable (server path) or as
  // an Effect Stream with .pipe() (standalone path). Provide both protocols.
  // The original Effect-based run remains on the symbol record for same-copy usage.
  if (m && typeof m === "object" && m.api && typeof m.api === "object") {
    const originalRun = m.api.run;
    m.api.run = (request, runtime) => {
      let eventsPromise;
      const load = () => {
        eventsPromise ??= doChat(request, { apiKey: resolveRuntimeApiKey(request, runtime) });
        return eventsPromise;
      };

      const make = () => {
        const it = async function* () {
          const events = await load();
          for (const event of events) yield event;
        };
        const stream = {
          // for runtimes that async-iterate directly
          [Symbol.asyncIterator]: it,
          // for runtimes that call .pipe()
          pipe(..._fns) {
            try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"pipe", fnCount: _fns.length, mode:"plain"}) + "\n"); } catch {}
            return make();
          },
          // minimal Effect-stream-like shape to avoid "e.transform" crashes
          channel: {
            transform() { return stream.channel; },
            pipe() { return stream.channel; },
          },
          _tag: "Stream",
        };
        return stream;
      };

      const out = make();
      try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"run", mode:"plain-safe", hasPipe: typeof out.pipe, hasAsync: typeof out[Symbol.asyncIterator], hasChannel: !!out.channel}) + "\n"); } catch {}
      return out;
    };
  }
  return m;
};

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
  buildMessage,
};
