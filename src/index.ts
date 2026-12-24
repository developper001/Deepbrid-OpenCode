import { appendFileSync } from "node:fs";
import { Stream } from "effect";

class _AIError extends Error {
  constructor(input) {
    const reason = input?.reason;
    super(reason?.message ?? input?.message ?? "AI error");
    this.name = "AIError";
    this.reason = reason;
    this._tag = "AI.Error";
  }
}

const AIError = Object.assign(_AIError, {
  InvalidRequest: class extends Error { constructor(o = {}) { super(o.message ?? "Invalid request"); this.name = "AIError.InvalidRequest"; this._tag = "AI.Error.InvalidRequest"; Object.assign(this, o); } },
  Authentication: class extends Error { constructor(o = {}) { super(o.message ?? "Authentication failed"); this.name = "AIError.Authentication"; this._tag = "AI.Error.Authentication"; Object.assign(this, o); } },
  RateLimit: class extends Error { constructor(o = {}) { super(o.message ?? "Rate limited"); this.name = "AIError.RateLimit"; this._tag = "AI.Error.RateLimit"; Object.assign(this, o); } },
  QuotaExceeded: class extends Error { constructor(o = {}) { super(o.message ?? "Quota exceeded"); this.name = "AIError.QuotaExceeded"; this._tag = "AI.Error.QuotaExceeded"; Object.assign(this, o); } },
  ContextOverflow: class extends Error { constructor(o = {}) { super(o.message ?? "Context overflow"); this.name = "AIError.ContextOverflow"; this._tag = "AI.Error.ContextOverflow"; Object.assign(this, o); } },
  PayloadTooLarge: class extends Error { constructor(o = {}) { super(o.message ?? "Payload too large"); this.name = "AIError.PayloadTooLarge"; this._tag = "AI.Error.PayloadTooLarge"; Object.assign(this, o); } },
  ContentFilter: class extends Error { constructor(o = {}) { super(o.message ?? "Content filtered"); this.name = "AIError.ContentFilter"; this._tag = "AI.Error.ContentFilter"; Object.assign(this, o); } },
  InvalidOutput: class extends Error { constructor(o = {}) { super(o.message ?? "Invalid output"); this.name = "AIError.InvalidOutput"; this._tag = "AI.Error.InvalidOutput"; Object.assign(this, o); } },
  Provider: class extends Error { constructor(o = {}) { super(o.message ?? "Provider error"); this.name = "AIError.Provider"; this._tag = "AI.Error.Provider"; Object.assign(this, o); } },
  Network: class extends Error { constructor(o = {}) { super(o.message ?? "Network error"); this.name = "AIError.Network"; this._tag = "AI.Error.Network"; Object.assign(this, o); } },
  Unsupported: class extends Error { constructor(o = {}) { super(o.message ?? "Unsupported"); this.name = "AIError.Unsupported"; this._tag = "AI.Error.Unsupported"; Object.assign(this, o); } },
});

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
  const baseURL = request?.model?.options?.baseURL ?? request?.settings?.baseURL ?? API_BASE_URL;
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
    ...(request?.model?.options?.headers ?? {}),
  };
  const body = {
    message,
    model: request?.model?.id ?? request?.model?.modelID ?? DEFAULT_MODEL,
    stream: false,
    temporary: false,
    use_web: true,
    ...(uploadedFiles.length > 0 ? { files: uploadedFiles.map((f) => f.id) } : {}),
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
      { type: "step-finish", index: 0, reason: "tool-calls", ...(usage ? { usage } : {}) },
      { type: "finish", reason: "tool-calls", ...(usage ? { usage } : {}) },
    ];
  }

  return [
    { type: "step-start", index: 0 },
    { type: "text-start", id: "text-0" },
    { type: "text-delta", id: "text-0", text: content },
    { type: "text-end", id: "text-0", text: content },
    { type: "step-finish", index: 0, reason: "stop", ...(usage ? { usage } : {}) },
    { type: "finish", reason: "stop", ...(usage ? { usage } : {}) },
  ];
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
    let eventsPromise;
    const load = () => {
      if (!eventsPromise) {
        try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"load-start"}) + "\n"); } catch {}
        eventsPromise = doChat(request, { apiKey: resolveRuntimeApiKey(request, runtime) })
          .then((events) => {
            try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"load-ok", count: events?.length, types: events?.map(e=>e?.type)}) + "\n"); } catch {}
            return events;
          })
          .catch((error) => {
            try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"load-error", message: String(error?.message || error)}) + "\n"); } catch {}
            throw error;
          });
      }
      return eventsPromise;
    };

    const makeAsyncIterator = () => async function* () {
      try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"iter-start"}) + "\n"); } catch {}
      const events = await load();
      for (const event of events) yield event;
      try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"iter-end"}) + "\n"); } catch {}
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
              try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"pipe", fnCount: _fns.length, mode:"effect+iter"}) + "\n"); } catch {}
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
    try { appendFileSync("C:/Users/l/AppData/Local/Temp/opencode/deepbrid-debug.log", JSON.stringify({phase:"run", mode:"effect+iter", hasPipe: typeof out.pipe, hasAsync: typeof out[Symbol.asyncIterator]}) + "\n"); } catch {}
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

function buildModel(modelID) {
  return {
    kind: "language",
    id: modelID,
    provider: "deepbrid",
    api: { ...deepbridApi },
    auth: { type: "none" },
    options: undefined,
    capabilities: undefined,
    compatibility: undefined,
    limits: undefined,
    cost: undefined,
    modalities: undefined,
  };
}

export function model(modelID) {
  return buildModel(modelID ?? DEFAULT_MODEL);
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
};