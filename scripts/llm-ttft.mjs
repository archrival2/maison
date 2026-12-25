#!/usr/bin/env node
// Time to first token through Maison's /v1 gateway versus calling the model server directly.
//   node scripts/llm-ttft.mjs --direct http://192.0.2.81:10100/inference/v1 --gateway http://127.0.0.1:7878/v1 \
//        --model <pinned id> [--worker pc-2] [--rounds 12] [--alternate] [--gap ms, default 500]
// Streams the same short chat completion, alternating direct and gateway, after one warm-up each; prints per-round
// times to the first content token and the medians. Uses plain fetch (the OpenAI wire format), no client library.
const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const direct = opt("--direct");
const gateway = opt("--gateway", "http://127.0.0.1:7878/v1");
const model = opt("--model");
const worker = opt("--worker");
const rounds = Number(opt("--rounds", "12"));
if (!direct || !model) {
  console.error("usage: node scripts/llm-ttft.mjs --direct <server base url> --model <id> [--gateway url] [--worker id] [--rounds n]");
  process.exit(2);
}

const gap = Number(opt("--gap", "500"));

async function ttft(base, m) {
  // A pause first: a server still finishing the previous answer slows the next one's first token (seen on pc-1).
  await new Promise((r) => setTimeout(r, gap));
  const t0 = performance.now();
  const r = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: m, stream: true, max_tokens: 16, temperature: 0, reasoning_effort: "none", messages: [{ role: "user", content: "Say hello in five words." }] }),
  });
  if (!r.ok) throw new Error(`${base}: HTTP ${r.status} ${await r.text()}`);
  const dec = new TextDecoder();
  let buf = "";
  let first;
  let text = "";
  for await (const part of r.body) {
    buf += dec.decode(part, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const ev = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (!ev.startsWith("data: ") || ev === "data: [DONE]") continue;
      const c = JSON.parse(ev.slice(6)).choices?.[0]?.delta?.content;
      if (c) {
        first ??= performance.now() - t0;
        text += c;
      }
    }
  }
  return { ms: first, text, server: r.headers.get("x-maison-server") };
}

const gwModel = worker ? `${model}@${worker}` : model;
await ttft(direct, model);
await ttft(gateway, gwModel);
const d = [];
const g = [];
for (let i = 0; i < rounds; i++) {
  // --gateway-first: alternate which goes first, so neither profits from the other warming the server.
  const swap = args.includes("--alternate") && i % 2 === 1;
  const b = swap ? await ttft(gateway, gwModel) : undefined;
  const a = await ttft(direct, model);
  const bb = b ?? (await ttft(gateway, gwModel));
  d.push(a.ms);
  g.push(bb.ms);
  console.log(`round ${String(i + 1).padStart(2)}: direct ${a.ms.toFixed(0)} ms, gateway ${bb.ms.toFixed(0)} ms (via ${bb.server})${swap ? " (gateway first)" : ""}`);
}
const med = (xs) => [...xs].sort((x, y) => x - y)[xs.length >> 1];
console.log(`median time to first token: direct ${med(d).toFixed(0)} ms, gateway ${med(g).toFixed(0)} ms, overhead ${(med(g) - med(d)).toFixed(0)} ms`);
