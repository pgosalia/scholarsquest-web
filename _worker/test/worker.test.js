// Runs the Worker's handler in Node against a fake Claude API. No real API calls.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import worker from "../src/index.js";

let server, lastBody;
const env = {
  TUTOR_CODES: JSON.stringify({ "k7p-ra9-mxe": "Kathni" }),
  SESSION_SECRET: "test-secret-test-secret-test-secret",
  ANTHROPIC_API_KEY: "sk-test",
  ALLOWED_ORIGINS: "https://scholars.quest",
};

const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      lastBody = { headers: req.headers, json: JSON.parse(raw) };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const msg = { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } };
      res.write(sse("message_start", { message: msg }));
      res.write(sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
      res.write(sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "2 + 2 " } }));
      res.write(sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "= 4" } }));
      res.write(sse("content_block_stop", { index: 0 }));
      res.write(sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }));
      res.end(sse("message_stop", {}));
    });
  });
  await new Promise((r) => server.listen(0, r));
  env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const post = (path, body, headers = {}) =>
  worker.fetch(
    new Request("https://w.example" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://scholars.quest", ...headers },
      body: JSON.stringify(body),
    }),
    env,
  );

test("rejects a wrong access code", async () => {
  const res = await post("/api/login", { code: "nope" });
  assert.equal(res.status, 401);
});

test("signs in with a valid code (case and spaces ignored)", async () => {
  const res = await post("/api/login", { code: "  K7P-RA9-MXE " });
  assert.equal(res.status, 200);
  const { token, name } = await res.json();
  assert.equal(name, "Kathni");
  assert.ok(token.includes("."));
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://scholars.quest");
});

test("chat needs a valid token", async () => {
  const res = await post("/api/chat", { messages: [{ role: "user", content: "hi" }] }, { Authorization: "Bearer bad.token" });
  assert.equal(res.status, 401);
});

test("chat streams the reply and sends the right request", async () => {
  const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
  const res = await post("/api/chat", { messages: [{ role: "user", content: "What is 2+2?" }] }, { Authorization: `Bearer ${token}` });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "2 + 2 = 4");
  assert.equal(lastBody.json.model, "claude-sonnet-5-5");
  assert.deepEqual(lastBody.json.cache_control, { type: "ephemeral" });
  assert.deepEqual(lastBody.json.system[0].cache_control, { type: "ephemeral" });
  assert.equal(lastBody.json.fallbacks, "default");
  assert.match(lastBody.headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
  assert.match(lastBody.json.system[1].text, /Kathni/);
});

test("removing a tutor's code revokes their token", async () => {
  const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
  const saved = env.TUTOR_CODES;
  env.TUTOR_CODES = JSON.stringify({ "other-code": "Someone" });
  const res = await post("/api/chat", { messages: [{ role: "user", content: "hi" }] }, { Authorization: `Bearer ${token}` });
  env.TUTOR_CODES = saved;
  assert.equal(res.status, 401);
});

test("rejects malformed conversations", async () => {
  const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
  const res = await post("/api/chat", { messages: [{ role: "assistant", content: "hi" }] }, { Authorization: `Bearer ${token}` });
  assert.equal(res.status, 400);
});

// ---------- Guardrails ----------

const fakeLimiter = (limit) => {
  const counts = new Map();
  return { async limit({ key }) { const n = (counts.get(key) || 0) + 1; counts.set(key, n); return { success: n <= limit }; } };
};
const fakeKV = () => {
  const m = new Map();
  return { async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); } };
};
const withEnv = async (extra, fn) => {
  const saved = {};
  for (const k of Object.keys(extra)) { saved[k] = env[k]; env[k] = extra[k]; }
  try { await fn(); } finally { for (const k of Object.keys(extra)) env[k] = saved[k]; }
};

test("locks out repeated sign-in attempts from one IP", async () => {
  await withEnv({ LOGIN_LIMITER: fakeLimiter(3) }, async () => {
    const ip = { "CF-Connecting-IP": "203.0.113.9" };
    for (let i = 0; i < 3; i++) assert.equal((await post("/api/login", { code: "guess" + i }, ip)).status, 401);
    const blocked = await post("/api/login", { code: "k7p-ra9-mxe" }, ip);
    assert.equal(blocked.status, 429);
    assert.equal((await post("/api/login", { code: "k7p-ra9-mxe" }, { "CF-Connecting-IP": "198.51.100.1" })).status, 200);
  });
});

test("caps questions per minute and per day", async () => {
  const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
  const auth = { Authorization: `Bearer ${token}` };
  const ask = () => post("/api/chat", { messages: [{ role: "user", content: "hi" }] }, auth);
  await withEnv({ CHAT_LIMITER: fakeLimiter(2) }, async () => {
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 429);
  });
  await withEnv({ USAGE: fakeKV(), DAILY_MESSAGES_PER_TUTOR: "2" }, async () => {
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 200);
    const res = await ask();
    assert.equal(res.status, 429);
    assert.match((await res.json()).error, /today's question limit/);
  });
});

test("removes contact details before they reach Claude", async () => {
  const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
  const res = await post(
    "/api/chat",
    { messages: [{ role: "user", content: "Draft a note to jane.doe@gmail.com, cell 609-555-0142. Score went 520 -> 610." }] },
    { Authorization: `Bearer ${token}` },
  );
  await res.text();
  assert.equal(res.headers.get("X-Redacted"), "2");
  const sent = lastBody.json.messages[0].content;
  assert.doesNotMatch(sent, /jane|609-555/);
  assert.match(sent, /\[email removed\].*\[phone removed\].*520 -> 610/);
});

test("rejects one oversized message", async () => {
  const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
  const res = await post("/api/chat", { messages: [{ role: "user", content: "x".repeat(15_001) }] }, { Authorization: `Bearer ${token}` });
  assert.equal(res.status, 413);
});

test("blocks preflight from other sites", async () => {
  const res = await worker.fetch(new Request("https://w.example/api/chat", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }), env);
  assert.equal(res.status, 403);
});
