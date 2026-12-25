# Local models

This page is for pool owners who run a local model server, such as Ollama or LM Studio, on their machines. After
reading it you can have those models summarize failed jobs, and point OpenAI clients, Codex and Claude Code at them
through the coordinator's `/v1` gateway.

A local model server is optional. Without one, nothing else in Maison changes.

## Use a model from any computer

If one of your machines runs Ollama, LM Studio, Jan or KoboldCpp, the pool has found it already. Three steps make its
models available on all your computers:

1. On the dashboard, open Settings, then Local AI, and turn on the server. Load a model in it, because Maison doesn't do
   that by itself.
2. On the computer where you want to use the model, run `maison proxy` and leave it running.
3. In your app, choose an OpenAI-compatible server and give it the address `http://127.0.0.1:11435/v1`. It accepts any
   text as the API key.

`maison models` lists what is there. The key of that computer needs the `models` scope, and `maison whoami` says whether
it has it. On the machine that runs the pool, nothing more is needed. The rest of this page explains each part.

## How workers find model servers

Each worker looks for the known engines on their default ports on its own machine, every minute and when its
network changes. This needs no config:

| Engine | Address |
|---|---|
| Ollama | `:11434/v1` |
| LM Studio | `:1234/v1` |
| Jan | `:1337/v1` |
| KoboldCpp | `:5001/v1` |
| Magnitude | `:10100/inference/v1` |

Engines on ports that many other programs use are looked for only when `llmServers` in `worker.json` names them.
These are llama.cpp (`:8080`), vLLM (`:8000`) and text-generation-webui (`:5000`). Name one by its engine,
`[{ "engine": "llamacpp" }]`, or name any other server by URL, `{ "url": "http://127.0.0.1:9000/v1" }`.
`"llmDetect": false` turns off the search of the default ports.

A probe is `GET /models` and the engine's own list of loaded models: Ollama's `/api/ps`, LM Studio's
`/api/v0/models`. A probe never sends a request that names a model, because that would make the server load it.

Each engine's quirks live in a small profile, `plugins/engines/<name>/engine.jsonc`
([file-format.md](file-format.md#engine-profiles)). A profile for an engine of your own goes in
`<data>/config/plugins/engines/<name>/`, on the worker that runs it and on the coordinator.

## Expose a server

A server that a worker finds is listed on the dashboard's Settings page, under Local AI, by the MCP tool
`list_models`, and by `maison models`. Maison uses it for nothing until the owner exposes it in `coordinator.json`:

```jsonc
"models": {
  // <worker>/<server>[/<model>], with * for any part
  "expose": ["pc-2/llamacpp", "*/ollama"],
  // servers that may be asked for a model that isn't loaded
  "allowLoading": [],
  // servers with no worker on their machine, reached by the coordinator directly
  "endpoints": [{ "name": "nas", "url": "http://nas.local:11434/v1", "engine": "ollama" }]
}
```

A worker's pinned model, `llmModel` in its `worker.json`, counts as exposed. A server registered in `endpoints` is
exposed by registering it.

Maison never makes a server load a model. A model takes requests only while its server has it loaded, unless that
server is in `allowLoading`. Some engines don't say which model is loaded: Jan, the generic profile, and any profile
with `"loaded": { "how": "gpu" }`. Such a server counts as loaded while its processes hold GPU memory, and then only
for its pinned model, or its only listed model.

## How requests reach a server

The coordinator never calls a worker's model server over the network. Requests go through the worker's own
authenticated connection, and the worker forwards them to `127.0.0.1`. So a server that listens only on its own
machine works, and none is opened to the LAN.

The worker relays only the paths that the engine's profile allows: `/models`, `/chat/completions`, `/completions` and
`/embeddings`. Admin APIs such as Ollama's `/api/pull` are never relayed. Each stream has its own flow control, so a
long answer never delays heartbeats or job messages.

## AI failure summaries

With `"aiSummaries": true` in `coordinator.json`, a failed job gets a three-line summary after its verdict:
`Failed:`, `Cause:` and `Where:`. The model is the first exposed, loaded model that passed the summary eval, in
`aiSummaryWorkers` order.

The coordinator runs the eval on its own when a model appears. The eval is 20 invented failing logs in
`eval/summaries`, sent through the same path a summary takes. A model passes when it names the failing test or error
in at least 18 of the 20, with no contradiction. A model that fails can still answer `/v1`, and the job log says why
it wrote no summary.

A summary request has these settings:

- one request at a time, with `temperature 0` and `max_tokens 200`;
- the engine's summary settings, such as `reasoning_effort "none"` for a reasoning model;
- a timeout of 90 s;
- as input, the log's failure sections, then its tail, at most 12,000 characters.

A summary changes nothing else about a job:

- The verdict, exit code and timing never wait for the summary or change. `maison run` prints the verdict as
  always. The summary shows up later in `maison job ID`, the MCP `job` tool and the job's page, labelled as
  AI-generated, with the raw log one step away.
- With no server, a stopped or failing one, or a timeout, there is no summary, and the next server is tried.
- A summary that disagrees with Maison's own parse of the results is dropped and noted in the job log. Examples are
  a summary that says the build failed when tests failed, says nothing failed, or names none of the failing tests.

`node scripts/llm-eval.mjs --url <base url> --model <id>` runs the eval by hand against a server.

## The OpenAI-compatible gateway

The coordinator serves the pool's exposed models over the OpenAI API at `/v1`, so any OpenAI client or coding agent
can use them. A request needs a key with the `models` scope ([access.md](access.md)). There are two ways to connect:

- On a machine where `maison login` has run, start `maison proxy`. Point the app at `http://127.0.0.1:11435/v1`
  with any API key. The proxy forwards to the coordinator over the pinned connection with this machine's key, so
  the app needs no key and doesn't have to trust the coordinator's certificate.
- Point the app straight at `https://<coordinator>:7878/v1`, with the key as its API key. The app must trust the
  coordinator's CA certificate. A coordinator with `"tls": "off"` takes `http://` instead.

The gateway answers these requests:

- `GET /v1/models` lists the models that can answer now: exposed, and loaded or allowed to load. Each one has the
  `servers` it is on, `engines`, `loaded`, `context_length` and `capabilities` (tools, vision, embeddings), where
  the engine reports them.
- `POST /v1/chat/completions` and `/v1/completions` go to a server with the requested model, named by its id, its
  short name (`Qwen4-35B-A3B-Uncensored-AD-IQ4_XS`), or `<model>@<worker>` for one machine.
- `POST /v1/embeddings` goes to a loaded embedding model, never to a chat model, and chat requests never go to an
  embedding model. LM Studio says which models are embedding models; Ollama's are its BERT-family ones. Maison
  answers `encoding_format: "base64"`, the OpenAI client's default, from the server's numbers, so engines without
  it work too.
- `POST /v1/responses` is the OpenAI Responses API, which Codex speaks. See [the Responses API](#the-responses-api).
- `POST /v1/messages` is the Anthropic Messages API, which Claude Code speaks. See
  [the Messages API](#the-messages-api).
- `POST /v1/images/generations` makes images with ComfyUI ([media.md](media.md#images)). It needs the `submit`
  scope as well as `models`.

### Which server answers

Servers are tried in `aiSummaryWorkers` order, with servers that failed recently last. If a server fails before
the first byte, the next one is tried. Streams pass through chunk by chunk, and the response header
`x-maison-server` says which machine answered. If a server dies mid-stream, the stream ends with an OpenAI-style
`error` event, which clients raise, instead of hanging.

`llmConcurrency` in `coordinator.json`, 2 by default, is how many requests each server takes at a time, AI summaries
included. With 1, summaries never compete with someone using the model. Other requests wait up to 10 s, then get 503
`backend_busy` with `Retry-After`.

Optional request fields that a server refuses, such as `reasoning_effort` or `parallel_tool_calls`, are dropped and
the request is retried once. The gateway remembers the refusal and doesn't send that field to that server again.

### Errors

The gateway refuses a request it can't place with one of these errors:

- 404 `model_not_loaded`: the model is listed but not loaded. The error names what is loaded. Asking a server for
  another model makes it load that model, which takes 18 to 220 s for everyone using it. So Maison passes such a
  request on only to a server in `allowLoading`.
- 404 `model_not_exposed`: the model is on a server that isn't exposed.
- 404 `model_not_found`: no Maison server has the model.
- 503 `no_local_model`: no model in the pool can answer.

### The Responses API

`POST /v1/responses` is translated to chat completions, so any chat-only engine can serve it. The translation
covers streamed events, function calls, Codex's free-form `custom` tools (such as `apply_patch`), `namespace`
tools, reasoning that a server streams (as a reasoning item), and `text.format` JSON schemas.

Responses are stored for a day in the coordinator's memory, unless the request says `store: false`. So
`previous_response_id` continues a conversation whichever server answers next. `GET /v1/responses/<id>` reads a
stored response, and `DELETE` removes it.

Every engine goes through the translation, even one with a Responses API of its own. That engine's stored responses
would live on one server, and the next request may go to another.

### The Messages API

`POST /v1/messages` is translated to chat completions the same way. The translation covers system prompts,
`tool_use` and `tool_result`, images, streamed events, and errors in Anthropic's shape. A picture in a tool's result
reaches the model only when its server says that the model sees pictures, as LM Studio and Magnitude do. Another model
gets a line saying that the picture was left out.
`POST /v1/messages/count_tokens` gives an estimate of 4 characters a token.

### MCP tools

The HTTP MCP endpoint and `maison mcp` have three model tools ([mcp.md](mcp.md)):

- `list_models` lists the servers and their models.
- `ask_local_model` returns a request id at once, or the answer within `waitSec`. With no model, it says so plainly.
- `get_answer` waits up to 50 s for an answer.

## Coding agents on a local model

A coding agent needs a model with tool calls and a long context. The examples below use `maison proxy`; for a
direct connection, use the coordinator's https address and a key with the `models` scope instead.

Codex reads `~/.codex/config.toml`:

```toml
model = "<a model from /v1/models>"
model_provider = "maison"
[model_providers.maison]
name = "Maison"
base_url = "http://127.0.0.1:11435/v1"   # maison proxy; or https://<coordinator>:7878/v1
wire_api = "responses"
env_key = "MAISON_KEY"   # the environment variable with the key; through the proxy, any value
```

Claude Code takes environment variables. Set the model for both its main and its background requests:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:11435 ANTHROPIC_AUTH_TOKEN=<key> \
ANTHROPIC_MODEL=<model> ANTHROPIC_SMALL_FAST_MODEL=<model> \
ANTHROPIC_DEFAULT_HAIKU_MODEL=<model> claude
```

Through the proxy, `<key>` can be any value.

The translation is tested against requests recorded from Codex, Claude Code and the official OpenAI Node client, in
`test/corpus/gateway`. `scripts/record-agents.mjs` records them against a scripted engine on the same machine, and
the clients' own prompt texts are cut out. How well an agent works on a local model depends on the model.

## Measured cost

Time to first token through the gateway is 1 to 2 ms more than calling the model server directly.
`scripts/llm-ttft.mjs` repeats that measurement. A build on the same machine while the model generates is 0 to 3 %
slower, because inference runs on the GPU, so the scheduler doesn't avoid that machine.

## Known limits

The translations leave some things out:

- Built-in tools that exist only on OpenAI's servers, such as web search and file search, are left out of
  Responses requests.
- Thinking blocks are left out of Messages requests.
- `count_tokens` is an estimate, not the model's own count.
