import { textOf } from "./util.mjs";

// Tools the caller offered, in the shape the parser and the benchmark can both read.
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const RESULT_BUDGET = 8192;
const TURN_BUDGET = 32768;

export const FORMAT_TAG = "tool_calls";
export const FORMAT_VERSION = "ashna-tools/1";

/**
 * The `tools` of an OpenAI chat request, checked and cut down by
 * `tool_choice`. Throws on a name Ashna could never echo back cleanly.
 */
export function toolSpecsOf(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  if (!tools.length) return [];
  const specs = [];
  const names = new Set();
  for (const tool of tools) {
    const fn = tool?.type === "function" ? tool.function : tool;
    const name = String(fn?.name ?? "");
    const description = String(fn?.description ?? "");
    const parameters = fn?.parameters ?? {};
    if (!NAME.test(name) || names.has(name)) throw new Error(`invalid or duplicate tool name: ${name || "(none)"}`);
    names.add(name);
    specs.push({ name, description, parameters });
  }
  const single = body?.parallel_tool_calls === false;
  const choice = body?.tool_choice;
  if (choice === "none") return [];
  if (choice === "required") return specs.map((spec) => ({ ...spec, required: true, single }));
  if (choice?.type === "function" && choice?.function?.name) {
    const named = specs.find((spec) => spec.name === choice.function.name);
    if (!named) throw new Error(`tool_choice names an unknown tool: ${choice.function.name}`);
    return [{ ...named, required: true, single }];
  }
  return specs.map((spec) => ({ ...spec, single }));
}

function schemaLines(spec) {
  const described = spec.description ? `${spec.name} — ${spec.description}` : spec.name;
  return [`${described} (parameters: ${JSON.stringify(spec.parameters)})`];
}

/**
 * The instruction block injected above the user's text. One block per turn:
 * the server stores it in the chat's history, so every turn restates the
 * contract and says it supersedes any earlier one. A continuation turn adds
 * the hand-off clause: the results are in, answer from them.
 */
export function toolInstructions(specs, { results = false } = {}) {
  if (!specs.length) return "";
  const forced = specs.every((spec) => spec.required) ? "You must call a tool." : "";
  const single = specs.some((spec) => spec.single)
    ? "Call at most one tool."
    : "You may call several tools in one answer.";
  return [
    "[TOOLS v1 — this list replaces any earlier tool list in this conversation]",
    ...specs.flatMap((spec) => schemaLines(spec)),
    `To call tools, end your answer with a fenced block tagged ${FORMAT_TAG} holding a JSON array like [{"name": "...", "arguments": {...}}].`,
    `Otherwise answer normally. Do not call a tool unless it helps, and skip the block entirely when you answer normally.`,
    forced,
    single,
    ...(results ? ["These tool results answer the earlier request: write the final reply from them, and do not call a tool again unless the user asks for something new."] : []),
    "The block must be the last thing in your answer.",
  ]
    .filter(Boolean)
    .join("\n");
}

function clip(text, budget) {
  const value = String(text ?? "");
  return value.length <= budget ? value : `${value.slice(0, budget)}\n[truncated after ${budget} characters]`;
}

/** The assistant's own calls, as text the model can read back. */
export function renderCalls(toolCalls) {
  return (Array.isArray(toolCalls) ? toolCalls : [])
    .map((call, index) => {
      const name = call?.function?.name ?? `(call ${index + 1})`;
      let args = call?.function?.arguments ?? "{}";
      try {
        args = JSON.stringify(JSON.parse(args));
      } catch {
        /* already text */
      }
      return `Tool call ${call?.id ?? index + 1} (${name}): ${args}`;
    })
    .join("\n");
}

/** One `role:"tool"` result, labeled by the call it answers. */
export function renderToolResult(message, index) {
  if (typeof message?.tool_call_id === "string" && message.tool_call_id) {
    return `Tool result for ${message.tool_call_id}${message?.name ? ` (${message.name})` : ""}:\n${clip(textOf(message.content), RESULT_BUDGET)}`;
  }
  return `Tool result ${index + 1}:\n${clip(textOf(message.content), RESULT_BUDGET)}`;
}

/** The whole request-tail of calls and results, within the per-turn budget. */
export function renderTail(messages) {
  let spent = 0;
  const lines = [];
  const kept = [];
  let toolIndex = 0;
  for (const message of messages) {
    let line = "";
    if (message?.role === "tool") line = renderToolResult(message, toolIndex++);
    else if (Array.isArray(message?.tool_calls) && message.tool_calls.length) line = renderCalls(message.tool_calls);
    else if (message?.role === "user") line = textOf(message?.content).trim();
    if (!line) continue;
    kept.push(line);
    const room = TURN_BUDGET - spent;
    if (room <= 0) continue;
    lines.push(clip(line, room));
    spent += Math.min(line.length, room) + 2;
  }
  const omitted = kept.length - lines.length;
  if (omitted > 0) lines.push(`[${omitted} later tool message${omitted === 1 ? "" : "s"} omitted: per-request size budget]`);
  return lines.join("\n\n");
}
