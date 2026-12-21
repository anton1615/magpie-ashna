// The loader's fetch: magpie hands it an OpenAI chat completion request and
// gets an OpenAI answer back. What happens in between is Ashna's protocol.
import { API_ORIGIN, CHAT_ID_HEADER, COOKIE_NAME, USER_AGENT } from "./constants.mjs";
import { imageRefsOf, uploadImage } from "./images.mjs";
import { buildChatBody, chatURL, toChunks, toCompletion } from "./protocol.mjs";
import { toolSpecsOf } from "./tools.mjs";
import { cookieValue, errorFromUpstream, jsonError, objectId } from "./util.mjs";

const CHAT_SUFFIX = "/chat/completions";

/** Whether magpie's conversation id came with this request. */
function sessionOf(request) {
  return request.headers.get(CHAT_ID_HEADER) || "";
}

export function createLoader(auth, options = {}, { fetchImpl = fetch } = {}) {
  const key = cookieValue(auth?.key);
  return {
    baseURL: API_ORIGIN,
    // Ashna authenticates on one cookie; no Authorization header is read.
    apiKey: key,
    headers: { "user-agent": USER_AGENT },
    async fetch(input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith(CHAT_SUFFIX)) {
        return new Response(
          JSON.stringify({ error: { message: `Ashna serves chat only, not ${request.method} ${url.pathname}` } }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }
      const body = await request.json();
      const session = sessionOf(request);
      const chatId = session ? objectId(`ashna:${session}`) : objectId();
      const lastMessage = Array.isArray(body?.messages) ? body.messages.at(-1) : null;
      const imageRefs = lastMessage?.role === "user" ? imageRefsOf(lastMessage.content) : [];
      let images = [];
      if (imageRefs.length) {
        try {
          images = await Promise.all(
            imageRefs.map((image) =>
              uploadImage(image, {
                key,
                accountId: auth?.accountId ?? auth?.metadata?.uid,
                chatId,
                fetchImpl,
              }),
            ),
          );
        } catch (error) {
          const status = Number(error?.status) || 400;
          return jsonError(
            status,
            error?.message ?? String(error),
            "invalid_request_error",
            status === 401 ? { "x-magpie-sign-in": "expired" } : {},
          );
        }
      }
      let payload;
      try {
        payload = buildChatBody(body, {
          chatId,
          stateless: !session,
          webSearch: Boolean(options.webSearch),
          images,
        });
      } catch (error) {
        return jsonError(400, error.message);
      }
      // buildChatBody parses the tools; the wire emitter needs the same list.
      const specs = toolSpecsOf(body);
      const upstream = await fetchImpl(chatURL(), {
        method: "POST",
        headers: {
          cookie: `${COOKIE_NAME}=${key}`,
          "content-type": "text/plain",
          accept: "*/*",
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify(payload),
        signal: request.signal,
      });
      if (!upstream.ok) return errorFromUpstream(upstream);
      const model = String(body?.model ?? "");
      const passed = { model, specs, staleStrip: !specs.length && Boolean(session) };
      return body?.stream === false ? toCompletion(upstream, passed) : toChunks(upstream, passed);
    },
  };
}
