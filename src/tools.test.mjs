import assert from "node:assert/strict";
import test from "node:test";

import {
  FORMAT_TAG,
  FORMAT_VERSION,
  renderCalls,
  renderTail,
  renderToolResult,
  toolInstructions,
  toolSpecsOf,
} from "./tools.mjs";
import { extractBlock, parseToolCalls, validateArgs } from "./tools-parse.mjs";

const WEATHER = {
  name: "get_weather",
  description: "current weather for a city",
  parameters: { type: "object", required: ["city"], properties: { city: { type: "string" }, unit: { type: "string", enum: ["C", "F"] } } },
};

const SPECS = () => [{ name: WEATHER.name, description: WEATHER.description, parameters: WEATHER.parameters }];

test("tools are checked, cut down by tool_choice, and idle without a list", () => {
  assert.deepEqual(toolSpecsOf({}), []);
  const specs = toolSpecsOf({ tools: [{ type: "function", function: WEATHER }] });
  assert.equal(specs[0].name, "get_weather");
  assert.equal(toolSpecsOf({ tools: [{ type: "function", function: WEATHER }], tool_choice: "none" }).length, 0);
  assert.equal(toolSpecsOf({ tools: [{ type: "function", function: WEATHER }], tool_choice: "required" })[0].required, true);
  const parallel = toolSpecsOf({
    tools: [{ type: "function", function: WEATHER }, { type: "function", function: { name: "b", parameters: {} } }],
    parallel_tool_calls: false,
  });
  assert.equal(parallel.length, 2);
  assert.ok(parallel.every((spec) => spec.single));
  assert.ok(toolInstructions(parallel).includes("Call at most one tool."));
  assert.ok(toolInstructions(toolSpecsOf({ tools: [{ type: "function", function: WEATHER }], tool_choice: "required" })).includes("You must call a tool."));
  const combo = toolSpecsOf({ tools: [{ type: "function", function: WEATHER }], tool_choice: "required", parallel_tool_calls: false });
  assert.ok(combo[0].required && combo[0].single);
  assert.throws(() => toolSpecsOf({ tools: [{ type: "function", function: { name: "bad name" } }] }));
  assert.throws(() => toolSpecsOf({ tools: [{ type: "function", function: { name: "x" } }, { type: "function", function: { name: "x" } }] }));
  assert.throws(() => toolSpecsOf({ tools: [{ type: "function", function: { name: "a" } }], tool_choice: { type: "function", function: { name: "nope" } } }));
});

test("the instruction block restates the contract every turn", () => {
  const block = toolInstructions(SPECS());
  assert.ok(block.includes("[TOOLS v1"));
  assert.ok(block.includes("get_weather"));
  assert.ok(block.includes("current weather for a city"));
  assert.ok(block.match(/get_weather — current weather for a city/));
  assert.equal(toolInstructions([]), "");
});

test("calls and results render with id labels and budgets", () => {
  const calls = renderCalls([{ id: "call_1", function: { name: "get_weather", arguments: '{"city":"Taipei"}' } }]);
  assert.match(calls, /Tool call call_1 \(get_weather\): \{"city":"Taipei"\}/);
  const result = renderToolResult({ tool_call_id: "call_1", name: "get_weather", content: "31C clear" }, 0);
  assert.match(result, /Tool result for call_1 \(get_weather\):\n31C clear/);
  const long = renderToolResult({ tool_call_id: "c", content: "x".repeat(9000) }, 0);
  assert.match(long, /truncated after 8192 characters/);
  const tail = renderTail([
    { role: "assistant", tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "22C" },
    { role: "user", content: "summarize" },
  ]);
  assert.match(tail, /Tool call call_1/);
  assert.match(tail, /Tool result for call_1/);
  assert.match(tail, /summarize/);
});

test("the argument schema passes, fails, and declares itself unsupported", () => {
  assert.equal(validateArgs({ city: "T" }, WEATHER.parameters), "ok");
  assert.equal(validateArgs({}, WEATHER.parameters), "bad");
  assert.equal(validateArgs({ city: "T", unit: "K" }, WEATHER.parameters), "bad");
  assert.equal(validateArgs({ city: "T" }, { $ref: "#/x" }), "unsupported");
  assert.equal(validateArgs({ city: { deep: { deeper: 1 } } }, { type: "object", properties: { city: { type: "object" } } }), "unsupported");
  assert.equal(validateArgs(1, { type: "integer" }), "ok");
  assert.equal(validateArgs(1.5, { type: "integer" }), "bad");
});

test("a clean fenced block becomes calls", () => {
  const answer = `Let me check.\n\`\`\`${FORMAT_TAG}\n[{"name":"get_weather","arguments":{"city":"Taipei"}}]\n\`\`\``;
  const out = parseToolCalls(answer, { allowed: SPECS() });
  assert.equal(out.verdict, "calls");
  assert.equal(out.content, "Let me check.");
  assert.equal(out.calls[0].name, "get_weather");
  assert.deepEqual(out.calls[0].arguments, { city: "Taipei" });
  assert.equal(out.calls[0].schema, "ok");
});

test("format drift: json fence, bare object, string arguments, last block", () => {
  const jsonFence = "```json\n[{\"name\":\"get_weather\",\"arguments\":{\"city\":\"T\"}}]\n```";
  assert.equal(parseToolCalls(jsonFence, { allowed: SPECS() }).verdict, "calls");
  const bare = 'Answer: [{"name":"get_weather","arguments":{"city":"T"}}]';
  assert.equal(parseToolCalls(bare, { allowed: SPECS() }).verdict, "calls");
  const strArgs = "```json\n[{\"name\":\"get_weather\",\"arguments\":\"{\\\"city\\\":\\\"T\\\"}\"}]\n```";
  assert.deepEqual(parseToolCalls(strArgs, { allowed: SPECS() }).calls[0].arguments, { city: "T" });
  const single = "```json\n{\"name\":\"get_weather\",\"arguments\":{\"city\":\"T\"}}\n```";
  assert.equal(parseToolCalls(single, { allowed: SPECS() }).calls.length, 1);
  const two = "```json\n[{\"name\":\"bad\",\"arguments\":{}}]\n```\ntext\n```json\n[{\"name\":\"get_weather\",\"arguments\":{\"city\":\"T\"}}]\n```";
  assert.equal(parseToolCalls(two, { allowed: SPECS() }).calls[0].name, "get_weather");
});

test("failures keep the model's words untouched", () => {
  const wrongName = "```json\n[{\"name\":\"nope\",\"arguments\":{}}]\n```";
  const out = parseToolCalls(wrongName, { allowed: SPECS() });
  assert.equal(out.verdict, "pass_through");
  assert.equal(out.content, wrongName);
  const truncated = parseToolCalls("```json\n[{\"name\":\"get_weather\",\"arg", { allowed: SPECS(), truncated: true });
  assert.equal(truncated.verdict, "pass_through");
  assert.equal(truncated.calls.length, 0);
  const trailingProse = "```json\n[{\"name\":\"get_weather\",\"arguments\":{\"city\":\"T\"}}]\n```\nand more to say";
  assert.equal(parseToolCalls(trailingProse, { allowed: SPECS() }).verdict, "pass_through");
  const plain = parseToolCalls("No tools needed here.", { allowed: SPECS() });
  assert.equal(plain.verdict, "text");
  assert.equal(plain.content, "No tools needed here.");
});

test("a stale block in a plain request is stripped", () => {
  const answer = `Checking.\n\`\`\`json\n[{\"name\":\"get_weather\",\"arguments\":{\"city\":\"T\"}}]\n\`\`\``;
  const out = parseToolCalls(answer, { allowed: [] });
  assert.equal(out.verdict, "stale_stripped");
  assert.equal(out.content, "Checking.");
  assert.equal(out.calls.length, 0);
});

test("empty arguments normalize and unknown names pass through", () => {
  const empty = "```json\n[{\"name\":\"get_weather\",\"arguments\":{}}]\n```";
  const out = parseToolCalls(empty, { allowed: SPECS() });
  assert.equal(out.verdict, "pass_through");
  assert.deepEqual(out.calls[0].arguments, {});
});

test("extractBlock finds the last candidate", () => {
  assert.equal(extractBlock("```json\n[1]\n```").body, "[1]\n");
  assert.equal(extractBlock('prose {"a":1}').body, '{"a":1}');
  assert.equal(extractBlock("fluent prose only"), null);
});

test("the format version travels with the block", () => {
  assert.ok(FORMAT_VERSION.startsWith("ashna-tools/"));
});

test("a bare trailing array is terminal even without a fence", () => {
  assert.equal(extractBlock("fluent prose only"), null);
  const block = extractBlock('Answer: [{"name":"get_weather","arguments":{"city":"T"}}]');
  assert.equal(block.terminal, true);
});

test("array-typed arguments validate as arrays", () => {
  assert.equal(validateArgs([1, 2], { type: "array", items: { type: "integer" } }), "ok");
  assert.equal(validateArgs([], { type: "array" }), "ok");
  assert.equal(validateArgs("x", { type: "array" }), "bad");
  assert.equal(validateArgs([1, "x"], { type: "array", items: { type: "integer" } }), "bad");
});

test("the tail budget names what it omits", () => {
  const big = { role: "tool", tool_call_id: "c", content: "x".repeat(9000) };
  const tail = renderTail([big, big, big, big, big]);
  assert.match(tail, /\[1 later tool message omitted: per-request size budget\]/);
});
