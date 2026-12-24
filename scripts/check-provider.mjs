import assert from "node:assert/strict";
import { __test, model } from "../src/index.ts";

const {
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
} = __test;

let checks = 0;

function check(name, fn) {
  try {
    fn();
    checks += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

check("truncateText keeps short text", () => {
  assert.equal(truncateText("hello", 10), "hello");
});

check("truncateText marks long text", () => {
  const output = truncateText("x".repeat(500), 100, "test");
  assert.ok(output.length <= 140, `length ${output.length}`);
  assert.match(output, /test characters truncated/);
});

check("summarizeSchema compacts objects, arrays, and enums", () => {
  const summary = summarizeSchema({
    type: "object",
    required: ["command"],
    properties: {
      command: { type: "string" },
      timeout: { type: "number" },
      mode: { enum: ["fast", "safe"] },
      files: { type: "array", items: { type: "string" } },
    },
  });
  assert.match(summary, /command: string/);
  assert.match(summary, /timeout\?: number/);
  assert.match(summary, /"fast" \| "safe"/);
  assert.match(summary, /Array<string>/);
});

check("systemText includes system parts", () => {
  const text = systemText({
    system: [{ type: "text", text: "SYSTEM_MARKER" }],
  });
  assert.match(text, /SYSTEM_MARKER/);
});

check("messageToText includes tool calls and results", () => {
  const text = messageToText({
    content: [
      { type: "text", text: "hello" },
      { type: "tool-call", name: "shell", id: "call_1", input: { command: "dir" } },
      { type: "tool-result", name: "shell", id: "call_1", result: { type: "text", value: "file.txt" } },
    ],
  });
  assert.match(text, /TOOL CALL/);
  assert.match(text, /TOOL RESULT/);
  assert.match(text, /file\.txt/);
});

check("messageToText includes attached media placeholders", () => {
  const text = messageToText({
    content: [
      { type: "text", text: "what is this?" },
      {
        type: "media",
        media: {
          mediaType: "image/png",
          source: { type: "base64", data: "QUJDRA==", mediaType: "image/png" },
        },
      },
    ],
  });
  assert.match(text, /what is this\?/);
  assert.match(text, /\[Attached image: image\.png\]/);
});

check("transcript includes system separately and omits old messages", () => {
  const messages = Array.from({ length: 50 }, (_, index) => ({
    role: "user",
    content: [{ type: "text", text: `message ${index} ${"x".repeat(4_000)}` }],
  }));
  const text = transcript({ messages });
  assert.match(text, /omitted to fit the context window/);
  assert.ok(text.length < 110_000, `length ${text.length}`);
  assert.match(text, /message 49/);
});

check("toolInstructions lists tools with compact schemas", () => {
  const text = toolInstructions([
    {
      type: "tool",
      name: "shell",
      description: "Run a shell command",
      inputSchema: {
        type: "object",
        required: ["command"],
        properties: { command: { type: "string" } },
      },
    },
  ]);
  assert.match(text, /name=shell/);
  assert.match(text, /command: string/);
  assert.match(text, /OPEN CODE TOOL CALLING PROTOCOL/);
});

check("findToolRequest accepts the main protocol", () => {
  const request = findToolRequest(
    '{"opencode_tool":{"name":"shell","input":{"command":"dir"}}}',
    new Set(["shell"]),
  );
  assert.deepEqual(request, { name: "shell", input: { command: "dir" } });
});

check("findToolRequest accepts the terminal protocol", () => {
  const request = findToolRequest(
    '{"deepbrid_tool":"terminal","command":"dir"}',
    new Set(["shell"]),
  );
  assert.deepEqual(request, { name: "shell", input: { command: "dir" } });
});

check("findToolRequest rejects unknown tools", () => {
  const request = findToolRequest(
    '{"opencode_tool":{"name":"missing","input":{}}}',
    new Set(["shell"]),
  );
  assert.equal(request, null);
});

check("parseDeepbridResponse parses JSON", () => {
  const parsed = parseDeepbridResponse('{"message":{"content":"hi"}}');
  assert.equal(parsed.value.message.content, "hi");
});

check("parseDeepbridResponse rejects empty bodies", () => {
  const parsed = parseDeepbridResponse("   ");
  assert.equal(parsed.error._tag, "InvalidOutput");
});

check("parseDeepbridResponse rejects HTML", () => {
  const parsed = parseDeepbridResponse("<!doctype html><html>blocked</html>");
  assert.equal(parsed.error._tag, "Authentication");
});

check("parseDeepbridResponse rejects invalid JSON", () => {
  const parsed = parseDeepbridResponse("{not json");
  assert.equal(parsed.error._tag, "InvalidOutput");
});

check("extractContent handles Deepbrid response shapes", () => {
  assert.equal(extractContent({ message: { content: "a" } }), "a");
  assert.equal(extractContent({ content: "b" }), "b");
  assert.equal(extractContent("c"), "c");
});

check("extractDeepbridError ignores success responses", () => {
  assert.equal(extractDeepbridError({ error: 0, code: "busy" }, "hello"), null);
  assert.equal(extractDeepbridError({ error: false, code: 200 }, ""), null);
});

check("extractDeepbridError detects errors", () => {
  const info = extractDeepbridError(
    { error: true, code: "busy", message: "Deepbrid is busy", retry_after: 3 },
    "",
  );
  assert.equal(info.code, "busy");
  assert.equal(info.retryAfterMs, 3_000);
});

check("extractDeepbridError uses a code when content is empty", () => {
  const info = extractDeepbridError({ code: "not_premium" }, "");
  assert.equal(info.code, "not_premium");
});

check("extractDeepbridError keeps a numeric status", () => {
  const info = extractDeepbridError(
    { error: 400, code: "missing_message", message: "Write a message first." },
    "",
  );
  assert.equal(info.status, "400");
  assert.equal(info.code, "missing_message");
});

check("classifyDeepbridError maps missing_message to InvalidRequest", () => {
  const reason = classifyDeepbridError({
    status: "400",
    code: "missing_message",
    message: "Write a message first.",
  });
  assert.equal(reason._tag, "InvalidRequest");
});

check("classifyDeepbridError maps HTTP status 429 to RateLimit", () => {
  const reason = classifyDeepbridError({ status: "429", code: "busy", message: "Busy" });
  assert.equal(reason._tag, "RateLimit");
});

check("classifyDeepbridError maps busy to RateLimit", () => {
  const reason = classifyDeepbridError({ code: "busy", message: "Deepbrid is busy" });
  assert.equal(reason._tag, "RateLimit");
});

check("classifyDeepbridError maps not_premium to QuotaExceeded", () => {
  const reason = classifyDeepbridError({ code: "not_premium", message: "Premium required" });
  assert.equal(reason._tag, "QuotaExceeded");
  assert.match(reason.message, /Premium account/);
});

check("classifyDeepbridError maps invalid keys to Authentication", () => {
  const reason = classifyDeepbridError({ code: "invalid_api_key", message: "Invalid key" });
  assert.equal(reason._tag, "Authentication");
});

check("classifyDeepbridError maps content policy", () => {
  const reason = classifyDeepbridError({ code: "content_policy", message: "Blocked" });
  assert.equal(reason._tag, "ContentFilter");
});

check("classifyDeepbridError maps context overflow", () => {
  const reason = classifyDeepbridError({
    code: "context_length_exceeded",
    message: "Too many tokens",
  });
  assert.equal(reason._tag, "ContextOverflow");
});

check("classifyDeepbridError maps model not found", () => {
  const reason = classifyDeepbridError({ code: "model_not_found", message: "Missing model" });
  assert.equal(reason._tag, "InvalidRequest");
});

check("classifyDeepbridError maps server errors", () => {
  const reason = classifyDeepbridError({ code: "server_error", message: "Internal error" });
  assert.equal(reason._tag, "Provider");
  assert.equal(reason.problem, "internal");
});

check("extractUsage reads token counts", () => {
  const usage = extractUsage({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  assert.deepEqual(usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
});

check("transportOptions maps timeouts, headers, and body", () => {
  const options = transportOptions({
    headers: { "X-Test": "1" },
    timeout: 1_000,
    headerTimeout: 2_000,
    chunkTimeout: 3_000,
    body: { use_web: false },
    encoding: "gzip",
  });
  assert.deepEqual(options.headers, { "X-Test": "1" });
  assert.deepEqual(options.timeout, { total: 1_000, headers: 2_000, chunk: 3_000 });
  assert.deepEqual(options.http.body, { use_web: false });
  assert.equal(options.http.encoding, "gzip");
});

check("model exposes tool capability", () => {
  const deepbrid = model("gpt-6.1-sol", {});
  assert.equal(deepbrid.id, "gpt-6.1-sol");
  assert.equal(deepbrid.provider, "deepbrid");
  assert.equal(deepbrid.capabilities.tools.supported, true);
});

console.log(`\n${checks} checks passed.`);
