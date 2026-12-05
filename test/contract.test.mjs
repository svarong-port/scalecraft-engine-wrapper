// Contract tests for the generator service. Run against the Node stub (default) or any running service:
//   SERVICE_URL=http://localhost:7860 GENERATOR_SECRET=... WEBHOOK_SECRET=... node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";
import { startStub } from "../stub/server.mjs";

const SECRET = process.env.GENERATOR_SECRET ?? "svc-secret";
const WEBHOOK = process.env.WEBHOOK_SECRET ?? "hook-secret";
let base = process.env.SERVICE_URL, stub;
const HOOK_HOST = process.env.CONTRACT_HOOK_HOST ?? "127.0.0.1"; // set when the service runs in a container that must reach this test
const received = [];
let hookUrl, hookServer;

const logs = [];
const realWrite = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
test.before(async () => {
  for (const k of ["out", "err"]) process[k === "out" ? "stdout" : "stderr"].write = (chunk, ...a) => { logs.push(String(chunk)); return realWrite[k](chunk, ...a); };
  if (!base) {
    stub = await startStub({ secret: SECRET, webhookSecret: WEBHOOK, delayMs: 400, allowedHosts: ["127.0.0.1"], maxConcurrent: 2, maxQueue: 2, maxBodyBytes: 20_000 });
    base = `http://127.0.0.1:${stub.port}`;
  }
  hookServer = http.createServer(async (rq, rs) => {
    let raw = ""; for await (const c of rq) raw += c;
    received.push({ raw, headers: rq.headers });
    rs.writeHead(200); rs.end("ok");
  });
  await new Promise((r) => hookServer.listen(0, process.env.CONTRACT_HOOK_HOST ? "0.0.0.0" : "127.0.0.1", r));
  hookUrl = `http://${HOOK_HOST}:${hookServer.address().port}/hook`;
});
test.after(async () => { process.stdout.write = realWrite.out; process.stderr.write = realWrite.err; hookServer.close(); await stub?.close(); });

const spec = (over = {}) => ({
  runId: "run-" + Math.random().toString(36).slice(2), provider: "openai", model: "gpt-4o", apiKey: "sk-test-123456789",
  constructName: "Burnout", domain: null, operationalDefinition: "def", audience: null, itemsPerAspect: 2, ratingScale: [],
  aspects: [{ name: "Exhaustion", definition: null, examples: ["I am drained."] }, { name: "Cynicism", definition: "Detached", examples: [] }],
  webhookUrl: hookUrl, ...over,
});
const call = (method, path, body, secret = SECRET) =>
  fetch(base + path, { method, headers: { "content-type": "application/json", "x-service-secret": secret }, body: body && JSON.stringify(body) });
const waitFor = async (fn, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error("timeout"); };

test("rejects calls without the shared secret", async () => {
  assert.equal((await call("GET", "/health", undefined, "wrong")).status, 401);
  assert.equal((await call("POST", "/jobs", spec(), "wrong")).status, 401);
});

test("rejects fewer than two aspects", async () => {
  const r = await call("POST", "/jobs", spec({ aspects: [{ name: "Only", definition: null, examples: [] }] }));
  assert.equal(r.status, 400);
});

test("runs a job and posts a correctly signed webhook with items", async () => {
  const s = spec();
  const r = await call("POST", "/jobs", s);
  assert.equal(r.status, 202);
  const { jobId } = await r.json();
  const hit = await waitFor(() => received.find((x) => JSON.parse(x.raw).runId === s.runId));
  const ts = hit.headers["x-sc-timestamp"];
  assert.equal(hit.headers["x-sc-signature"], createHmac("sha256", WEBHOOK).update(`${ts}.${hit.raw}`).digest("hex"));
  const p = JSON.parse(hit.raw);
  assert.equal(p.jobId, jobId);
  assert.equal(p.status, "completed");
  assert.ok(p.items.length >= 2);
  assert.ok(p.items.every((i) => typeof i.aspect === "string" && typeof i.text === "string"));
  assert.ok(!hit.raw.includes("sk-test-123456789"), "api key must never be echoed");
  assert.equal((await (await call("GET", `/jobs/${jobId}`)).json()).status, "completed");
});

test("cancel stops the job and no webhook is sent", async () => {
  const s = spec();
  const { jobId } = await (await call("POST", "/jobs", s)).json();
  const c = await call("DELETE", `/jobs/${jobId}`);
  assert.equal(c.status, 200);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(received.some((x) => JSON.parse(x.raw).runId === s.runId), false);
  assert.equal((await (await call("GET", `/jobs/${jobId}`)).json()).status, "cancelled");
});

test("unknown job id is 404", async () => {
  assert.equal((await call("GET", "/jobs/nope")).status, 404);
});

// ---- hardening -------------------------------------------------------------------------------
test("refuses a result address on a host that is not allowed", async () => {
  for (const bad of ["http://evil.example/hook", "http://169.254.169.254/latest", "file:///etc/passwd", "not a url"]) {
    const r = await call("POST", "/jobs", spec({ webhookUrl: bad }));
    assert.equal(r.status, 400, bad);
  }
});

test("refuses oversized requests", async () => {
  const r = await call("POST", "/jobs", spec({ operationalDefinition: "x".repeat(60_000) }));
  assert.equal(r.status, 413);
});

test("a long-running job holds a slot; extra jobs queue; beyond the queue cap is refused", { skip: process.env.SERVICE_URL && !process.env.CONTRACT_QUEUE_CAP }, async () => {
  const cap = Number(process.env.CONTRACT_QUEUE_CAP ?? 2), conc = Number(process.env.CONTRACT_CONCURRENCY ?? 2);
  const ids = [];
  for (let i = 0; i < conc + cap; i++) {
    const r = await call("POST", "/jobs", spec({ apiKey: "HOLD-slot-" + i }));
    assert.equal(r.status, 202, `job ${i}`);
    ids.push((await r.json()).jobId);
  }
  const over = await call("POST", "/jobs", spec());
  assert.equal(over.status, 429);
  assert.ok(["queued", "running"].includes((await (await call("GET", `/jobs/${ids[ids.length - 1]}`)).json()).status));
  for (const id of ids) await call("DELETE", `/jobs/${id}`);
});

test("never writes an API key to logs or responses", async () => {
  const KEY = "sk-never-log-this-ABCDEFGH-" + Math.random().toString(36).slice(2);
  const s = spec({ apiKey: KEY });
  const r = await call("POST", "/jobs", s);
  const text = await r.text();
  assert.ok(!text.includes(KEY));
  await waitFor(() => received.find((x) => JSON.parse(x.raw).runId === s.runId));
  assert.ok(!received.some((x) => x.raw.includes(KEY)));
  const f = spec({ apiKey: "FAIL-" + KEY });
  await call("POST", "/jobs", f);
  await waitFor(() => received.find((x) => JSON.parse(x.raw).runId === f.runId));
  assert.ok(!received.some((x) => x.raw.includes(KEY)));
  assert.ok(!logs.join("").includes(KEY), "key found in process output");
});
