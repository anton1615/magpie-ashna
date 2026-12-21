// magpie provider plugin: AshnaAI's free plan, straight from the web app's
// own chat API.
//
// Ashna's chat is not an OpenAI API. The gateway translates an agent's
// request into chat completions (this provider declares
// @ai-sdk/openai-compatible), and the loader below turns that into Ashna's
// UI-message protocol and back — see src/protocol.mjs for what the endpoint
// does and does not read.
//
// Hooks magpie calls: config, auth (methods, loader, usage), provider.models,
// chat.headers. The entry exports only the plugin and `_internal`.
import {
  accountModels,
  defaultModels,
  fetchGrant,
} from "./src/catalog.mjs";
import {
  API_ORIGIN,
  CHAT_ID_HEADER,
  COOKIE_NAME,
  PROVIDER,
  SESSION_PATH,
  WEB_ORIGIN,
} from "./src/constants.mjs";
import { createLoader } from "./src/fetch.mjs";
import { cookieValue, trimSlash } from "./src/util.mjs";

function options(input, passed) {
  const given = passed ?? input?.magpie?.option ?? input?.options ?? {};
  return { webSearch: Boolean(given?.webSearch) };
}

async function sessionCheck(key, fetchImpl = fetch) {
  return fetchImpl(`${trimSlash(WEB_ORIGIN)}${SESSION_PATH}`, {
    headers: { accept: "application/json", cookie: `${COOKIE_NAME}=${key}` },
  });
}

async function session(key, fetchImpl = fetch) {
  const response = await sessionCheck(key, fetchImpl);
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Ashna's session endpoint answered ${response.status}`);
  return response.json();
}

/** The cookie the session endpoint hands back: auth.js slides it forward. */
export function rotatedCookie(response) {
  const line = (response.headers?.getSetCookie?.() ?? []).find((cookie) =>
    cookie.startsWith(`${COOKIE_NAME}=`),
  );
  const value = line?.split(";")[0].slice(COOKIE_NAME.length + 1) ?? "";
  return value || "";
}

export async function server(input = {}, passed) {
  const opts = options(input, passed);

  return {
    // The provider exists before anyone signs in, with its default model.
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "AshnaAI",
        npm: "@ai-sdk/openai-compatible",
        api: API_ORIGIN,
        models: defaultModels(),
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "Ashna session cookie",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message: "app.ashna.ai 的 ashna-web cookie 值（DevTools → Application → Cookies），或整條 Cookie 標頭",
              validate: (value) => (cookieValue(value) ? undefined : "貼上 ashna-web 的值"),
            },
          ],
          async authorize(inputs) {
            const key = cookieValue(inputs?.cookie);
            if (!key) return { type: "failed", error: "ashna-web cookie 是必填" };
            let data;
            try {
              // The session endpoint sometimes answers null for a live cookie,
              // so a single empty answer is not proof the cookie died.
              data = (await session(key)) ?? (await session(key));
            } catch (error) {
              return { type: "failed", error: error.message };
            }
            if (!data?.user?.id) {
              return {
                type: "failed",
                error: "這顆 cookie 已經失效：到 app.ashna.ai 重新登入，再複製 ashna-web 的值",
              };
            }
            return {
              type: "success",
              key,
              accountId: data.user.id,
              metadata: { email: data.user.email, name: data.user.name, uid: data.user.id },
            };
          },
        },
      ],
      // Every session check slides the 90-day window forward, so a refresh
      // that lands inside it keeps the sign-in alive for good.
      async refresh(auth) {
        if (auth?.type !== "api" || !auth.key) return undefined;
        const key = cookieValue(auth.key);
        if (!key) return undefined;
        const response = await sessionCheck(key);
        if (!response.ok) return undefined;
        const next = rotatedCookie(response);
        return next && next !== key ? { key: next } : undefined;
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api" || !auth.key) return {};
        return createLoader(auth, opts);
      },
      // The free plan reports no counters anywhere the web app reads, so
      // there is no window to show — only which plan the account is on.
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api" || !auth.key) return {};
        try {
          await fetchGrant({ key: cookieValue(auth.key) });
          return { plan: "Free", windows: [] };
        } catch (error) {
          return { error: error.message, ...(error?.signIn ? { signIn: error.signIn } : {}), windows: [] };
        }
      },
    },

    // What this account may actually use: the catalog cut down by the plan.
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models;
        const models = await accountModels({ key: cookieValue(auth.key) });
        // Nothing readable: hand back what magpie had, so the list survives
        // a catalog hiccup.
        return models ?? provider.models;
      },
    },

    // One conversation, one Ashna chat: the endpoint replays its own stored
    // history per chatId, and magpie's session id is the only stable name a
    // conversation has here.
    "chat.headers": async (input_, output) => {
      if (input_?.model?.providerID !== PROVIDER || !input_?.sessionID) return;
      output.headers[CHAT_ID_HEADER] = input_.sessionID;
    },
  };
}

export default { id: PROVIDER, server };

export const _internal = {
  options,
  session,
  cookieValue,
};
