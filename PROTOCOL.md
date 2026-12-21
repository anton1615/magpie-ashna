# Ashna chat protocol, as measured

Everything here was checked against the live API on 2026-11-10 with a free
account. It is what the plugin translates to and from; OpenAI chat
completions is the shape magpie and OpenCode speak.

## Tools

The endpoint carries its own tools (`data-tool-manifest-v1`: web search,
`readToolOutputArtifact`, all `executionSurface: SERVER`) and ignores the
caller's: a request with `tools`/`toolChoice`, or with `tool-*` parts in the
history, produces no tool call for the client.

Client tool calls are emulated on top of this: the plugin injects the tool
list + the ` ```tool_calls ` JSON-array format into the message, parses the
block back into OpenAI `tool_calls` (terminal block wins, fenced
`json`/`tool_calls` tag, arguments object or JSON string), and renders
`role:"tool"` results as the next user text.

### What the emulation actually achieves (measured 2026-11-10)

**The endpoint is not a bare model.** It answers with a wrapper agent that
has its own tools, and it names them when asked: `functions.designArtifactTool`
(designs HTML/DOCX/PDF/XLSX) and `multi_tool_use.parallel`. Whatever the
caller injects is read as text *below* that agent's own system prompt.

The model then decides, per request, whether the injected tool is something
it can do. Two separate things decide that:

**1. The task's semantics.** A task the platform's tools cannot do at all
is refused, whatever the tool is called. Measured on the host whose session
is live, one injected tool per request:

| Injected tool | Task | Model's behaviour |
| --- | --- | --- |
| `get_record` | fetch record R-1024 | `tool_calls` block (accepted) |
| `get_record` | read /etc/hostname | `tool_calls` block with `id: "/etc/hostname"` (accepted) |
| `read_file` | fetch record R-1024 | "I can't access a `read_file` tool or the referenced store" |
| `list_files` | list /tmp | "I can't access the backend server's `/tmp` directory" |
| `list_directory_entries` | list /tmp | "the local filesystem requires a desktop-enabled session" |
| `fs_read` | read /etc/hostname | "the available tools do not provide direct filesystem access" |
| `get_file` | get /etc/hostname | "no filesystem-fetch tool is available" |
| `read_file` | read /etc/hostname | "the host system's `/etc/hostname` file in this environment" |
| `Bash` | run ls /tmp | "the shell sandbox failed to execute the command" (it ran the platform shell) |
| `run_shell_command` | run ls /tmp | "I can't execute shell commands in this chat" |
| `grep` | search for TODO | searches the platform's own files: "no file or repository is available in this chat" |
| `webfetch` | fetch example.com | fetches it itself: "Fetched https://example.com" |

Filesystem and shell tasks are the ones the platform's agent has no tool
for, and they are refused every time. **Aliasing the tool does not help**
(`ashna_read_file`, `mcp_read_file`, `tool_read_file`, `client_read_file`
were all refused the same way): the refusal cites the task, not the name.

**2. A coin flip.** The same tool with the same task was accepted once and
refused the next time ("I can't fetch record `R-1024` because the
`get_record` tool isn't available in this session"). That is the 61-67% the
benchmark measures, and it is why the rate is not 100%.

So the emulation works for **tasks that look doable to the platform's own
agent** — abstract data operations on names the platform has no tool for.
It does not work for the filesystem, shell, git and fetch tools an agent
actually ships: those are exactly the tasks the platform's agent believes
it cannot do.

The 189-trial benchmark (`scripts/tool-bench-results/`) used neutral tool
names *and* neutral tasks (`get_record`, `store_pin`, `pick_style`,
`move_note`), so it measured the parser under the favourable case. The
allowlist in `src/tool-models.mjs` is honest for that measurement and does
not transfer to agent tool names or to agent-shaped tasks.

### magpie reports tool support for every ashna model

`/v1/models` lists `supported_parameters: ["tools", "tool_choice",
"reasoning"]` for all 29 exposed ashna models, including the ones that
measured 0% (gpt-4.1-nano) and 22% (claude-opus-5). magpie's binary
builds a plugin model's capabilities as
`{ ...(was?.capabilities ?? { temperature: true, toolcall: true, ... }) }`
and the plugin's per-model `capabilities` never reach that map (the stored
provider entry has `capabilities: {}`), so the default `toolcall: true`
stands for every model. An agent therefore offers its tools to models that
cannot use them. The per-model allowlist in `src/tool-models.mjs` gates the
plugin's own model list, not this advertisement.

### Session checks can come back empty

`GET /api/auth/session` sometimes answers `200 null` and clears the cookie
even though the same cookie worked moments earlier. Observed 2026-11-10
from two hosts and three client stacks (node/undici, python/urllib,
curl): node succeeded three checks in a row from the same host where a
python check had just answered `null`, and python then succeeded three
checks in a row from that same host. It is therefore **not** an IP binding
and **not** a client-stack block — it is intermittent, and it correlates
with bursts of checks.

Consequence for the plugin: a sign-in check that reads `null` is not proof
the cookie died. `authorize` retries once before failing, and the chat
endpoint's own `401` is the authoritative signal (it carries
`x-magpie-sign-in: expired`).

## Session

`ashna-web` is a `dir`/A256CBC-HS512 JWE, about 90 days. Every
`GET /api/auth/session` hands back a new `ashna-web` and pushes `expires` to
now + 90 days, so a caller that checks in regularly never has to sign in
again. magpie does not call a plugin's `auth.refresh` for cookie sign-ins
(an expired `expires` in the stored entry triggers nothing), so the window
is slid by `scripts/renew.sh` instead.

## Hosts

| Host | Path | What it is |
| --- | --- | --- |
| `api.ashna.ai` | `POST /api/chat` | The chat backend. This is the one. |
| `app.ashna.ai` | `POST /api/chat` | A Next.js shell. Answers `500 {"code":"bad_request:chat"}` to every chat POST. Dead end. |
| `app.ashna.ai` | `GET /api/model-catalog` | Public model catalog, no auth. |
| `app.ashna.ai` | `GET /api/plan-foundation-models` | This account's grant. Needs the cookie. |
| `app.ashna.ai` | `GET /api/auth/session` | Identity and expiry. Needs the cookie. |
| `app.ashna.ai` | `GET /api/auth/profile` | email / phone / DOB / role / org. Needs the cookie. |

`admin.ashna.ai/api/user/fetch-user-allowed-models` takes a token from
`POST /api/generate-token`; for a free account it answers `{"data":[],"user":false}`.
It is not a way to reach more models.

## Auth

One cookie, `ashna-web` (domain `.ashna.ai`, JWE, Secure, Lax, ~1 year).
`authjs.csrf-token` and `__Secure-authjs.callback-url` are not needed for
any endpoint used here. No `Authorization` header is read.

## Request

```
POST https://api.ashna.ai/api/chat
Cookie: ashna-web=<JWE>
Content-Type: text/plain          ← not application/json
```

```json
{
  "chatId": "<24 hex, any>",
  "id": "req-<8 hex>",
  "webAccessEnabled": false,
  "advanceModelEnabled": false,
  "temporaryChatEnabled": false,
  "deepThinkEnabled": false,
  "currentSelectedWebMode": { "id": "web", "label": "Web" },
  "currentlySelectedBotModel": { "id": "ashna-x1" },
  "routePath": "chat",
  "messages": [
    { "id": "<24 hex>", "role": "user", "parts": [{ "type": "text", "text": "…" }] }
  ]
}
```

What the server actually uses:

| Field | Read? |
| --- | --- |
| last `user` message text | yes |
| earlier messages, `system`, `developer` | no — ignored |
| history of `chatId` stored server-side | yes — a second request with the same chatId knows the first turn |
| `currentlySelectedBotModel.id` | yes, it picks the model |
| `deepThinkEnabled` | server does not split thinking out of the stream; it only changes whether the model reasons |
| `webAccessEnabled` | yes: Ashna runs its own `internetSearchTool` and cites sources |
| a caller's `tools` | no: client tool definitions are ignored, server tools run instead |

A model outside the account's plan answers **403**, before any generation.

## Images (measured 2026-12-21)

The chat endpoint accepts `file` parts alongside the text part:

```json
{
  "parts": [
    {
      "type": "file",
      "url": "https://d3p662obnq9uz2.cloudfront.net/chat-uploads/…/image.png",
      "name": "image.png",
      "mediaType": "image/png",
      "providerMetadata": { "metadata": { "size": 143, "isUploaded": true, "fileKey": "<sha256 hex>" } }
    },
    { "type": "text", "text": "What are the two colors in this image?" }
  ]
}
```

Files are uploaded in two steps before the chat call:

1. `POST https://app.ashna.ai/api/files/upload/client` with the `ashna-web`
   cookie and JSON `{ pathname, contentType, byteLength, prefix:
   "chat-uploads", fileKey: sha256(bytes), fileRetentionCategory:
   "chatUpload" }`. The server returns `uploadUrl` (signed S3 URL),
   `uploadHeaders`, `url` (CloudFront), `fileKey`, and expiry metadata.
2. `PUT <uploadUrl>` with the returned `uploadHeaders` and the raw bytes,
   without cookies.

The catalog's `imageQueryAllowed` marks image-capable models; on the free
plan 22 of the 38 granted models had it on 2026-12-21. Live test on
`gpt-4.1-mini` answered "yellow background and blue center square" for a
synthetic two-color PNG; a file-part-only message with no text returned
HTTP 200. File objects are tagged for a 7-day TTL server-side.

## Response

`text/event-stream`, Vercel AI SDK v5 UI-message chunks:

```
data: {"type":"start","messageId":"…"}
data: {"type":"start-step"}
data: {"type":"text-start","id":"0"}
data: {"type":"text-delta","id":"0","delta":"PO"}
data: {"type":"text-delta","id":"0","delta":"NG"}
data: {"type":"text-end","id":"0"}
data: {"type":"finish-step"}
data: {"type":"finish","finishReason":"stop"}
data: [DONE]
```

With web search on, `data-tool-manifest-v1`, `tool-input-*`,
`tool-output-available` and `source-url` chunks arrive around the text; the
plugin drops everything that is not `text-delta`, `finish` or `error`.

No token counts are reported anywhere in the stream.

## Translation, as the plugin does it

| OpenAI chat completions | Ashna |
| --- | --- |
| `system` / `developer` messages | folded into the last user message, in front of it |
| earlier `user` / `assistant` turns | dropped when the request has a conversation id (Ashna keeps them); sent as a transcript when it has none |
| `model` | `currentlySelectedBotModel.id` |
| `reasoning_effort` / `reasoning` | `deepThinkEnabled` |
| plugin option `webSearch` | `webAccessEnabled` |
| `stream: true` | SSE chunks translated back to `chat.completion.chunk` |
| `stream: false` | whole answer collected into one `chat.completion` |

Ashna picks the model from `currentlySelectedBotModel.id`, so each model
magpie lists must carry its own id there; a shared id silently answers as
that one model. Prices in the catalog are what a paid plan would charge —
with no grant the account gets `403 Model is not available for this account.`

`chatId` is `sha256("ashna:" + magpie session id)` cut to 24 hex, so one
conversation is one server-side Ashna chat.
