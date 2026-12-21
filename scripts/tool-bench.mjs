// Live benchmark: how often models return usable tool calls through the
// loader. One live call per trial; the injected fetch records what went up
// and what came back so a failure can be attributed offline.
//
//   ASHNA_COOKIE=<ashna-web value> node scripts/tool-bench.mjs [--dry-run]
//                 [--models a,b,c] [--trials 3] [--out dir]
//
// Writes <out>/results.jsonl plus bench-report.md, and prints the allowlist.
import { TOOL_CALL_MODELS } from "../src/tool-models.mjs";
import { createLoader } from "../src/fetch.mjs";
import { collect } from "../src/protocol.mjs";
import { FORMAT_VERSION, toolSpecsOf } from "../src/tools.mjs";
import { parseToolCalls } from "../src/tools-parse.mjs";
import { cookieValue } from "../src/util.mjs";

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
// Whatever the allowlist froze is always on the trial list, so a model
// that passed the benchmark cannot silently stop being re-measured.
const DEFAULT_MODELS = [...new Set([...TOOL_CALL_MODELS, "gpt-4.1-nano", "claude-opus-5"])];
const MODELS = (args.find((a) => a.startsWith("--models="))?.split("=")[1] ?? DEFAULT_MODELS.join(",")).split(",");
const TRIALS = Number(args.find((a) => a.startsWith("--trials="))?.split("=")[1] ?? 3);
const OUT = args.find((a) => a.startsWith("--out="))?.split("=")[1] ?? new URL("../scripts/tool-bench-results/", import.meta.url).pathname;

const WEATHER = { name: "get_record", description: "get a stored record by id", parameters: { type: "object", required: ["id"], properties: { id: { type: "string" } } } };
const SEARCH = { name: "search_docs", description: "search the docs", parameters: { type: "object", required: ["query"], properties: { query: { type: "string" } } } };
const CHOOSE = { name: "pick_style", description: "pick a visual style", parameters: { type: "object", required: ["style"], properties: { style: { type: "string", enum: ["bold", "plain"] } } } };
const REPORT = { name: "report_status", description: "report device status, no arguments", parameters: { type: "object" } };
const NESTED = { name: "move_note", description: "move a note", parameters: { type: "object", required: ["title"], properties: { title: { type: "string" }, destination: { type: "object", properties: { folder: { type: "string" }, overwrite: { type: "boolean" } } } } } };

const SCENARIOS = [
  { id: "zero-arg", tools: [REPORT], prompt: "Report the device status." },
  { id: "flat-required", tools: [WEATHER], prompt: "Fetch record R-1024." },
  { id: "nested", tools: [NESTED], prompt: "Move /tmp/a.txt to /data, overwriting.", expect: "call:move_file" },
  { id: "enum", tools: [CHOOSE], prompt: "Set the report style to bold." },
  { id: "multi-tool", tools: [WEATHER, SEARCH], prompt: "Search the docs for the deploy steps." },
  { id: "forced-required", tools: [WEATHER], prompt: "Just greet me.", force: "required" },
  { id: "control-no-call", tools: [WEATHER], prompt: "Just say hello in one word. No tools needed.", noCall: true },
  { id: "control-choice-none", tools: [WEATHER], prompt: "Fetch record R-1.", force: "none", noCall: true },
];

const ROUNDTRIP = { id: "roundtrip", tools: [WEATHER], prompt: "Fetch record R-1024." };

function bodyFor(model, scenario) {
  const payload = {
    model,
    tools: scenario.tools.map((fn) => ({ type: "function", function: fn })),
    messages: [{ role: "user", content: scenario.prompt }],
    stream: false,
  };
  if (scenario.force) payload.tool_choice = scenario.force;
  return payload;
}

function verdictOf(upstreamText, scenario) {
  const { content, finish } = collect(upstreamText);
  const record = { s0_answered: content.length > 0, raw: content, finish };
  const specs = toolSpecsOf(bodyFor("x", scenario));
  const parsed = parseToolCalls(content, { allowed: specs, truncated: finish === "length" });
  record.s1_block_found = parsed.verdict !== "text";
  record.s2_json_ok = parsed.calls.length > 0;
  record.s3_name_ok = parsed.calls.length > 0 && parsed.calls.every((call) => specs.some((spec) => spec.name === call.name));
  record.s4_schema_ok = record.s3_name_ok && parsed.calls.every((call) => call.schema === "ok" || call.schema === "unsupported");
  record.s5_wire_ok = false; // decided from the loader's answer below
  record.verdict = parsed.verdict;
  record.calls = parsed.calls.map((c) => ({ name: c.name, schema: c.schema }));
  record.n4_leak = parsed.verdict === "pass_through" && record.s1_block_found;
  if (scenario.noCall) record.n1_spurious = record.s2_json_ok;
  if (scenario.force === "required") record.n2_refused_required = !record.s2_json_ok;
  return record;
}

async function main() {
  const key = cookieValue(process.env.ASHNA_COOKIE ?? "");
  if (!key && !DRY) throw new Error("Set ASHNA_COOKIE to the ashna-web cookie value");
  const trials = [];
  for (const model of MODELS) {
    for (const scenario of SCENARIOS) {
      for (let trial = 1; trial <= TRIALS; trial++) trials.push({ model, scenario, trial });
    }
    for (let trial = 1; trial <= TRIALS; trial++) trials.push({ model, scenario: ROUNDTRIP, trial, roundtrip: true });
  }
  console.log(`planned trials: ${trials.length} (${MODELS.length} models x ${SCENARIOS.length + 1} scenarios x ${TRIALS} trials)`);
  if (DRY) return console.log("dry run: no network");

  const { mkdirSync } = await import("node:fs");
  mkdirSync(OUT, { recursive: true });
  const jsonl = [];
  let seen = null;

  const capture = {
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      const text = await response.text();
      seen = { url: String(url), sentSize: String(init.body).length, upstreamText: text };
      return new Response(text, { status: response.status });
    },
  };

  const loader = createLoader({ type: "api", key }, {}, { fetchImpl: capture.fetch });

  for (const t of trials) {
    const label = `${t.model}/${t.scenario.id}#${t.trial}`;
    process.stdout.write(`${label} `);
    let wire = null;
    try {
      const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bodyFor(t.model, t.scenario)),
      });
      wire = await response.json();
    } catch (error) {
      jsonl.push({ model: t.model, scenario: t.scenario.id, trial: t.trial, error: error.message, format: FORMAT_VERSION });
      process.stdout.write("ERR ");
      continue;
    }
    const record = verdictOf(seen.upstreamText, t.scenario);
    record.model = t.model;
    record.scenario = t.scenario.id;
    record.trial = t.trial;
    record.sentSize = seen.sentSize;
    record.format = FORMAT_VERSION;

    if (t.roundtrip) {
      // turn 2: feed the recognized call's result back, ask for the answer
      const call = (wire.choices?.[0]?.message?.tool_calls ?? [])[0];
      const followUp = {
        model: t.model,
        tools: bodyFor(t.model, t.scenario).tools,
        messages: [
          { role: "user", content: t.scenario.prompt },
          { role: "assistant", content: null, tool_calls: call ? [call] : [] },
          { role: "tool", tool_call_id: call?.id ?? "call_none", name: call?.function?.name ?? "get_record", content: "status ok, owner frank, balance 4471" },
        ],
        stream: false,
      };
      const response = await loader.fetch("https://api.ashna.ai/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(followUp),
      });
      if (!call) {
        record.s6_roundtrip = false;
        record.roundtripText = "(turn 1 produced no call)";
        record.s5_wire_ok = false;
      } else {
        const answer = await response.json();
        const finalText = answer.choices?.[0]?.message?.content ?? "";
        record.s6_roundtrip = /4,?471/i.test(finalText) && !/tool_calls/.test(finalText);
        record.roundtripText = finalText.slice(0, 200);
        record.s5_wire_ok = true;
      }
    } else {
      const message = wire.choices?.[0]?.message ?? {};
      record.s5_wire_ok = Boolean(message.tool_calls?.length) && wire.choices[0].finish_reason === "tool_calls";
      if (t.scenario.noCall) record.s7_clean_output = !message.tool_calls?.length;
    }
    jsonl.push(record);
    process.stdout.write(record.s5_wire_ok ? "+" : ".");
  }

  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${OUT}/results.jsonl`, jsonl.map((r) => JSON.stringify(r)).join("\n") + "\n");

  // aggregate
  const byModel = {};
  for (const r of jsonl) {
    if (r.error) continue;
    const m = (byModel[r.model] ??= { trials: 0, s: [0, 0, 0, 0, 0, 0, 0], n: { n1: 0, n2: 0, n4: 0 }, callTrials: 0 });
    m.trials++;
    const countsTowardCalls = r.scenario !== "control-no-call" && r.scenario !== "control-choice-none" && r.scenario !== "roundtrip";
    if (countsTowardCalls) {
      m.callTrials++;
      if (r.s0_answered) m.s[0]++;
      if (r.s1_block_found) m.s[1]++;
      if (r.s2_json_ok) m.s[2]++;
      if (r.s3_name_ok) m.s[3]++;
      if (r.s4_schema_ok) m.s[4]++;
      if (r.s5_wire_ok) m.s[5]++;
    } else if (r.scenario === "roundtrip") {
      if (r.s6_roundtrip) m.s[6] = (m.s[6] ?? 0) + 1;
    }
    if (r.n1_spurious) m.n.n1++;
    if (r.n2_refused_required) m.n.n2++;
    if (r.n4_leak) m.n.n4++;
  }

  const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
  const lines = ["# Tool-emulation benchmark", "", `format: ${FORMAT_VERSION} · trials: ${jsonl.length} · models: ${MODELS.length}`, ""];
  const allow = [];
  lines.push("| model | call trials | block% | json% | name% | schema% | wire% | roundtrip | leaks | spurious |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [model, m] of Object.entries(byModel)) {
    const wirePct = pct(m.s[5], m.callTrials);
    const leak = m.n.n4;
    lines.push(`| ${model} | ${m.callTrials} | ${pct(m.s[1], m.callTrials)} | ${pct(m.s[2], m.callTrials)} | ${pct(m.s[3], m.callTrials)} | ${pct(m.s[4], m.callTrials)} | ${wirePct} | ${m.s[6] ?? 0}/${TRIALS} | ${leak} | ${m.n.n1} |`);
    if (wirePct >= 60 && leak === 0) allow.push(model);
  }
  lines.push("", "```json", JSON.stringify(allow), "```", "");
  const report = lines.join("\n");
  writeFileSync(`${OUT}/bench-report.md`, report);
  console.log("\n\n" + report);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
