// OpenAI chat completions <-> Ashna's chat API.
//
// Ashna's endpoint takes Vercel AI SDK v5 UI messages, not OpenAI ones, and
// answers with a UI-message SSE stream. Two things about it decide the
// translation below, both measured against the live API on 2026-11-10:
//
//   * only the last user message is read. System/developer messages and
//     earlier turns are ignored, so the system prompt is folded into that
//     message and earlier turns are sent as a transcript when the request
//     has no conversation id of its own.
//   * the server keeps its own history per chatId. Reusing one chatId for a
//     conversation is what makes a follow-up know what was said before.
import { API_ORIGIN, CHAT_PATH, DEFAULT_MODEL, SSE_PREFIX } from "./constants.mjs";
import { objectId, textOf } from "./util.mjs";
import { parseToolCalls } from "./tools-parse.mjs";
import { renderCalls, renderTail, renderToolResult, toolInstructions, toolSpecsOf } from "./tools.mjs";

const SYSTEM_ROLES = new Set(["system", "developer"]);

function transcript(messages) {
  const lines = [];
  let toolIndex = 0;
  for (const message of messages) {
    if (SYSTEM_ROLES.has(message?.role)) continue;
    if (Array.isArray(message?.tool_calls) && message.tool_calls.length) {
      lines.push(`Assistant: ${renderCalls(message.tool_calls)}`);
      continue;
    }
    if (message?.role === "tool") {
      lines.push(renderToolResult(message, toolIndex++));
      continue;
    }
    const text = textOf(message?.content).trim();
    if (!text) continue;
    const who = message.role === "assistant" ? "Assistant" : "User";
    lines.push(`${who}: ${text}`);
  }
  return lines.join("\n\n");
}

function continuation(messages) {
  const lastAssistant = messages.findLastIndex((message) => message?.role === "assistant");
  if (lastAssistant === -1) return null;
  const tail = messages.slice(lastAssistant);
  const isToolTraffic = tail.some(
    (message) => message?.role === "tool" || (message?.role === "assistant" && message.tool_calls?.length > 0),
  );
  return isToolTraffic ? tail : null;
}

/**
 * The Ashna chat request for one OpenAI chat completion request.
 *
 * @param {object} body     the chat completions body magpie's gateway built
 * @param {object} options  { chatId, stateless, webSearch, images }
 */
export function buildChatBody(body, { chatId, stateless = false, webSearch = false, images = [] } = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const specs = toolSpecsOf(body);
  const tail = continuation(messages);
  const imageParts = Array.isArray(images) ? images.filter(Boolean) : [];

  const system = messages
    .filter((message) => SYSTEM_ROLES.has(message?.role))
    .map((message) => textOf(message.content).trim())
    .filter(Boolean)
    .join("\n\n");

  let text;
  if (tail && !stateless) {
    // The caller just ran a tool; Ashna never replays what it cannot see, so
    // the new question is the results plus anything the user added after
    // them. The old prompt lives in the server's own chatId history.
    text = [toolInstructions(specs, { results: true }), renderTail(tail)].filter(Boolean).join("\n\n");
  } else if (tail && stateless) {
    // A one-shot continuation has no server history to lean on: the whole
    // conversation, calls and results included, rides in the one message.
    text = [system, toolInstructions(specs, { results: true }), transcript(messages)].filter(Boolean).join("\n\n");
  } else {
    const lastUser = [...messages].reverse().find((message) => message?.role === "user");
    const prompt = textOf(lastUser?.content).trim();
    if (!prompt && !imageParts.length) throw new Error("The request has no user message with text");
    // Turns before the last user message: the server already holds them for a
    // conversation chatId, and a one-shot request (no conversation id) has
    // nowhere else to put them.
    const earlier = messages.slice(0, messages.indexOf(lastUser));
    const history = stateless ? transcript(earlier) : "";
    text = [system, history, toolInstructions(specs), prompt].filter(Boolean).join("\n\n");
  }

  const parts = [...imageParts, ...(text ? [{ type: "text", text }] : [])];
  if (!parts.length) throw new Error("The request has no user message with text");

  return {
    chatId: chatId ?? objectId(),
    id: `req-${objectId().slice(0, 8)}`,
    webAccessEnabled: Boolean(webSearch),
    advanceModelEnabled: false,
    temporaryChatEnabled: false,
    // Ashna's own reasoning switch; its server does not split thinking out
    // of the stream, so this only decides whether the model reasons.
    deepThinkEnabled: Boolean(body?.reasoning_effort || body?.reasoning),
    currentSelectedWebMode: { id: "web", label: "Web" },
    currentlySelectedBotModel: { id: String(body?.model ?? DEFAULT_MODEL) },
    routePath: "chat",
    messages: [{ id: objectId(), role: "user", parts }],
  };
}

export function chatURL(origin = API_ORIGIN) {
  return `${origin}${CHAT_PATH}`;
}

/** Every `data:` payload of an SSE body, in order, without the `[DONE]`. */
export function* sseEvents(text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith(SSE_PREFIX)) continue;
    const payload = line.slice(SSE_PREFIX.length).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      yield JSON.parse(payload);
    } catch {
      /* a chunk split across lines: nothing to read */
    }
  }
}

const FINISH_REASON = { stop: "stop", length: "length", "content-filter": "content_filter" };

/** The text and finish reason of a whole Ashna answer. */
export function collect(text) {
  let content = "";
  let finish = "stop";
  for (const event of sseEvents(text)) {
    if (event.type === "text-delta") content += event.delta ?? "";
    else if (event.type === "finish") finish = FINISH_REASON[event.finishReason] ?? "stop";
    else if (event.type === "error") throw new Error(event.errorText || "Ashna returned an error");
  }
  return { content, finish };
}

/** One parsed call in the OpenAI wire shape, arguments always a JSON string. */
function wireCall(call) {
  return {
    index: call.index,
    id: `call_${objectId()}`,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  };
}

function completion(id, model) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
  };
}

function chunk(id, model, delta, finishReason = null) {
  return {
    ...completion(id, model),
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function event(text) {
  return `data: ${text}\n\n`;
}

/**
 * Ashna's SSE turned into OpenAI chat completion chunks. Without tools the
 * text streams through as it arrives. With tools the whole answer is read
 * first — a call block is only trustworthy once it closes — then one delta
 * per call (or the buffered text) goes out with a truthful finish reason.
 */
export function toChunks(upstream, { model, specs = [], staleStrip = false } = {}) {
  const id = `chatcmpl-${objectId()}`;
  const emit = (controller, payload) =>
    controller.enqueue(new TextEncoder().encode(event(JSON.stringify(payload))));

  // staleStrip: a stateful chat sent no tools, so an answer in the raw
  // block format is a leftover from stored history. Buffer it so the block
  // can be dropped; otherwise replay today's chunks untouched.
  const body = specs.length
    ? new ReadableStream({
        async start(controller) {
          try {
            const { content: text, finish } = collect(await upstream.text());
            const { content, calls, verdict } = parseToolCalls(text, {
              allowed: specs,
              truncated: finish === "length",
            });
            emit(controller, chunk(id, model, { role: "assistant" }));
            if (verdict === "calls") {
              if (content) emit(controller, chunk(id, model, { content }));
              emit(controller, chunk(id, model, { tool_calls: calls.map(wireCall) }));
              emit(controller, chunk(id, model, {}, "tool_calls"));
            } else {
              emit(controller, chunk(id, model, { content }));
              emit(controller, chunk(id, model, {}, finish));
            }
          } catch (error) {
            emit(controller, { error: { message: error?.message ?? String(error), type: "upstream_error" } });
          }
          controller.enqueue(new TextEncoder().encode(event("[DONE]")));
          controller.close();
        },
      })
    : staleStrip
      ? staleReplay(upstream, { model, id, emit })
      : streamText(upstream, { model, id });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  });
}

/** A no-tools stateful chat: replay today's deltas, but with any leftover
 * tool_calls block from stored history stripped from the answer text. */
function staleReplay(upstream, { model, id, emit }) {
  return new ReadableStream({
    async start(controller) {
      // Raw deltas are captured so a non-stale answer replays today's
      // chunks untouched; a stale block re-renders from the stripped text.
      const deltas = [];
      let finish = "stop";
      try {
        for (const event_ of sseEvents(await upstream.text())) {
          if (event_.type === "text-delta") deltas.push(event_.delta ?? "");
          else if (event_.type === "finish") finish = FINISH_REASON[event_.finishReason] ?? "stop";
          else if (event_.type === "error") throw new Error(event_.errorText || "Ashna returned an error");
        }
        const parsed = parseToolCalls(deltas.join(""), { allowed: [], truncated: finish === "length" });
        const out = parsed.verdict === "stale_stripped" ? parsed.content : null;
        if (out !== null) {
          for (const piece of out.split(/(?<=\n)/)) if (piece) emit(controller, chunk(id, model, { content: piece }));
        } else {
          for (const piece of deltas) if (piece) emit(controller, chunk(id, model, { content: piece }));
        }
        emit(controller, chunk(id, model, {}, finish));
      } catch (error) {
        emit(controller, { error: { message: error?.message ?? String(error), type: "upstream_error" } });
      }
      controller.enqueue(new TextEncoder().encode(event("[DONE]")));
      controller.close();
    },
  });
}

function streamText(upstream, { model, id }) {
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;

  return new ReadableStream({
    async start(controller) {
      const emit = (payload) => controller.enqueue(new TextEncoder().encode(event(JSON.stringify(payload))));
      const end = (finish = "stop") => {
        if (finished) return;
        finished = true;
        emit(chunk(id, model, {}, finish));
        controller.enqueue(new TextEncoder().encode(event("[DONE]")));
        controller.close();
      };
      try {
        const reader = upstream.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline;
          while ((newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line.startsWith(SSE_PREFIX)) continue;
            const payload = line.slice(SSE_PREFIX.length).trim();
            if (payload === "[DONE]") {
              end();
              return;
            }
            let parsed;
            try {
              parsed = JSON.parse(payload);
            } catch {
              continue;
            }
            if (parsed.type === "text-delta" && parsed.delta) {
              emit(chunk(id, model, { content: parsed.delta }));
            } else if (parsed.type === "finish") {
              end(FINISH_REASON[parsed.finishReason] ?? "stop");
              return;
            } else if (parsed.type === "error") {
              emit({ error: { message: parsed.errorText || "Ashna returned an error", type: "upstream_error" } });
              end();
              return;
            }
          }
        }
        end();
      } catch (error) {
        emit({ error: { message: error?.message ?? String(error), type: "upstream_error" } });
        end();
      }
    },
  });
}

/** The same answer as one JSON chat completion, for `stream: false`. */
export async function toCompletion(upstream, { model, specs = [], staleStrip = false } = {}) {
  let answer;
  try {
    answer = collect(await upstream.text());
  } catch (error) {
    return new Response(JSON.stringify({ error: { message: error.message, type: "upstream_error" } }), {
      status: 502,
      headers: { "content-type": "application/json" },
    });
  }
  const { content, finish } = answer;
  const parsed = specs.length || staleStrip ? parseToolCalls(content, { allowed: specs, truncated: finish === "length" }) : null;
  const answered = parsed?.verdict === "calls";
  const message = answered
    ? { role: "assistant", content: parsed.content || null, tool_calls: parsed.calls.map(wireCall) }
    : { role: "assistant", content: parsed?.verdict === "stale_stripped" ? parsed.content : content };
  const finishReason = answered ? "tool_calls" : finish;
  return new Response(
    JSON.stringify({
      ...completion(`chatcmpl-${objectId()}`, model),
      choices: [{ index: 0, message, finish_reason: finishReason }],
      // Ashna reports no token counts; zeros keep clients that read usage working.
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}
