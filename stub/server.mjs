// Stub of the generator service: same HTTP contract as the R service, canned items, no LLM.
// Contract: POST /jobs -> 202 {jobId}; GET /jobs/:id; DELETE /jobs/:id (cancel, posts nothing);
// on completion POSTs a signed webhook (x-sc-timestamp, x-sc-signature = HMAC-SHA256(secret, `${ts}.${body}`)).
import http from "node:http";
import { createHmac, randomUUID } from "node:crypto";

export function startStub({ port = 0, secret, webhookSecret, delayMs = 1500 } = {}) {
  const jobs = new Map();

  async function post(url, payload) {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", webhookSecret).update(`${ts}.${body}`).digest("hex");
    try {
      await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-sc-timestamp": ts, "x-sc-signature": sig }, body });
    } catch (e) {
      console.error("stub webhook failed", e.message);
    }
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.headers["x-service-secret"] !== secret) return send(401, { error: "unauthorized" });
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/health") return send(200, { status: "ok" });
    if (req.method === "POST" && url.pathname === "/jobs") {
      let raw = ""; for await (const c of req) raw += c;
      let spec; try { spec = JSON.parse(raw); } catch { return send(400, { error: "bad json" }); }
      if (!Array.isArray(spec.aspects) || spec.aspects.length < 2) return send(400, { error: "At least two aspects are required" });
      const jobId = randomUUID();
      const job = { status: "running", timer: null };
      jobs.set(jobId, job);
      job.timer = setTimeout(async () => {
        if (job.status !== "running") return;
        if (String(spec.apiKey).startsWith("FAIL")) {
          job.status = "failed";
          return post(spec.webhookUrl, { runId: spec.runId, jobId, status: "failed", error: "The provider rejected the API key." });
        }
        const items = spec.aspects.flatMap((a) => Array.from({ length: spec.itemsPerAspect }, (_, i) => ({ aspect: a.name.toLowerCase(), text: `Sample item ${i + 1} about ${a.name}.` })));
        job.status = "completed";
        await post(spec.webhookUrl, { runId: spec.runId, jobId, status: "completed", items });
      }, delayMs);
      return send(202, { jobId });
    }
    const m = url.pathname.match(/^\/jobs\/([\w-]+)$/);
    if (m) {
      const job = jobs.get(m[1]);
      if (!job) return send(404, { error: "not found" });
      if (req.method === "GET") return send(200, { status: job.status });
      if (req.method === "DELETE") { clearTimeout(job.timer); job.status = "cancelled"; return send(200, { status: "cancelled" }); }
    }
    send(404, { error: "not found" });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { port } = await startStub({
    port: Number(process.env.PORT ?? 8010),
    secret: process.env.GENERATOR_SECRET ?? "dev-secret",
    webhookSecret: process.env.WEBHOOK_SECRET ?? "dev-webhook-secret",
    delayMs: Number(process.env.STUB_DELAY_MS ?? 4000),
  });
  console.log(`generator stub listening on :${port}`);
}
