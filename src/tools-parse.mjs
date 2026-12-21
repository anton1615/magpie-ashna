import { FORMAT_TAG } from "./tools.mjs";

// Parsing the model's answer back into OpenAI tool calls.

const TYPE = { string: "string", number: "number", integer: "integer", boolean: "boolean", object: "object", array: "array" };

/**
 * The answer's call candidate and whether it closes the answer. The candidate
 * is the last fenced `json`/`tool_calls` block, or failing that a bare JSON
 * object/array that ends the answer. A block with prose after it is found but
 * not terminal — the model is showing JSON, not asking for a call.
 */
export function extractBlock(text) {
  const trimmed = String(text).trimEnd();
  const fenced = [...trimmed.matchAll(/```(?:json|tool_calls)[ \t]*\n([\s\S]*?)```/g)];
  if (fenced.length) {
    const last = fenced.at(-1);
    return { body: last[1], terminal: last.index + last[0].length === trimmed.length, start: last.index };
  }
  const starts = [trimmed.lastIndexOf("["),
    trimmed.lastIndexOf("{"),
  ].filter((index) => index !== -1).sort((a, b) => b - a);
  for (const start of starts) {
    try {
      JSON.parse(trimmed.slice(start));
    } catch {
      continue;
    }
    return { body: trimmed.slice(start), terminal: true, start };
  }
  return null;
}

/** Validate `value` against the schema subset; anything beyond it is `unsupported`, never `ok`. */
export function validateArgs(value, schema, depth = 0) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return "unsupported";
  if (Object.keys(schema).length === 0) return "ok";
  if (schema.$ref || schema.allOf || schema.anyOf || schema.oneOf || schema.not) return "unsupported";
  const type = TYPE[schema.type];
  if (!type) return "unsupported";
  // The subset bounds one level of nesting; a container schema deeper than
  // that cannot be judged, so it is never counted as valid.
  if (depth >= 1 && (type === "object" || type === "array")) return "unsupported";
  if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return "bad";
  } else if (type === "array" ? !Array.isArray(value) : typeof value !== schema.type) return "bad";
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return "bad";
  if (type === "object") {
    for (const key of schema.required ?? []) if (!(key in value)) return "bad";
    for (const [key, part] of Object.entries(schema.properties ?? {})) {
      if (!(key in value)) continue;
      const nested = validateArgs(value[key], part, depth + 1);
      if (nested !== "ok") return nested;
    }
  }
  if (type === "array") {
    if (schema.items) {
      for (const item of value) {
        const nested = validateArgs(item, schema.items, depth + 1);
        if (nested !== "ok") return nested;
      }
    }
  }
  return "ok";
}

function normalizeArguments(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") return JSON.parse(raw);
  if (typeof raw === "object") return raw;
  throw new Error("arguments is neither object nor JSON string");
}

function preamble(text, block) {
  return String(text).slice(0, block.start).replace(/[ \t]*```(json|tool_calls)?[ \t]*\n?$/, "").trimEnd();
}

/**
 * The model's answer, classified. `content` is what the caller should see on
 * the wire — the preamble when the block is used or stripped, the model's
 * words untouched when it is not. `calls` is non-empty only when a terminal
 * block parsed, every name was offered in this request, and no schema failed.
 * `verdict` says which happened: `calls`, `text`, `stale_stripped`, or
 * `pass_through`.
 */
export function parseToolCalls(text, { allowed = [], truncated = false } = {}) {
  const allowedNames = new Set(allowed.map((spec) => spec.name));
  const block = extractBlock(text);
  if (!block) return { content: String(text), calls: [], verdict: truncated ? "pass_through" : "text" };

  let calls = [];
  try {
    const parsed = JSON.parse(block.body);
    calls = (Array.isArray(parsed) ? parsed : [parsed]).map((entry, index) => {
      const name = String(entry?.name ?? "");
      const argumentsValue = normalizeArguments(entry?.arguments);
      const spec = allowed.find((spec) => spec.name === name);
      return { index, name, arguments: argumentsValue, schema: spec ? validateArgs(argumentsValue, spec.parameters) : null };
    });
  } catch {
    calls = [];
  }

  const usable =
    !truncated &&
    block.terminal &&
    calls.length > 0 &&
    calls.every((call) => allowedNames.has(call.name) && call.schema !== "bad" && call.schema !== null);
  if (usable) return { content: preamble(text, block), calls, verdict: "calls" };

  if (allowed.length === 0 && block.terminal && calls.length > 0 && !truncated) {
    // A plain request that inherited an old tool list from Ashna's stored
    // history: strip the scaffolding, keep what the model said around it.
    return { content: preamble(text, block), calls: [], verdict: "stale_stripped" };
  }
  return { content: String(text), calls, verdict: "pass_through" };
}

export { FORMAT_TAG };
