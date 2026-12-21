// The model list is Ashna's own: the public catalog says what exists, the
// plan endpoint says what this account may use. The plan's word is the truth
// — a chat request for a model outside it answers 403.
import { CATALOG_PATH, COOKIE_NAME, DEFAULT_MODEL, PLAN_PATH, WEB_ORIGIN } from "./constants.mjs";
import { TOOL_CALL_MODELS } from "./tool-models.mjs";
import { trimSlash } from "./util.mjs";

const CATALOG_TTL_MS = 10 * 60 * 1000;
let catalog = { at: 0, value: null };

export async function fetchCatalog({ fetchImpl = fetch, origin = WEB_ORIGIN } = {}) {
  if (catalog.value && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.value;
  const response = await fetchImpl(`${trimSlash(origin)}${CATALOG_PATH}`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Ashna's model catalog answered ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data?.foundationModels)) throw new Error("Ashna's model catalog is not a list");
  catalog = { at: Date.now(), value: data };
  return data;
}

/** The model ids this account may use, or null when the plan grants all. */
export async function fetchGrant({ key, fetchImpl = fetch, origin = WEB_ORIGIN }) {
  const response = await fetchImpl(`${trimSlash(origin)}${PLAN_PATH}`, {
    headers: { accept: "application/json", cookie: `${COOKIE_NAME}=${key}` },
  });
  if (response.status === 401) {
    throw Object.assign(new Error("Ashna refused the session cookie; sign in again"), { signIn: "expired" });
  }
  if (!response.ok) throw new Error(`Ashna's plan endpoint answered ${response.status}`);
  const data = (await response.json())?.data;
  const grant = data?.foundationModelsGrant;
  if (grant?.kind === "explicit" && Array.isArray(grant.modelIds)) return new Set(grant.modelIds);
  return null;
}

function outputLimit(context) {
  return Math.min(context, 32000);
}

/** One catalog entry as the model magpie and OpenCode expect. */
export function toModel(entry, base = {}) {
  const id = String(entry.id);
  const context = Number(entry?.contextLimit) || 128000;
  const reasoning = Boolean(entry?.deepThinkAllowed);
  const image = Boolean(entry?.imageQueryAllowed);
  return {
    ...base,
    id,
    // The id Ashna is asked for. Left to follow `base` it would be the
    // default model's, and every model would answer as that one.
    api: { ...(base.api ?? {}), id },
    name: String(entry.label ?? entry.id),
    limit: { context, output: base.limit?.output ?? outputLimit(context) },
    capabilities: {
      reasoning,
      // Emulated tool calling, measured by scripts/tool-bench.mjs; a model
      // not on the list has not passed the benchmark.
      toolcall: TOOL_CALL_MODELS.has(id),
      attachment: image,
      input: { text: true, image },
    },
  };
}

/** Every model this account may use, keyed by id, or null when none is known. */
export async function accountModels({ key, base = {}, fetchImpl = fetch }) {
  const [catalogData, grant] = await Promise.all([
    fetchCatalog({ fetchImpl }),
    fetchGrant({ key, fetchImpl }),
  ]);
  const allowed = grant
    ? catalogData.foundationModels.filter((entry) => grant.has(String(entry.id)))
    : catalogData.foundationModels;
  if (!allowed.length) return null;
  return Object.fromEntries(allowed.map((entry) => [String(entry.id), toModel(entry, base)]));
}

export function defaultModels() {
  return {
    [DEFAULT_MODEL]: {
      id: DEFAULT_MODEL,
      name: "Ashna-X1",
      limit: { context: 400000, output: 32000 },
      capabilities: { reasoning: true, toolcall: TOOL_CALL_MODELS.has(DEFAULT_MODEL), attachment: true, input: { text: true, image: true } },
    },
  };
}
