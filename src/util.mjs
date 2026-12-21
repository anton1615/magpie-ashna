import { createHash, randomBytes } from "node:crypto";

import { COOKIE_NAME } from "./constants.mjs";

/** 24 hex characters, the ObjectId shape Ashna's chatId and message ids take. */
export function objectId(seed) {
  if (seed === undefined) return randomBytes(12).toString("hex");
  return createHash("sha256").update(String(seed)).digest("hex").slice(0, 24);
}

/**
 * The key field takes either the `ashna-web` value alone or a whole cookie
 * header pasted from DevTools. Both come out as the bare value.
 */
export function cookieValue(input) {
  const text = String(input ?? "").trim().replace(/^cookie:\s*/i, "");
  if (!text) return "";
  const named = text.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`));
  if (named) return named[1].trim();
  if (text.includes("=") && !text.startsWith("eyJ")) return "";
  return text.replace(/^["']|["']$/g, "");
}

/** One message's text, from a string content or an array of parts. */
export function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text" || part?.type === "input_text") return part.text ?? "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function trimSlash(url) {
  return String(url).replace(/\/+$/, "");
}

export function jsonError(status, message, type = "invalid_request_error", headers = {}) {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** A 401/403 body is the vendor's words, in the shape the caller's API uses. */
export async function errorFromUpstream(response, api = "openai") {
  const text = await response.text().catch(() => "");
  let message = text;
  try {
    const parsed = JSON.parse(text);
    message = parsed?.error?.message ?? parsed?.message ?? text;
  } catch {
    /* not JSON: keep the text */
  }
  const type = response.status === 401 ? "authentication_error" : "invalid_request_error";
  const body =
    api === "anthropic"
      ? { type: "error", error: { type, message } }
      : { error: { message, type } };
  const headers = { "content-type": "application/json" };
  // A refused session cookie must mark the account, not fail over to the
  // next one as if the model were at fault.
  if (response.status === 401) headers["x-magpie-sign-in"] = "expired";
  return new Response(JSON.stringify(body), { status: response.status, headers });
}
