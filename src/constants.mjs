// Ashna's public web app and the API host its chat UI actually talks to.
// app.ashna.ai/api/chat is a dead Next.js shell that answers 500 to every
// chat POST; the chat backend is api.ashna.ai (the web bundle builds it with
// getURL(path, "https://api.ashna.ai")).
export const PROVIDER = "ashna";
export const WEB_ORIGIN = "https://app.ashna.ai";
export const API_ORIGIN = "https://api.ashna.ai";

export const CHAT_PATH = "/api/chat";
export const SESSION_PATH = "/api/auth/session";
export const CATALOG_PATH = "/api/model-catalog";
export const PLAN_PATH = "/api/plan-foundation-models";
export const UPLOAD_PATH = "/api/files/upload/client";
export const UPLOAD_PREFIX = "chat-uploads";

// Session cookie the whole API authenticates on (authjs, JWE).
export const COOKIE_NAME = "ashna-web";

// Set by the chat.headers hook from magpie's conversation id, so every turn
// of one conversation lands in the same server-side Ashna chat: the chat
// endpoint ignores the messages a caller sends except the last user one and
// replays its own stored history for that chatId.
export const CHAT_ID_HEADER = "x-ashna-chat-id";

export const DEFAULT_MODEL = "ashna-x1";
export const USER_AGENT = "ashna-magpie/0.1.0";

// Ashna answers with Vercel AI SDK v5 UI-message SSE, not OpenAI chunks.
export const SSE_PREFIX = "data: ";
