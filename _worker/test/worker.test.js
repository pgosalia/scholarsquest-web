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
  assert.equal(lastBody.json.model, "claude-opus-5-5");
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

test("blocks preflight from other sites", async () => {
  const res = await worker.fetch(new Request("https://w.example/api/chat", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }), env);
  assert.equal(res.status, 403);
});
