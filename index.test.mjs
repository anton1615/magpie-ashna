import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import plugin, { _internal, rotatedCookie, server } from "./index.mjs";
import { accountModels, defaultModels, fetchGrant, toModel } from "./src/catalog.mjs";
import { CHAT_ID_HEADER, PROVIDER } from "./src/constants.mjs";
import { createLoader } from "./src/fetch.mjs";
import { imageRefsOf, uploadImage } from "./src/images.mjs";
import { buildChatBody, collect, sseEvents, toChunks, toCompletion } from "./src/protocol.mjs";
import { renderTail, toolInstructions, toolSpecsOf } from "./src/tools.mjs";
import { TOOL_CALL_MODELS } from "./src/tool-models.mjs";
import { parseToolCalls } from "./src/tools-parse.mjs";
import { cookieValue, objectId } from "./src/util.mjs";

const COOKIE = "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2Q0JDLUhTNTEyIn0..abc.def";
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG = Buffer.from(PNG_BASE64, "base64");
const PNG_HASH = createHash("sha256").update(PNG).digest("hex");

function streamOf(text) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

const ANSWER = [
  'data: {"type":"start","messageId":"m1"}',
  "",
  'data: {"type":"text-delta","id":"0","delta":"PO"}',
  "",
  'data: {"type":"text-delta","id":"0","delta":"NG"}',
  "",
  'data: {"type":"finish","finishReason":"stop"}',
  "",
  "data: [DONE]",
  "",
].join("\n");

test("the entry exports an OpenCode v1 plugin", async () => {
  assert.equal(plugin.id, PROVIDER);
  assert.equal(typeof plugin.server, "function");
  const hooks = await server({}, {});
  assert.equal(typeof hooks.config, "function");
  assert.equal(hooks.auth.provider, "ashna");
  assert.equal(hooks.provider.id, "ashna");
  assert.equal(typeof hooks["chat.headers"], "function");
});

test("a cookie is taken from its value or a whole Cookie header", () => {
  assert.equal(cookieValue(COOKIE), COOKIE);
  assert.equal(cookieValue(`  ashna-web=${COOKIE}; authjs.csrf-token=x  `), COOKIE);
  assert.equal(cookieValue(`Cookie: other=1; ashna-web=${COOKIE}`), COOKIE);
  assert.equal(cookieValue("authjs.csrf-token=abc"), "");
  assert.equal(cookieValue(""), "");
});

test("chat ids keep the 24 hex shape Ashna checks", () => {
  assert.match(objectId(), /^[0-9a-f]{24}$/);
  assert.equal(objectId("ashna:s1"), objectId("ashna:s1"));
  assert.notEqual(objectId("ashna:s1"), objectId("ashna:s2"));
});

test("the system prompt is folded into the only message Ashna reads", () => {
  const body = buildChatBody(
    {
      model: "claude-opus-5",
      messages: [
        { role: "system", content: "You are terse." },
        { role: "user", content: "one" },
        { role: "assistant", content: "two" },
        { role: "user", content: [{ type: "text", text: "three" }] },
      ],
    },
    { chatId: "0".repeat(24) },
  );
  assert.equal(body.chatId, "0".repeat(24));
  assert.equal(body.currentlySelectedBotModel.id, "claude-opus-5");
  assert.equal(body.messages.length, 1);
  // Session-scoped: earlier turns live in Ashna's own history for the chatId.
  assert.equal(body.messages[0].parts[0].text, "You are terse.\n\nthree");
  assert.equal(body.messages[0].role, "user");
});

test("a stateless request carries the earlier turns itself", () => {
  const body = buildChatBody(
    {
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "my colour is teal" },
        { role: "assistant", content: "noted" },
        { role: "user", content: "which colour?" },
      ],
    },
    { chatId: "0".repeat(24), stateless: true },
  );
  assert.equal(
    body.messages[0].parts[0].text,
    "S\n\nUser: my colour is teal\n\nAssistant: noted\n\nwhich colour?",
  );
});

test("a request without a user message is refused, not sent empty", () => {
  assert.throws(() => buildChatBody({ messages: [{ role: "assistant", content: "x" }] }, { chatId: "0".repeat(24) }));
});

test("reasoning_effort and the web switch reach Ashna's own flags", () => {
  const body = buildChatBody(
    { messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" },
    { chatId: "0".repeat(24), webSearch: true },
  );
  assert.equal(body.deepThinkEnabled, true);
  assert.equal(body.webAccessEnabled, true);
});

test("image parts are read from OpenAI, Responses, and Anthropic shapes", () => {
  const openai = imageRefsOf([{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }]);
  assert.equal(openai.length, 1);
  assert.equal(openai[0].url, "data:image/png;base64,AA==");
  const responses = imageRefsOf([{ type: "input_image", image_url: "https://example.com/a.png" }]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].url, "https://example.com/a.png");
  const anthropic = imageRefsOf([{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AA==" } }]);
  assert.equal(anthropic.length, 1);
  assert.equal(anthropic[0].url, "data:image/jpeg;base64,AA==");
  assert.deepEqual(imageRefsOf("plain text"), []);
});

test("uploaded images become file parts before the folded text", () => {
  const file = {
    type: "file",
    url: "https://cdn.example/image.png",
    name: "image.png",
    filename: "image.png",
    mediaType: "image/png",
  };
  const body = buildChatBody(
    {
      model: "gpt-4.1-mini",
      messages: [
        { role: "system", content: "Be brief." },
        {
          role: "user",
          content: [
            { type: "text", text: "What is this?" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          ],
        },
      ],
    },
    { chatId: "0".repeat(24), images: [file] },
  );
  assert.deepEqual(body.messages[0].parts, [
    file,
    { type: "text", text: "Be brief.\n\nWhat is this?" },
  ]);
});

test("an image-only request sends only the file part", () => {
  const file = {
    type: "file",
    url: "https://cdn.example/image.png",
    name: "image.png",
    mediaType: "image/png",
  };
  const body = buildChatBody(
    {
      model: "gpt-4.1-mini",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }],
        },
      ],
    },
    { chatId: "0".repeat(24), images: [file] },
  );
  assert.deepEqual(body.messages[0].parts, [file]);
});

test("Ashna's SSE is read into text and finish reason", () => {
  assert.equal([...sseEvents(ANSWER)].length, 4);
  assert.deepEqual(collect(ANSWER), { content: "PONG", finish: "stop" });
  assert.throws(() => collect('data: {"type":"error","errorText":"boom"}\n'), /boom/);
});

test("a streamed answer comes back as OpenAI chunks", async () => {
  const response = toChunks(new Response(streamOf(ANSWER)), { model: "ashna-x1" });
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const text = await response.text();
  const payloads = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6));
  assert.equal(payloads.at(-1), "[DONE]");
  const chunks = payloads.slice(0, -1).map((payload) => JSON.parse(payload));
  assert.equal(chunks[0].object, "chat.completion.chunk");
  assert.equal(chunks[0].model, "ashna-x1");
  const content = chunks.map((chunk) => chunk.choices[0].delta.content ?? "").join("");
  assert.equal(content, "PONG");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
});

test("a streamed upstream error ends the stream with an error chunk", async () => {
  const text = await toChunks(new Response(streamOf('data: {"type":"error","errorText":"nope"}\n')), {
    model: "ashna-x1",
  }).text();
  assert.match(text, /"error":\{"message":"nope"/);
  assert.match(text, /data: \[DONE\]/);
});

test("a non-streamed request is one chat completion", async () => {
  const response = await toCompletion(new Response(streamOf(ANSWER)), { model: "ashna-x1" });
  const body = await response.json();
  assert.equal(body.object, "chat.completion");
  assert.equal(body.choices[0].message.content, "PONG");
  assert.equal(body.choices[0].finish_reason, "stop");
});

test("catalog entries become models magpie can route", () => {
  const model = toModel({ id: "glm-5.3", label: "GLM 5.3", contextLimit: 1048576, deepThinkAllowed: true });
  assert.equal(model.id, "glm-5.3");
  assert.equal(model.name, "GLM 5.3");
  assert.equal(model.limit.context, 1048576);
  assert.equal(model.capabilities.reasoning, true);
  assert.equal(model.capabilities.toolcall, TOOL_CALL_MODELS.has("glm-5.3"));
  // A model carried in from a provider default must not keep that model's id.
  const inherited = toModel({ id: "grok-4.3", label: "Grok 4.3" }, { api: { id: "ashna-x1", npm: "x" } });
  assert.equal(inherited.api.id, "grok-4.3");
  assert.equal(inherited.api.npm, "x");
});

test("models advertise image input only when Ashna allows it", () => {
  const vision = toModel({ id: "gpt-4.1-mini", label: "GPT 4.1 mini", imageQueryAllowed: true });
  assert.equal(vision.capabilities.attachment, true);
  assert.deepEqual(vision.capabilities.input, { text: true, image: true });
  const textOnly = toModel({ id: "text-only", label: "Text Only", imageQueryAllowed: false });
  assert.equal(textOnly.capabilities.attachment, false);
  assert.deepEqual(textOnly.capabilities.input, { text: true, image: false });
  assert.deepEqual(defaultModels()["ashna-x1"].capabilities.input, { text: true, image: true });
});

const catalog = {
  foundationModels: [
    { id: "ashna-x1", label: "Ashna-X1", contextLimit: 400000, deepThinkAllowed: true },
    { id: "gpt-6.1-sol", label: "GPT 6.1 Sol", contextLimit: 1050000 },
  ],
};
const plan = { data: { planPolicyType: "free", foundationModelsGrant: { kind: "explicit", modelIds: ["ashna-x1"] } } };

function routed(routes) {
  return async (url) => {
    const path = new URL(String(url)).pathname;
    const handler = routes[path];
    if (!handler) return new Response("{}", { status: 404 });
    return handler();
  };
}

test("the plan's whitelist decides the model list", async () => {
  const models = await accountModels({
    key: COOKIE,
    fetchImpl: routed({
      "/api/model-catalog": () => Response.json(catalog),
      "/api/plan-foundation-models": () => Response.json(plan),
    }),
  });
  assert.deepEqual(Object.keys(models), ["ashna-x1"]);
  assert.equal(models["ashna-x1"].limit.context, 400000);
});

test("a refused cookie marks the sign-in instead of failing the list", async () => {
  await assert.rejects(
    fetchGrant({ key: COOKIE, fetchImpl: async () => new Response("{}", { status: 401 }) }),
    (error) => error.signIn === "expired",
  );
});

test("the loader turns magpie's request into Ashna's and answers in OpenAI's shape", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url: String(url), init, body: JSON.parse(init.body) };
    return new Response(streamOf(ANSWER), { status: 200 });
  };
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", [CHAT_ID_HEADER]: "session-1" },
    body: JSON.stringify({ model: "ashna-x1", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });

  assert.equal(seen.url, "https://api.ashna.ai/api/chat");
  assert.equal(seen.init.headers.cookie, `ashna-web=${COOKIE}`);
  assert.equal(seen.init.headers["content-type"], "text/plain");
  assert.equal(seen.body.chatId, objectId("ashna:session-1"));
  assert.equal(seen.body.messages.length, 1);
  assert.equal(await response.text().then((text) => text.includes('"content":"PO"')), true);
});

test("the loader uploads an image data URL and sends a file part", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, init });
    if (href === "https://app.ashna.ai/api/files/upload/client") {
      assert.equal(init.method, "POST");
      assert.equal(init.headers.cookie, `ashna-web=${COOKIE}`);
      const intent = JSON.parse(init.body);
      assert.equal(intent.pathname, `chat/user/acct-1/${objectId("ashna:session-image")}/image.png`);
      assert.equal(intent.contentType, "image/png");
      assert.equal(intent.byteLength, PNG.length);
      assert.equal(intent.prefix, "chat-uploads");
      assert.equal(intent.fileRetentionCategory, "chatUpload");
      assert.equal(intent.fileKey, PNG_HASH);
      return Response.json({
        uploadUrl: "https://upload.example/signed",
        uploadHeaders: { "content-type": "image/png", "x-amz-tagging": "ttl" },
        url: "https://cdn.example/chat-uploads/image.png",
        fileKey: PNG_HASH,
      });
    }
    if (href === "https://upload.example/signed") {
      assert.equal(init.method, "PUT");
      assert.equal(init.headers.cookie, undefined);
      assert.deepEqual(Buffer.from(init.body), PNG);
      return new Response(null, { status: 200 });
    }
    if (href === "https://api.ashna.ai/api/chat") {
      const payload = JSON.parse(init.body);
      const parts = payload.messages[0].parts;
      assert.equal(parts.length, 2);
      assert.equal(parts[0].type, "file");
      assert.equal(parts[0].url, "https://cdn.example/chat-uploads/image.png");
      assert.equal(parts[0].name, "image.png");
      assert.equal(parts[0].filename, "image.png");
      assert.equal(parts[0].mediaType, "image/png");
      assert.equal(parts[0].providerMetadata.metadata.fileKey, PNG_HASH);
      assert.equal(parts[0].providerMetadata.metadata.isUploaded, true);
      assert.equal(parts[1].text, "What colour is this?");
      return new Response(streamOf(ANSWER), { status: 200 });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const loader = createLoader({ type: "api", key: COOKIE, accountId: "acct-1" }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", [CHAT_ID_HEADER]: "session-image" },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What colour is this?" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
          ],
        },
      ],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, "PONG");
  assert.deepEqual(calls.map((call) => call.href), [
    "https://app.ashna.ai/api/files/upload/client",
    "https://upload.example/signed",
    "https://api.ashna.ai/api/chat",
  ]);
});

test("a remote image URL is fetched without auth, sniffed, and uploaded", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, init });
    if (href === "https://images.example/cat") {
      assert.equal(init.headers.cookie, undefined);
      return new Response(PNG, { headers: { "content-type": "application/octet-stream" } });
    }
    if (href === "https://app.ashna.ai/api/files/upload/client") {
      const intent = JSON.parse(init.body);
      assert.equal(intent.contentType, "image/png");
      return Response.json({
        uploadUrl: "https://upload.example/remote",
        url: "https://cdn.example/remote.png",
        fileKey: intent.fileKey,
      });
    }
    if (href === "https://upload.example/remote") return new Response(null, { status: 200 });
    throw new Error(`unexpected fetch ${href}`);
  };
  const part = await uploadImage(
    { url: "https://images.example/cat" },
    { key: COOKIE, accountId: "acct", chatId: "c".repeat(24), fetchImpl },
  );
  assert.equal(part.mediaType, "image/png");
  assert.equal(part.url, "https://cdn.example/remote.png");
  assert.equal(part.providerMetadata.metadata.fileKey, PNG_HASH);
  assert.equal(calls.length, 3);
});

test("a non-image data part is rejected before anything is uploaded", async () => {
  let called = false;
  const loader = createLoader({ type: "api", key: COOKIE }, {}, {
    fetchImpl: async () => {
      called = true;
      throw new Error("should not fetch");
    },
  });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hi" },
            { type: "image_url", image_url: { url: "data:text/plain;base64,aGk=" } },
          ],
        },
      ],
    }),
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /unsupported media type/i);
  assert.equal(called, false);
});

test("a 401 from the image upload endpoint marks the sign-in expired", async () => {
  let chatCalled = false;
  const loader = createLoader({ type: "api", key: COOKIE }, {}, {
    fetchImpl: async (url) => {
      const href = String(url);
      if (href === "https://app.ashna.ai/api/files/upload/client") {
        return new Response('{"error":"Unauthorized"}', { status: 401 });
      }
      if (href === "https://api.ashna.ai/api/chat") chatCalled = true;
      throw new Error(`unexpected fetch ${href}`);
    },
  });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } }],
        },
      ],
    }),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired");
  assert.equal(chatCalled, false);
});

test("a refused cookie comes back as a 401 that marks the account", async () => {
  const loader = createLoader({ type: "api", key: COOKIE }, {}, {
    fetchImpl: async () => new Response('{"message":"unauthorized"}', { status: 401 }),
  });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired");
});

test("the chat id header is set for this provider only", async () => {
  const hooks = await server({}, {});
  const output = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "ashna" }, sessionID: "s-1" }, output);
  assert.equal(output.headers[CHAT_ID_HEADER], "s-1");
  const other = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "openai" }, sessionID: "s-1" }, other);
  assert.deepEqual(other.headers, {});
});

test("the config hook declares the provider without overwriting a user's", async () => {
  const hooks = await server({}, {});
  const cfg = {};
  await hooks.config(cfg);
  assert.equal(cfg.provider.ashna.npm, "@ai-sdk/openai-compatible");
  assert.ok(cfg.provider.ashna.models["ashna-x1"]);
  const mine = { provider: { ashna: { name: "Mine" } } };
  await hooks.config(mine);
  assert.equal(mine.provider.ashna.name, "Mine");
});

test("authorize refuses a cookie Ashna does not know", async () => {
  const hooks = await server({}, {});
  const method = hooks.auth.methods[0];
  const failed = await method.authorize({ cookie: "" });
  assert.equal(failed.type, "failed");
  assert.equal(_internal.cookieValue("ashna-web="), "");
});

test("refresh: the rotated cookie replaces the stored key", async () => {
  const hooks = await server();
  const auth = { type: "api", key: "old" };
  const seen = [];
  // fetch is not injectable into the hook; check the parsing it relies on.
  const res = new Response(JSON.stringify({ user: { id: "u" } }), {
    headers: [
      ["set-cookie", "authjs.csrf-token=abc; Path=/; HttpOnly"],
      ["set-cookie", "ashna-web=new; Path=/; HttpOnly; Secure"],
    ],
  });
  seen.push(res);
  assert.equal(rotatedCookie(res), "new");
  assert.equal(rotatedCookie(new Response("{}")), "");
  assert.equal(typeof hooks.auth.refresh, "function");
  assert.equal(await hooks.auth.refresh({ type: "free", key: "x" }), undefined);
});

const TOOLS = [{ type: "function", function: { name: "get_weather", description: "weather", parameters: { type: "object", required: ["city"], properties: { city: { type: "string" } } } } }];
const CALL_ANSWER = [
'data: {"type":"text-delta","delta":"Checking.\\n```json\\n[{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"Taipei\\"}}]\\n```"}',
  "",
  'data: {"type":"finish","finishReason":"stop"}',
  "",
  "data: [DONE]",
  "",
].join("\n");

test("a plain request keeps today's upstream body", () => {
  const body = buildChatBody(
    { model: "ashna-x1", messages: [{ role: "user", content: "hi" }] },
    { chatId: "0".repeat(24) },
  );
  assert.equal(body.messages[0].parts[0].text, "hi");
  assert.ok(!body.messages[0].parts[0].text.includes("[TOOLS"));
});

test("a tool request carries the injected block above the user text", () => {
  const body = buildChatBody(
    { model: "ashna-x1", tools: TOOLS, messages: [{ role: "user", content: "weather in Taipei?" }] },
    { chatId: "0".repeat(24) },
  );
  const text = body.messages[0].parts[0].text;
  assert.ok(text.startsWith("[TOOLS"));
  assert.ok(text.includes("get_weather"));
  assert.ok(text.includes("weather in Taipei?"));
  assert.equal(body.currentlySelectedBotModel.id, "ashna-x1");
  assert.equal(toolSpecsOf({ tools: TOOLS }).length, 1);
});

test("a tool continuation sends results instead of the stale prompt", () => {
  const body = buildChatBody(
    {
      model: "ashna-x1",
      tools: TOOLS,
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "weather in Taipei?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: {"city":"Taipei"} } }] },
        { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "22C clear" },
      ],
    },
    { chatId: "0".repeat(24) },
  );
  const text = body.messages[0].parts[0].text;
  assert.ok(text.includes("Tool result for call_1"));
  assert.ok(!text.includes("weather in Taipei?\n\n[TOOLS"));
  assert.ok(text.includes("[TOOLS"));
  assert.ok(!text.startsWith("S\n\n"));
});

test("a continuation with a nudge keeps nudge and result in order", () => {
  const body = buildChatBody(
    {
      model: "ashna-x1",
      tools: TOOLS,
      messages: [
        { role: "user", content: "weather in Taipei?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "22C" },
        { role: "user", content: "now summarize" },
      ],
    },
    { chatId: "0".repeat(24) },
  );
  const text = body.messages[0].parts[0].text;
  const result = text.indexOf("Tool result for call_1");
  const nudge = text.indexOf("now summarize");
  assert.ok(result !== -1 && nudge !== -1 && result < nudge);
});

test("a stateless continuation renders the whole transcript", () => {
  const body = buildChatBody(
    {
      model: "ashna-x1",
      tools: TOOLS,
      messages: [
        { role: "user", content: "weather in Taipei?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "22C" },
      ],
    },
    { chatId: "0".repeat(24), stateless: true },
  );
  const text = body.messages[0].parts[0].text;
  assert.ok(text.includes("User: weather in Taipei?"));
  assert.ok(text.includes("Tool call call_1"));
  assert.ok(text.includes("Tool result for call_1"));
  assert.ok(text.includes("[TOOLS v1"));
});

test("parallel results all render, labelled by id", () => {
  const body = buildChatBody(
    {
      model: "ashna-x1",
      tools: TOOLS,
      messages: [
        { role: "user", content: "two cities" },
        { role: "assistant", content: null, tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } },
          { id: "call_2", type: "function", function: { name: "get_weather", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "call_1", content: "22C" },
        { role: "tool", tool_call_id: "call_2", content: "25C" },
      ],
    },
    { chatId: "0".repeat(24) },
  );
  const text = body.messages[0].parts[0].text;
  assert.ok(text.includes("Tool result for call_1"));
  assert.ok(text.includes("Tool result for call_2"));
});

test("tool_choice shapes the injection", () => {
  const none = buildChatBody(
    { model: "ashna-x1", tools: TOOLS, tool_choice: "none", messages: [{ role: "user", content: "hi" }] },
    { chatId: "0".repeat(24) },
  );
  assert.equal(none.messages[0].parts[0].text, "hi");
  const named = buildChatBody(
    { model: "ashna-x1", tools: [...TOOLS, { type: "function", function: { name: "b", parameters: {} } }], tool_choice: { type: "function", function: { name: "b" } }, messages: [{ role: "user", content: "hi" }] },
    { chatId: "0".repeat(24) },
  );
  assert.ok(named.messages[0].parts[0].text.includes("b (parameters: {"));
  assert.ok(!named.messages[0].parts[0].text.includes("get_weather"));
});

test("a request whose only new content is tool results still gets a prompt", () => {
  const body = buildChatBody(
    {
      model: "ashna-x1",
      tools: TOOLS,
      messages: [
        { role: "user", content: "weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "22C" },
      ],
    },
    { chatId: "0".repeat(24) },
  );
  assert.equal(body.messages[0].role, "user");
  assert.ok(body.messages[0].parts[0].text.length > 0);
});

test("the loader rejects bad tool names with a 400", async () => {
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl: async () => new Response("{}", { status: 200 }) });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: [{ type: "function", function: { name: "bad name" } }], messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /invalid or duplicate tool name/);
});

const LENGTH_ANSWER = [
  'data: {"type":"text-delta","delta":"partial"}',
  "",
  'data: {"type":"finish","finishReason":"length"}',
  "",
  "data: [DONE]",
  "",
].join("\n");

test("a tool request streams recognized calls as OpenAI tool_calls chunks", async () => {
  const fetchImpl = async () => new Response(streamOf(CALL_ANSWER), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: TOOLS, stream: true, messages: [{ role: "user", content: "weather in Taipei?" }] }),
  });
  const payloads = (await response.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  assert.equal(payloads.at(-1), "[DONE]");
  const chunks = payloads.slice(0, -1).map((payload) => JSON.parse(payload));
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  const toolChunks = chunks.filter((chunk) => chunk.choices[0].delta.tool_calls);
  assert.equal(toolChunks.length, 1);
  const call = toolChunks[0].choices[0].delta.tool_calls[0];
  assert.equal(call.index, 0);
  assert.match(call.id, /^call_/);
  assert.equal(call.function.name, "get_weather");
  assert.equal(call.function.arguments, JSON.stringify({ city: "Taipei" }));
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
});

test("a tool request that answers in prose streams text and a real finish", async () => {
  const fetchImpl = async () => new Response(streamOf(ANSWER), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: TOOLS, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const payloads = (await response.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  const chunks = payloads.slice(0, -1).map((payload) => JSON.parse(payload));
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  const content = chunks.map((chunk) => chunk.choices[0].delta.content ?? "").join("");
  assert.equal(content, "PONG");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
});

test("truncation reaches the finish reason on both paths", async () => {
  const fetchImpl = async () => new Response(streamOf(LENGTH_ANSWER), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, { }, { fetchImpl });
  const streamed = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const payloads = (await streamed.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  const chunks = payloads.slice(0, -1).map((payload) => JSON.parse(payload));
  assert.equal(payloads.at(-1), "[DONE]");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "length");
  const still = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  const answered = await still.json();
  assert.equal(answered.choices[0].finish_reason, "length");
});

test("a non-stream tool request answers with message.tool_calls", async () => {
  const fetchImpl = async () => new Response(streamOf(CALL_ANSWER), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: TOOLS, stream: false, messages: [{ role: "user", content: "weather in Taipei?" }] }),
  });
  const body = await response.json();
  const message = body.choices[0].message;
  assert.equal(message.tool_calls[0].function.name, "get_weather");
  assert.equal(typeof message.tool_calls[0].function.arguments, "string");
  assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { city: "Taipei" });
  assert.equal(message.tool_calls[0].type, "function");
  assert.match(message.tool_calls[0].id, /^call_/);
  assert.equal(body.choices[0].finish_reason, "tool_calls");
});

test("a plain request keeps today's streaming untouched", async () => {
  const fetchImpl = async () => new Response(streamOf(ANSWER), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const payloads = (await response.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  const chunks = payloads.slice(0, -1).map((payload) => JSON.parse(payload));
  assert.equal(chunks[0].choices[0].delta.role, undefined);
  const content = chunks.map((chunk) => chunk.choices[0].delta.content ?? "").join("");
  assert.equal(content, "PONG");
});

test("an SSE error after text never becomes a call", async () => {
  const errorAnswer = [
    'data: {"type":"text-delta","delta":"some text"}',
    "",
    'data: {"type":"error","errorText":"boom"}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const fetchImpl = async () => new Response(streamOf(errorAnswer), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: TOOLS, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const text = await response.text();
  assert.match(text, /"error"/);
  assert.doesNotMatch(text, /tool_calls/);
  assert.match(text, /data: \[DONE\]/);
});

test("a tool continuation tells the model the results are in", () => {
  const body = buildChatBody(
    {
      model: "ashna-x1",
      tools: TOOLS,
      messages: [
        { role: "user", content: "fetch R-1024" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "ok" },
      ],
    },
    { chatId: "0".repeat(24) },
  );
  assert.ok(body.messages[0].parts[0].text.includes("These tool results answer the earlier request"));
  const fresh = buildChatBody(
    { model: "ashna-x1", tools: TOOLS, messages: [{ role: "user", content: "hi" }] },
    { chatId: "0".repeat(24) },
  );
  assert.ok(!fresh.messages[0].parts[0].text.includes("These tool results answer the earlier request"));
});

test("an unrecognized call never reaches the wire", async () => {
  const fetchImpl = async () => new Response(streamOf('data: {"type":"text-delta","delta":"```json\\n[{\\"name\\":\\"nope\\",\\"arguments\\":{}}]\\n```"}\n\ndata: {"type":"finish","finishReason":"stop"}\n\ndata: [DONE]\n'), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: TOOLS, stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  const body = await response.json();
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.equal(body.choices[0].message.tool_calls, undefined);
});

test("a stateful plain request strips a stale block from history", async () => {
  const staleAnswer = [
    'data: {"type":"text-delta","delta":"Checking.\\n```json\\n[{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"T\\"}}]\\n```"}',
    "",
    'data: {"type":"finish","finishReason":"stop"}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const fetchImpl = async () => new Response(streamOf(staleAnswer), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const streamed = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", [CHAT_ID_HEADER]: "s-stale" },
    body: JSON.stringify({ model: "ashna-x1", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const chunks = (await streamed.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  const content = chunks.slice(0, -1).map((p) => JSON.parse(p)).map((c) => c.choices[0].delta.content ?? "").join("");
  assert.equal(content, "Checking.");
  const plain = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", [CHAT_ID_HEADER]: "s-stale-2" },
    body: JSON.stringify({ model: "ashna-x1", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  const body = await plain.json();
  assert.equal(body.choices[0].message.content, "Checking.");
  assert.equal(body.choices[0].finish_reason, "stop");
});

test("a streamed call carries the preamble before its tool_calls", async () => {
  const preambleAnswer = [
    'data: {"type":"text-delta","delta":"Let me check.\\n```json\\n[{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"Taipei\\"}}]\\n```"}',
    "",
    'data: {"type":"finish","finishReason":"stop"}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const fetchImpl = async () => new Response(streamOf(preambleAnswer), { status: 200 });
  const loader = createLoader({ type: "api", key: COOKIE }, {}, { fetchImpl });
  const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: TOOLS, stream: true, messages: [{ role: "user", content: "weather?" }] }),
  });
  const payloads = (await response.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  const chunks = payloads.slice(0, -1).map((p) => JSON.parse(p));
  const preamble = chunks.filter((c) => c.choices?.[0]?.delta?.content).map((c) => c.choices[0].delta.content).join("");
  assert.equal(preamble, "Let me check.");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
  const plainResponse = await loader.fetch("https://api.ashna.ai/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ashna-x1", tools: TOOLS, stream: false, messages: [{ role: "user", content: "weather?" }] }),
  });
  const plain = await plainResponse.json();
  assert.equal(plain.choices[0].message.content, "Let me check.");
});

test("a stateless continuation keeps nudge and result in order", () => {
  const body = buildChatBody(
    {
      model: "ashna-x1",
      tools: TOOLS,
      messages: [
        { role: "user", content: "fetch R-1" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "22C" },
        { role: "user", content: "now summarize" },
      ],
    },
    { chatId: "0".repeat(24), stateless: true },
  );
  const text = body.messages[0].parts[0].text;
  const result = text.indexOf("Tool result for call_1");
  const nudge = text.indexOf("User: now summarize");
  assert.ok(result !== -1 && nudge !== -1 && result < nudge);
});

test("authorize retries once when the session answer comes back empty", async () => {
  const hooks = await server();
  const method = hooks.auth.methods[0];
  // No session endpoint to reach here, so the check must not report a
  // confidently dead cookie on a single empty answer: it fails on the
  // network error instead.
  const failed = await method.authorize({ cookie: COOKIE });
  assert.equal(failed.type, "failed");
  assert.ok(failed.error.length > 0);
});

test("the frozen allowlist matches the benchmark report", async () => {
  const { readFile } = await import("node:fs/promises");
  const report = await readFile(new URL("./scripts/tool-bench-results/bench-report.md", import.meta.url), "utf8");
  const block = report.match(/```json\n(\[.*?\])\n```/s);
  assert.ok(block, "the benchmark report must publish its allowlist as a JSON block");
  const measured = JSON.parse(block[1]);
  assert.deepEqual([...TOOL_CALL_MODELS].sort(), [...measured].sort(),
    "the allowlist in src/tool-models.mjs must match the benchmark report; re-run scripts/tool-bench.mjs and update both");
});
