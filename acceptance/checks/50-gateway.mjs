// The OpenAI-compatible gateway (/v1): models listed, a streamed answer from each, other models refused. Uses the
// official `openai` client when it is installed here (npm i -D openai), plain HTTP and server-sent events otherwise.
// Only models a server has loaded are listed; nothing here makes a server load one.

async function client(ctx) {
  try {
    const { default: OpenAI } = await import("openai");
    const c = new OpenAI({ baseURL: `${ctx.url}/v1`, apiKey: ctx.token ?? "unused" });
    return {
      kind: "openai client",
      models: async () => (await c.models.list()).data.map((m) => m.id),
      async stream(model) {
        const t0 = performance.now();
        let first = 0, text = "", chunks = 0;
        const { data, response } = await c.chat.completions.create({ model, stream: true, temperature: 0, max_tokens: 40, messages: [{ role: "user", content: "Name three primary colors, comma separated." }] }).withResponse();
        for await (const ch of data) {
          const d = ch.choices[0]?.delta?.content || "";
          if (d && !first) first = performance.now() - t0;
          text += d;
          chunks++;
        }
        return { first, text, chunks, server: response.headers.get("x-maison-server") };
      },
      async other() {
        try {
          await c.chat.completions.create({ model: "no-such-model-acceptance", messages: [{ role: "user", content: "hi" }] });
          return 200;
        } catch (e) {
          return e.status ?? 0;
        }
      },
    };
  } catch {}
  const h = ctx.headers({ "content-type": "application/json" });
  const chat = (model, stream) => ctx.fetch(`${ctx.url}/v1/chat/completions`, { method: "POST", headers: h, body: JSON.stringify({ model, stream, temperature: 0, max_tokens: 40, messages: [{ role: "user", content: "Name three primary colors, comma separated." }] }) });
  return {
    kind: "plain HTTP",
    models: async () => ((await (await ctx.fetch(`${ctx.url}/v1/models`, { headers: h })).json()).data ?? []).map((m) => m.id),
    async stream(model) {
      const t0 = performance.now();
      const r = await chat(model, true);
      let first = 0, text = "", chunks = 0, buf = "";
      for await (const part of r.body) {
        buf += Buffer.from(part).toString();
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:") || line === "data: [DONE]") continue;
          const d = JSON.parse(line.slice(5)).choices?.[0]?.delta?.content || "";
          if (d && !first) first = performance.now() - t0;
          text += d;
          chunks++;
        }
      }
      return { first, text, chunks, server: r.headers.get("x-maison-server") };
    },
    other: async () => (await chat("no-such-model-acceptance", false)).status,
  };
}

export default [
  {
    id: "gateway",
    title: "/v1: the loaded models listed, each streams an answer, an unknown model is refused",
    needs: async (ctx) => {
      try {
        return (await (await client(ctx)).models()).length ? undefined : "no model server has a model loaded (none exposed)";
      } catch (e) {
        return `the gateway did not answer: ${e.message}`;
      }
    },
    async run(ctx) {
      const c = await client(ctx);
      const models = await c.models();
      ctx.note(`${c.kind}; models: ${models.join(", ")}`);
      for (const m of models) {
        const s = await c.stream(m);
        ctx.check(`${m}: a streamed answer`, s.chunks > 1 && s.text.trim().length > 0, `${s.chunks} chunks, first token ${s.first.toFixed(0)} ms, via ${s.server}: ${JSON.stringify(s.text.trim().slice(0, 60))}`);
      }
      const st = await c.other();
      ctx.check("an unknown model is refused", st >= 400 && st < 500, `HTTP ${st}`);
    },
  },
];
