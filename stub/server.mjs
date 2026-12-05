// Stub of the Generator: same HTTP contract as the R program, canned items, no LLM.
// Contract: POST /jobs -> 202 {jobId}; GET /jobs/:id; DELETE /jobs/:id (cancel, posts nothing);
// on completion POSTs a signed webhook (x-sc-timestamp, x-sc-signature = HMAC-SHA256(secret, `${ts}.${body}`)).
// Safety rules (same as the R program): result addresses only on allowed hosts, request size cap, queue cap,
// at most `maxConcurrent` jobs at once, keys never logged.
// Test hooks: an apiKey starting with "FAIL" makes the job fail; one starting with "HOLD-" holds its slot until cancelled.
import http from "node:http";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export function startStub({ port = 0, secret, webhookSecret, delayMs = 1500, allowedHosts = [], maxConcurrent = 2, maxQueue = 20, maxBodyBytes = 200_000 } = {}) {
  const jobs = new Map(); // id -> {status, spec, timer, created}

  const sameSecret = (given) => {
    const a = Buffer.from(String(given ?? "")), b = Buffer.from(secret ?? "");
    return a.length === b.length && timingSafeEqual(a, b);
  };

  async function post(url, payload) {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", webhookSecret).update(`${ts}.${body}`).digest("hex");
    try {
      await fetch(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", "x-sc-timestamp": ts, "x-sc-signature": sig }, body });
    } catch {
      console.error("stub webhook delivery failed");
    }
  }

  const running = () => [...jobs.values()].filter((j) => j.status === "running").length;
  const queued = () => [...jobs.values()].filter((j) => j.status === "queued");

  function pump() {
    for (const [id, job] of jobs) {
      if (running() >= maxConcurrent) return;
      if (job.status !== "queued") continue;
      job.status = "running";
      if (String(job.spec.apiKey).startsWith("HOLD-")) continue; // holds the slot until cancelled
      job.timer = setTimeout(async () => {
        if (job.status !== "running") return;
        const spec = job.spec;
        job.spec = { ...spec, apiKey: undefined }; // drop the key as soon as the job ends
        if (String(spec.apiKey).startsWith("FAIL")) {
          job.status = "failed"; pump();
          return post(spec.webhookUrl, { runId: spec.runId, jobId: id, status: "failed", error: "The provider rejected the API key." });
        }
        const items = spec.aspects.flatMap((a) => Array.from({ length: spec.itemsPerAspect }, (_, i) => ({ aspect: a.name.toLowerCase(), text: `Sample item ${i + 1} about ${a.name}.` })));
        job.status = "completed"; pump();
        await post(spec.webhookUrl, { runId: spec.runId, jobId: id, status: "completed", items });
      }, delayMs);
    }
  }

  function allowedWebhook(u) {
    try {
      const url = new URL(u);
      return (url.protocol === "https:" || url.protocol === "http:") && allowedHosts.includes(url.hostname);
    } catch { return false; }
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (!sameSecret(req.headers["x-service-secret"])) return send(401, { error: "unauthorized" });
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/health") return send(200, { status: "ok" });
    if (req.method === "POST" && url.pathname === "/jobs") {
      let raw = "", size = 0;
      for await (const c of req) { size += c.length; if (size > maxBodyBytes) { req.resume(); return send(413, { error: "Request too large" }); } raw += c; }
      let spec; try { spec = JSON.parse(raw); } catch { return send(400, { error: "bad json" }); }
      if (!Array.isArray(spec.aspects) || spec.aspects.length < 2) return send(400, { error: "At least two aspects are required" });
      if (!allowedWebhook(spec.webhookUrl)) return send(400, { error: "Result address is not allowed" });
      if (queued().length >= maxQueue && running() >= maxConcurrent) return send(429, { error: "The generator is busy. Please try again shortly." });
      const jobId = randomUUID();
      jobs.set(jobId, { status: "queued", spec, timer: null, created: Date.now() });
      pump();
      return send(202, { jobId });
    }
    const m = url.pathname.match(/^\/jobs\/([\w-]+)$/);
    if (m) {
      const job = jobs.get(m[1]);
      if (!job) return send(404, { error: "not found" });
      if (req.method === "GET") return send(200, { status: job.status });
      if (req.method === "DELETE") {
        if (job.status === "queued" || job.status === "running") { clearTimeout(job.timer); job.status = "cancelled"; job.spec = { ...job.spec, apiKey: undefined }; pump(); }
        return send(200, { status: job.status });
      }
    }
    send(404, { error: "not found" });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { port } = await startStub({
    port: Number(process.env.PORT ?? 8010),
    secret: process.env.GENERATOR_SECRET ?? "dev-secret",
    webhookSecret: process.env.WEBHOOK_SECRET ?? "dev-webhook-secret",
    delayMs: Number(process.env.STUB_DELAY_MS ?? 4000),
    allowedHosts: (process.env.WEBHOOK_ALLOWED_HOSTS ?? "localhost,127.0.0.1").split(",").map((s) => s.trim()).filter(Boolean),
    maxConcurrent: Number(process.env.MAX_CONCURRENT ?? 2),
    maxQueue: Number(process.env.MAX_QUEUE ?? 20),
    maxBodyBytes: Number(process.env.MAX_BODY_BYTES ?? 200_000),
  });
  console.log(`generator stub listening on :${port}`);
}
