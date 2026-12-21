// Live smoke test against the real Ashna API, the way magpie drives a plugin:
// authorize -> loader -> one streamed chat completion.
//
//   ASHNA_COOKIE="ashna-web value or whole Cookie header" node scripts/probe.mjs [model]
import { server } from "../index.mjs";

const cookie = process.env.ASHNA_COOKIE ?? "";
if (!cookie) {
  console.error("Set ASHNA_COOKIE to an ashna-web cookie value");
  process.exit(2);
}
const model = process.argv[2] ?? "ashna-x1";

const hooks = await server({}, {});
const method = hooks.auth.methods[0];
const signed = await method.authorize({ cookie });
if (signed.type !== "success") {
  console.error("authorize:", signed.error);
  process.exit(1);
}
console.log("authorize: ok", signed.metadata?.email, signed.accountId);

const auth = { type: "api", key: signed.key };
const models = await hooks.provider.models({ models: (await hooks.config({ provider: {} }), {}) || {} }, { auth });
console.log("models:", Object.keys(models).length, Object.keys(models).slice(0, 8).join(", "));

const loader = await hooks.auth.loader(async () => auth);
const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", "x-ashna-chat-id": "probe-session" },
  body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "Reply with the single word PONG" }] }),
});
console.log("status:", response.status);
const text = await response.text();
const content = text
  .split("\n")
  .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
  .map((line) => JSON.parse(line.slice(6)))
  .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
  .join("");
console.log("answer:", JSON.stringify(content.slice(0, 200)));
if (!content.trim()) process.exit(1);
