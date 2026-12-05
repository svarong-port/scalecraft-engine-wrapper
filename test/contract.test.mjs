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
const received = [];
let hookUrl, hookServer;

test.before(async () => {
  if (!base) { stub = await startStub({ secret: SECRET, webhookSecret: WEBHOOK, delayMs: 400 }); base = `http://127.0.0.1:${stub.port}`; }
  hookServer = http.createServer(async (rq, rs) => {
    let raw = ""; for await (const c of rq) raw += c;
    received.push({ raw, headers: rq.headers });
    rs.writeHead(200); rs.end("ok");
  });
  await new Promise((r) => hookServer.listen(0, "127.0.0.1", r));
  hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
});
test.after(async () => { hookServer.close(); await stub?.close(); });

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
