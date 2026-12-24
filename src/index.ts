import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIError } from "@opencode/ai";
import { Stream } from "effect";

const DEBUG_LOG = join(tmpdir(), "opencode", "deepbrid-debug.log");
const DEBUG_ENABLED = process.env.DEEPBRID_DEBUG === "1" || process.env.DEEPBRID_DEBUG === "true";

function debugLog(payload) {
  if (!DEBUG_ENABLED) return;
  try { appendFileSync(DEBUG_LOG, JSON.stringify(payload) + "\n"); } catch {}
}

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

function extForMediaType(mediaType) {
  const map = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
    "image/svg+xml": ".svg",
    "application/pdf": ".pdf",
  };
  return map[String(mediaType || "").toLowerCase()] || "";
}

function bytesFromBase64(base64) {
  const clean = String(base64).replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function base64FromBytes(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function extractMediaPayload(part) {
  if (!part || typeof part !== "object") return null;

  // OpenCode / @opencode/ai v2: { type: "media", media: Asset }
  if (part.type === "media" && part.media) {
    const media = part.media;
    const mediaType = String(media.mediaType || media?.source?.mediaType || "application/octet-stream");
    const name = typeof part.filename === "string" ? part.filename : typeof part.name === "string" ? part.name : undefined;

    if (typeof media.inline === "function") {
      const inline = media.inline();
      if (inline?.base64) return { base64: inline.base64, mediaType: inline.mediaType || mediaType, name };
      if (inline?.dataUrl) return { url: inline.dataUrl, mediaType: inline.mediaType || mediaType, name };
    }

    const source = media.source;
    if (source && typeof source === "object") {
      if (source.type === "base64" && typeof source.data === "string") {
        return { base64: source.data, mediaType: source.mediaType || mediaType, name };
      }
      if (source.type === "bytes" && source.data) {
        return { base64: base64FromBytes(source.data), mediaType: source.mediaType || mediaType, name };
      }
      if (source.type === "url" && typeof source.url === "string") {
        return { url: source.url, mediaType: source.mediaType || mediaType, name };
      }
    }

    // Fallback: plain object with data/url
    if (typeof media.data === "string") return { base64: media.data, mediaType, name };
    if (typeof media.url === "string") return { url: media.url, mediaType, name };
  }

  // Defensive: { type: "file", mediaType, data|url }
  if (part.type === "file" || part.type === "image") {
    const mediaType = String(part.mediaType || part.mimeType || part.mime_type || "application/octet-stream");
    const name = typeof part.filename === "string" ? part.filename : typeof part.name === "string" ? part.name : undefined;
    const data = part.data ?? part.image ?? part.content;
    if (typeof data === "string") {
      if (data.startsWith("data:") || data.startsWith("http://") || data.startsWith("https://")) {
        return { url: data, mediaType, name };
      }
      return { base64: data, mediaType, name };
    }
    if (data instanceof Uint8Array) return { base64: base64FromBytes(data), mediaType, name };
    if (typeof part.url === "string") return { url: part.url, mediaType, name };
  }

  return null;
}

function collectPendingMedia(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    const parts = Array.isArray(msg?.content) ? msg.content : [];
    const out = [];
    for (const part of parts) {
      const payload = extractMediaPayload(part);
      if (payload) out.push(payload);
    }
    return out;
  }
  return [];
}

function mediaLabel(payload, index) {
  const kind = String(payload?.mediaType || "").startsWith("image/") ? "image" : "file";
  const name = payload?.name || `${kind}${extForMediaType(payload?.mediaType) || ""}` || `${kind}-${index + 1}`;
  return `[Attached ${kind}: ${name}]`;
}

async function uploadMediaToDeepbrid(payload, context, baseURL) {
  let bytes;
  let mediaType = String(payload.mediaType || "application/octet-stream").toLowerCase();
  let name = payload.name || `upload${extForMediaType(mediaType) || ""}`;

  if (payload.base64) {
    bytes = bytesFromBase64(payload.base64);
  } else if (payload.url) {
    const url = String(payload.url);
    if (url.startsWith("data:")) {
      const m = url.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/i);
      if (!m) throw new Error("Unsupported data URL");
      if (m[1]) mediaType = m[1].toLowerCase();
      bytes = bytesFromBase64(m[2]);
      if (!payload.name) name = `upload${extForMediaType(mediaType) || ""}`;
    } else {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Failed to download attached file: HTTP ${r.status}`);
      const buf = await r.arrayBuffer();
      bytes = new Uint8Array(buf);
      const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (ct) mediaType = ct;
      if (!payload.name) name = `upload${extForMediaType(mediaType) || ""}`;
    }
  } else {
    throw new Error("Attached file has no data");
  }

  const form = new FormData();
  form.append("file", new Blob([bytes], { type: mediaType }), name);

  const endpoint = `${String(baseURL).replace(/\/+$/, "")}/upload`;
  const headers = { ...(context?.apiKey ? { Authorization: `Bearer ${context.apiKey}` } : {}) };
  const res = await fetch(endpoint, { method: "POST", headers, body: form });
  const raw = await res.text();

  let data = null;
  try { data = JSON.parse(raw); } catch {}

  if (!res.ok) {
    const info = data ? extractDeepbridError(data, "") : null;
    if (info) throw classifyDeepbridError(info);
    const message = data?.message || `Deepbrid upload failed (HTTP ${res.status}).`;
    throw new AIError.Provider({ message, body: safeBody(raw), problem: "internal" });
  }

  const file = data?.file ?? data?.data?.file ?? data;
  const id = file?.id ?? file?.file_id ?? file?.fileId;
  if (id === undefined || id === null || id === "") {
    const info = data ? extractDeepbridError(data, "") : null;
    if (info) throw classifyDeepbridError(info);
    throw new AIError.InvalidOutput({ message: "Deepbrid upload response did not include a file id.", body: safeBody(raw), route: ROUTE_ID });
  }
  return { id, name, mediaType, size: bytes.length };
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
      continue;
    }
    if (part?.type === "media" || part?.type === "file" || part?.type === "image") {
      const payload = extractMediaPayload(part);
      if (payload) {
        const kind = String(payload.mediaType || "").startsWith("image/") ? "image" : "file";
        const name = payload.name || `${kind}${extForMediaType(payload.mediaType) || ""}`;
        chunks.push(`[Attached ${kind}: ${name}]`);
      } else {
        chunks.push("[Attached file]");
      }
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
When you need to use a tool, reply with ONLY this JSON object and no Markdown (it must be valid JSON; escape quotes/newlines inside strings):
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

function extractLooseToolRequest(content, availableToolNames) {
  const nameMatch = content.match(/"name"\s*:\s*"([^"]+)"/);
  if (!nameMatch) return null;
  const name = nameMatch[1];
  if (!availableToolNames.has(name)) return null;

  // Common case: execute with code field. Be lenient about unescaped quotes.
  if (name === "execute") {
    const codeKey = content.match(/"code"\s*:\s*"/);
    if (codeKey) {
      const start = content.indexOf(codeKey[0]) + codeKey[0].length;
      const end = content.lastIndexOf('"}');
      if (end > start) {
        const code = content.slice(start, end).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
        return { name, input: { code } };
      }
    }
  }

  const inputMatch = content.match(/"input"\s*:\s*(\{[\s\S]*\})\s*\}?\s*$/);
  if (inputMatch) {
    try { return { name, input: JSON.parse(inputMatch[1]) }; } catch {}
  }
  return null;
}

function findToolRequest(content, availableToolNames) {
  if (!content.trim()) return null;
  for (const value of iterJsonObjects(content)) {
    const request = normalizeToolRequest(value, availableToolNames);
    if (request) return request;
  }
  return extractLooseToolRequest(content, availableToolNames);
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
  const base = { message, code: info.code };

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

const conversationIds = new Map();

function getConversationId(request) {
  const modelOptions = request?.model?.options ?? {};
  const explicit =
    modelOptions.conversation_id ??
    modelOptions.body?.conversation_id ??
    modelOptions.http?.body?.conversation_id ??
    request?.conversation_id ??
    request?.metadata?.conversation_id;
  if (explicit !== undefined && explicit !== null && explicit !== "") return explicit;

  const key = request?.metadata?.sessionID ?? request?.metadata?.sessionId ?? request?.sessionID ?? request?.sessionId;
  if (key && conversationIds.has(String(key))) return conversationIds.get(String(key));
  return undefined;
}

function rememberConversationId(request, value) {
  const id = value?.conversation_id ?? value?.conversation?.id ?? value?.message?.conversation_id;
  const key = request?.metadata?.sessionID ?? request?.metadata?.sessionId ?? request?.sessionID ?? request?.sessionId;
  if (!key || id === undefined || id === null || id === "") return;
  conversationIds.set(String(key), id);
}

async function* parseSSE(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = null;
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0 && eventName === null) return null;
    const evt = { event: eventName || "message", data: dataLines.join("\n") };
    eventName = null;
    dataLines = [];
    return evt;
  };

  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") {
        const evt = flush();
        if (evt) yield evt;
        continue;
      }
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) { eventName = line.slice(6).trimStart(); continue; }
      if (line.startsWith("data:")) { dataLines.push(line.slice(5).replace(/^ /, "")); continue; }
    }
    if (done) break;
  }
  if (buffer.length > 0) {
    let line = buffer;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.startsWith(":") && line !== "") {
      if (line.startsWith("event:")) eventName = line.slice(6).trimStart();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  const evt = flush();
  if (evt) yield evt;
}

function shouldBufferAsToolCall(text) {
  const s = text.trimStart();
  if (!s) return true;
  if (s.startsWith("{") || s.startsWith("```")) return true;
  return false;
}

function localTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch { return undefined; }
}

async function stopDeepbridConversation(baseURL, apiKey, conversationId) {
  if (conversationId === undefined || conversationId === null || conversationId === "") return;
  try {
    await fetch(`${String(baseURL).replace(/\/+$/, "")}/stop`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ conversation_id: conversationId }),
    });
  } catch {}
}

async function* doChat(request, context) {
  const modelOptions = request?.model?.options ?? {};
  const baseURL = modelOptions.baseURL ?? request?.settings?.baseURL ?? API_BASE_URL;
  const apiKey = context?.apiKey;
  const pendingMedia = collectPendingMedia(request);
  const uploadedFiles = [];

  for (const payload of pendingMedia) {
    const uploaded = await uploadMediaToDeepbrid(payload, { apiKey }, baseURL);
    uploadedFiles.push(uploaded);
  }

  let message = buildMessage(request);
  if (!message.trim() && uploadedFiles.length > 0) {
    const names = uploadedFiles.map((f) => f.name).join(", ");
    message = `Please analyze the attached file(s): ${names}`;
  }
  if (!message.trim()) {
    throw new AIError({ reason: new AIError.InvalidRequest({ message: "Deepbrid request has no messages." }) });
  }

  const url = `${String(baseURL).replace(/\/+$/, "")}/chat`;
  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(modelOptions.headers ?? {}),
  };
  const conversationId = getConversationId(request);
  const tz = localTimeZone();
  const body = {
    message,
    model: request?.model?.id ?? request?.model?.modelID ?? DEFAULT_MODEL,
    stream: true,
    temporary: false,
    use_web: true,
    ...(tz ? { tz } : {}),
    ...(conversationId ? { conversation_id: conversationId } : {}),
    ...(uploadedFiles.length > 0 ? { files: uploadedFiles.map((f) => f.id) } : {}),
    ...(modelOptions.body ?? modelOptions.http?.body ?? {}),
  };

  const timeoutMs = modelOptions.timeout?.total ?? modelOptions.timeout;
  const signals = [
    typeof timeoutMs === "number" && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    context?.signal,
    request?.signal,
  ].filter(Boolean);
  const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  const contentType = (response.headers.get("content-type") || "").toLowerCase();

  if (!response.ok || !contentType.includes("text/event-stream")) {
    const raw = await response.text();
    if (!response.ok) {
      const parsed = parseDeepbridResponse(raw);
      if ("error" in parsed) throw new AIError({ reason: parsed.error });
      const info = extractDeepbridError(parsed.value, extractContent(parsed.value));
      if (info) throw new AIError({ reason: classifyDeepbridError(info) });
      throw new AIError({ reason: new AIError.Provider({ message: `Deepbrid HTTP ${response.status}: ${truncateText(raw, MAX_ERROR_BODY_CHARS, "response")}`, problem: "internal" }) });
    }
    // Non-SSE success (fallback) - parse as JSON
    const parsed = parseDeepbridResponse(raw);
    if ("error" in parsed) throw new AIError({ reason: parsed.error });
    const value = parsed.value;
    rememberConversationId(request, value);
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
      yield { type: "step-start", index: 0 };
      yield { type: "tool-call", id: nextToolCallId(), name: toolRequest.name, input: toolRequest.input, providerExecuted: false };
      yield { type: "step-finish", index: 0, reason: "tool-calls", ...(usage ? { usage } : {}) };
      yield { type: "finish", reason: "tool-calls", ...(usage ? { usage } : {}) };
      return;
    }
    yield { type: "step-start", index: 0 };
    yield { type: "text-start", id: "text-0" };
    yield { type: "text-delta", id: "text-0", text: content };
    yield { type: "text-end", id: "text-0", text: content };
    yield { type: "step-finish", index: 0, reason: "stop", ...(usage ? { usage } : {}) };
    yield { type: "finish", reason: "stop", ...(usage ? { usage } : {}) };
    return;
  }

  let text = "";
  let buffered = "";
  let textStarted = false;
  let stepStarted = false;
  let sawDone = false;
  let doneData = null;
  let reasoningId = null;
  let reasoningText = "";
  let reasoningStarted = false;
  let reasoningEnded = false;
  let activeConversationId = conversationId;
  let completed = false;
  const availableToolNames = new Set(flattenTools(request?.tools ?? []).map((tool) => tool?.name).filter((name) => typeof name === "string"));

  const ensureStep = function* () {
    if (stepStarted) return;
    stepStarted = true;
    yield { type: "step-start", index: 0 };
  };
  const ensureTextStart = function* () {
    if (textStarted) return;
    textStarted = true;
    yield { type: "text-start", id: "text-0" };
  };
  const ensureReasoningStart = function* () {
    if (reasoningStarted) return;
    reasoningStarted = true;
    reasoningId = reasoningId || `reasoning_${Date.now().toString(36)}`;
    yield { type: "reasoning-start", id: reasoningId };
  };
  const endReasoning = function* () {
    if (!reasoningStarted || reasoningEnded) return;
    reasoningEnded = true;
    yield { type: "reasoning-end", id: reasoningId, ...(reasoningText ? { text: reasoningText } : {}) };
  };

  try {
  for await (const evt of parseSSE(response)) {
    let data = null;
    try { data = evt.data ? JSON.parse(evt.data) : null; } catch { data = null; }

    if (evt.event === "start") {
      rememberConversationId(request, data);
      if (data?.conversation_id !== undefined && data?.conversation_id !== null) activeConversationId = data.conversation_id;
      continue;
    }
    if (evt.event === "status" || evt.event === "notice" || evt.event === "sources") {
      continue;
    }
    if (evt.event === "thought") {
      for (const e of endReasoning()) yield e;
      continue;
    }
    if (evt.event === "think") {
      const chunk = typeof data?.t === "string" ? data.t : "";
      if (!chunk) continue;
      for (const e of ensureStep()) yield e;
      for (const e of ensureReasoningStart()) yield e;
      reasoningText += chunk;
      yield { type: "reasoning-delta", id: reasoningId, text: chunk };
      continue;
    }
    if (evt.event === "error") {
      const info = extractDeepbridError(data, data?.message ?? "");
      if (info) throw new AIError({ reason: classifyDeepbridError(info) });
      throw new AIError({ reason: new AIError.Provider({ message: data?.message || "Deepbrid stream error", code: data?.code, problem: "internal" }) });
    }
    if (evt.event === "title") {
      continue;
    }
    if (evt.event === "done") {
      sawDone = true;
      doneData = data;
      rememberConversationId(request, data);
      continue;
    }

    // default message event: text delta {t: "..."}
    const chunk = typeof data?.t === "string" ? data.t : "";
    if (!chunk) continue;

    if (!textStarted) {
      buffered += chunk;
      if (shouldBufferAsToolCall(buffered)) {
        // keep buffering until done (tool calls are small)
        continue;
      }
      // It's normal text - flush buffer as first delta
      for (const e of ensureStep()) yield e;
      for (const e of endReasoning()) yield e;
      for (const e of ensureTextStart()) yield e;
      text += buffered;
      yield { type: "text-delta", id: "text-0", text: buffered };
      buffered = "";
      continue;
    }

    text += chunk;
    yield { type: "text-delta", id: "text-0", text: chunk };
  }
  completed = true;
  } catch (e) {
    if (activeConversationId) await stopDeepbridConversation(baseURL, apiKey, activeConversationId);
    throw e;
  } finally {
    if (!completed && activeConversationId) await stopDeepbridConversation(baseURL, apiKey, activeConversationId);
  }

  // Stream ended
  if (buffered) {
    // We buffered because it looked like a tool call; decide now.
    text += buffered;
    buffered = "";
  }

  // If the done payload contains the final message content, prefer it when we got nothing
  if (!text.trim() && doneData?.message?.content) {
    text = String(doneData.message.content);
  }

  const usage = extractUsage(doneData?.message ?? doneData);
  const toolRequest = findToolRequest(text, availableToolNames);
  if (toolRequest) {
    for (const e of endReasoning()) yield e;
    if (!stepStarted) yield { type: "step-start", index: 0 };
    yield { type: "tool-call", id: nextToolCallId(), name: toolRequest.name, input: toolRequest.input, providerExecuted: false };
    yield { type: "step-finish", index: 0, reason: "tool-calls", ...(usage ? { usage } : {}) };
    yield { type: "finish", reason: "tool-calls", ...(usage ? { usage } : {}) };
    return;
  }

  if (!text.trim()) {
    for (const e of endReasoning()) yield e;
    if (doneData?.error) {
      const info = extractDeepbridError(doneData.error, doneData?.error?.message ?? "");
      if (info) throw new AIError({ reason: classifyDeepbridError(info) });
    }
    throw new AIError({ reason: new AIError.InvalidOutput({ message: "Deepbrid returned an empty response. The model may be busy, the request may have been filtered, or the conversation may have hit a provider limit.", body: safeBody(doneData), route: ROUTE_ID }) });
  }

  if (!stepStarted) yield { type: "step-start", index: 0 };
  for (const e of endReasoning()) yield e;
  if (!textStarted) {
    yield { type: "text-start", id: "text-0" };
    yield { type: "text-delta", id: "text-0", text };
  }
  yield { type: "text-end", id: "text-0", text };
  yield { type: "step-finish", index: 0, reason: "stop", ...(usage ? { usage } : {}) };
  yield { type: "finish", reason: "stop", ...(usage ? { usage } : {}) };
}

const deepbridApi = {
  name: ROUTE_ID,
  kind: "language",
  compact: undefined,
  baseURL: API_BASE_URL,
  metadataKey: "deepbrid",
  auth: { type: "api-key", env: ["DEEPBRID_API_KEY"], header: "authorization", prefix: "Bearer " },
  query: undefined,
  options: undefined,
  capabilities: undefined,
  compatibility: undefined,
  with(patch) { return { ...this, ...patch }; },
  run(request, runtime) {
    let state = null;
    const getState = () => {
      if (state) return state;
      debugLog({ phase: "load-start" });
      const buf = [];
      const waiters = [];
      state = { buf, waiters, done: false, err: null, started: false };
      state.started = true;
      (async () => {
        try {
          for await (const ev of doChat(request, { apiKey: resolveRuntimeApiKey(request, runtime), signal: runtime?.signal ?? undefined })) {
            buf.push(ev);
            waiters.splice(0).forEach((w) => w());
          }
          state.done = true;
          debugLog({ phase: "load-ok", count: buf.length, types: buf.map((e) => e?.type) });
        } catch (error) {
          state.err = error;
          state.done = true;
          debugLog({ phase: "load-error", message: String(error?.message || error) });
        }
        waiters.splice(0).forEach((w) => w());
      })();
      return state;
    };

    const makeAsyncIterator = () => async function* () {
      const s = getState();
      debugLog({ phase: "iter-start" });
      let i = 0;
      while (true) {
        if (i < s.buf.length) { yield s.buf[i++]; continue; }
        if (s.done) {
          if (s.err) throw s.err;
          debugLog({ phase: "iter-end" });
          return;
        }
        await new Promise((resolve) => s.waiters.push(resolve));
      }
    };

    const wrap = (obj) => {
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) obj = {};
      if (typeof obj[Symbol.asyncIterator] !== "function") {
        try { Object.defineProperty(obj, Symbol.asyncIterator, { value: makeAsyncIterator(), configurable: true, writable: true }); } catch {}
      }
      return new Proxy(obj, {
        get(target, prop, receiver) {
          if (prop === Symbol.asyncIterator) return makeAsyncIterator();
          if (prop === "pipe") {
            return function (..._fns) {
              debugLog({ phase: "pipe", fnCount: _fns.length, mode: "effect+iter" });
              return wrap(target);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    };

    const iterable = { [Symbol.asyncIterator]: makeAsyncIterator() };
    const base = Stream.fromAsyncIterable(iterable);
    const out = wrap(base);
    debugLog({ phase: "run", mode: "effect+iter", hasPipe: typeof out.pipe, hasAsync: typeof out[Symbol.asyncIterator] });
    return out;
  },
};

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

function transportOptions(settings = {}) {
  const out = {};
  if (settings.headers !== undefined) out.headers = settings.headers;
  const timeout = {};
  if (settings.timeout !== undefined) timeout.total = settings.timeout;
  if (settings.headerTimeout !== undefined) timeout.headers = settings.headerTimeout;
  if (settings.chunkTimeout !== undefined) timeout.chunk = settings.chunkTimeout;
  if (Object.keys(timeout).length > 0) out.timeout = timeout;
  const http = {};
  if (settings.body !== undefined) http.body = settings.body;
  if (settings.encoding !== undefined) http.encoding = settings.encoding;
  if (Object.keys(http).length > 0) out.http = http;
  if (settings.baseURL !== undefined) out.baseURL = settings.baseURL;
  if (settings.tls !== undefined) out.tls = settings.tls;
  if (settings.query !== undefined) out.query = settings.query;
  return out;
}

function buildModel(modelID, settings = {}) {
  const options = transportOptions(settings);
  return {
    kind: "language",
    id: modelID,
    provider: "deepbrid",
    api: { ...deepbridApi },
    auth: { type: "none" },
    options: Object.keys(options).length > 0 ? options : undefined,
    capabilities: {
      tools: { supported: true },
      vision: { supported: true },
      reasoning: { supported: false },
      streaming: { supported: false },
    },
    compatibility: undefined,
    limits: undefined,
    cost: undefined,
    modalities: undefined,
  };
}

export function model(modelID, settings = {}) {
  return buildModel(modelID ?? DEFAULT_MODEL, settings);
}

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
  transportOptions,
};