// Runs the Worker's handler in Node against a fake Claude API. No real API calls.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import worker from "../src/index.js";
import { resetCatalogCache } from "../src/library.js";

let server, lastBody;
const env = {
  TUTOR_CODES: JSON.stringify({ "k7p-ra9-mxe": "Kathni" }),
  SESSION_SECRET: "test-secret-test-secret-test-secret",
  ANTHROPIC_API_KEY: "sk-test",
  ALLOWED_ORIGINS: "https://scholars.quest",
};

const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

const bodies = []; // every request the fake API received, newest last

// Text reply by default. When the library tool is offered and the tutor's last
// message mentions a worksheet, it first asks to search, like Claude would.
function fakeReply(body) {
  const last = body.messages[body.messages.length - 1];
  const wantsSearch = body.tools && typeof last.content === "string" && /worksheet/i.test(last.content);
  if (wantsSearch) {
    return {
      blocks: [
        { type: "text", text: "Checking the library." },
        { type: "tool_use", id: "toolu_1", name: "find_worksheets", input: { query: "adding fractions", grade: "5", subject: "Math" } },
      ],
      stop: "tool_use",
    };
  }
  if (Array.isArray(last.content)) {
    const found = last.content[0].content.match(/id: (\S+)/);
    return { blocks: [{ type: "text", text: found ? `Try [Adding Fractions](worksheet:${found[1]}).` : "Nothing fits." }], stop: "end_turn" };
  }
  return { blocks: [{ type: "text", text: "2 + 2 = 4", chunks: ["2 + 2 ", "= 4"] }], stop: "end_turn" };
}

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      lastBody = { headers: req.headers, json: JSON.parse(raw) };
      bodies.push(lastBody);
      const { blocks, stop } = fakeReply(lastBody.json);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const msg = { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } };
      res.write(sse("message_start", { message: msg }));
      blocks.forEach((b, index) => {
        if (b.type === "text") {
          res.write(sse("content_block_start", { index, content_block: { type: "text", text: "" } }));
          for (const text of b.chunks || [b.text]) res.write(sse("content_block_delta", { index, delta: { type: "text_delta", text } }));
        } else {
          res.write(sse("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } }));
          res.write(sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }));
        }
        res.write(sse("content_block_stop", { index }));
      });
      res.write(sse("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 4 } }));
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

// ---------- Worksheet library ----------

const catalog = {
  worksheets: [
    { id: "g5-adding-fractions-sheet1", grade: "5", subject: "Math", unit: "Fractions", topic: "Adding Fractions", title: "Adding Fractions", sheet: "Sheet 1 of 5 · Like Denominators", summary: "Add fractions with like denominators.", pages: 3, key: "grade-5/g5-adding-fractions-sheet1.pdf", source: "5th Grade/Maths/Fractions/Adding Fractions/AddingFractions_Sheet1.pdf" },
    { id: "g5-nouns-sheet1", grade: "5", subject: "English", unit: "Grammar", topic: "Nouns", title: "Intro to Nouns", sheet: "Sheet 1", summary: "Find the nouns.", pages: 2, key: "grade-5/g5-nouns-sheet1.pdf", source: "5th Grade/English/Grammar/Nouns/IntroToNouns_Sheet1.pdf" },
  ],
};
const fakeR2 = () => {
  const files = { "catalog.json": JSON.stringify(catalog), "grade-5/g5-adding-fractions-sheet1.pdf": "%PDF-1.7 fake" };
  return {
    async get(key) {
      if (!(key in files)) return null;
      const text = files[key];
      return { body: new Blob([text]).stream(), json: async () => JSON.parse(text) };
    },
  };
};
const get = (path, headers = {}) =>
  worker.fetch(new Request("https://w.example" + path, { headers: { Origin: "https://scholars.quest", ...headers } }), env);

test("without the library bucket, no tool is offered", async () => {
  const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
  const res = await post("/api/chat", { messages: [{ role: "user", content: "A worksheet on adding fractions" }] }, { Authorization: `Bearer ${token}` });
  await res.text();
  assert.equal(lastBody.json.tools, undefined);
});

test("chat searches the library and links the worksheet it found", async () => {
  resetCatalogCache();
  await withEnv({ WORKSHEETS: fakeR2() }, async () => {
    const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
    const before = bodies.length;
    const res = await post("/api/chat", { messages: [{ role: "user", content: "A 5th grade worksheet on adding fractions" }] }, { Authorization: `Bearer ${token}` });
    const text = await res.text();
    assert.equal(text, "Checking the library.\n\nTry [Adding Fractions](worksheet:g5-adding-fractions-sheet1).");
    const [first, second] = bodies.slice(before);
    assert.equal(first.json.tools[0].name, "find_worksheets");
    assert.deepEqual(first.json.tool_choice, { type: "auto" });
    const result = second.json.messages.at(-1).content[0];
    assert.equal(result.type, "tool_result");
    assert.match(result.content, /id: g5-adding-fractions-sheet1/);
    assert.doesNotMatch(result.content, /nouns/i);
  });
});

test("worksheet downloads need a signed-in tutor", async () => {
  resetCatalogCache();
  await withEnv({ WORKSHEETS: fakeR2() }, async () => {
    assert.equal((await get("/api/worksheets/g5-adding-fractions-sheet1")).status, 401);
    const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
    const auth = { Authorization: `Bearer ${token}` };
    const res = await get("/api/worksheets/g5-adding-fractions-sheet1", auth);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "application/pdf");
    assert.match(res.headers.get("Content-Disposition"), /Adding-Fractions\.pdf/);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://scholars.quest");
    assert.equal(await res.text(), "%PDF-1.7 fake");
    assert.equal((await get("/api/worksheets/g5-nouns-sheet1", auth)).status, 404); // in the catalog, file missing
    assert.equal((await get("/api/worksheets/not-a-sheet", auth)).status, 404);
    assert.equal((await get("/api/worksheets/..%2Fcatalog.json", auth)).status, 404);
  });
});

test("caps worksheet downloads per minute", async () => {
  resetCatalogCache();
  await withEnv({ WORKSHEETS: fakeR2(), FILE_LIMITER: fakeLimiter(1) }, async () => {
    const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
    const auth = { Authorization: `Bearer ${token}` };
    assert.equal((await get("/api/worksheets/g5-adding-fractions-sheet1", auth)).status, 200);
    assert.equal((await get("/api/worksheets/g5-adding-fractions-sheet1", auth)).status, 429);
  });
});

// ---------- Chat records and admins ----------

const fakeChatKV = () => {
  const m = new Map();
  return {
    m,
    async get(k, type) { const v = m.get(k)?.value ?? null; return v && type === "json" ? JSON.parse(v) : v; },
    async put(k, value, opts = {}) { m.set(k, { value, metadata: opts.metadata, expiration: opts.expiration ?? Date.now() / 1000 + opts.expirationTtl }); },
    async list({ prefix }) {
      return { keys: [...m].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })), list_complete: true };
    },
  };
};
const tick = () => new Promise((r) => setTimeout(r, 20));
const adminCodes = JSON.stringify({ "k7p-ra9-mxe": "Kathni", "adm-123-xyz": { name: "Parsh", role: "admin" } });

test("sign-in says whether the code is an admin's", async () => {
  await withEnv({ TUTOR_CODES: adminCodes }, async () => {
    assert.deepEqual(
      Object.keys(await (await post("/api/login", { code: "adm-123-xyz" })).json()).sort(),
      ["admin", "name", "token"],
    );
    assert.equal((await (await post("/api/login", { code: "adm-123-xyz" })).json()).admin, true);
    assert.equal((await (await post("/api/login", { code: "k7p-ra9-mxe" })).json()).admin, false);
  });
});

test("saves each chat, redacted, and follow-ups update the same record", async () => {
  const CHATS = fakeChatKV();
  await withEnv({ CHATS, TUTOR_CODES: adminCodes }, async () => {
    const { token } = await (await post("/api/login", { code: "k7p-ra9-mxe" })).json();
    const auth = { Authorization: `Bearer ${token}` };
    const first = [{ role: "user", content: "Email mom@example.com about 2+2" }];
    await (await post("/api/chat", { chatId: "abc123", messages: first }, auth)).text();
    await tick();
    const convo = [...first, { role: "assistant", content: "2 + 2 = 4" }, { role: "user", content: "And 3+3?" }];
    await (await post("/api/chat", { chatId: "abc123", messages: convo }, auth)).text();
    await tick();
    assert.equal(CHATS.m.size, 1);
    const [[key, entry]] = [...CHATS.m];
    assert.match(key, /^chat:[\w-]{16}:abc123$/);
    assert.ok(Math.abs(entry.expiration - (Date.now() / 1000 + 365 * 86400)) < 60);
    assert.equal(entry.metadata.tutor, "Kathni");
    assert.equal(entry.metadata.questions, 2);
    const record = JSON.parse(entry.value);
    assert.equal(record.messages.length, 4);
    assert.match(record.messages[0].content, /\[email removed\]/);
    assert.equal(record.messages[3].content, "2 + 2 = 4");
  });
});

test("only admins can list and read chats", async () => {
  const CHATS = fakeChatKV();
  await withEnv({ CHATS, TUTOR_CODES: adminCodes }, async () => {
    const tutor = { Authorization: `Bearer ${(await (await post("/api/login", { code: "k7p-ra9-mxe" })).json()).token}` };
    const admin = { Authorization: `Bearer ${(await (await post("/api/login", { code: "adm-123-xyz" })).json()).token}` };
    await (await post("/api/chat", { chatId: "zz99", messages: [{ role: "user", content: "Fractions please" }] }, tutor)).text();
    await tick();

    assert.equal((await get("/api/admin/chats")).status, 401);
    assert.equal((await get("/api/admin/chats", tutor)).status, 403);

    const list = await get("/api/admin/chats", admin);
    assert.equal(list.status, 200);
    const { chats } = await list.json();
    assert.equal(chats.length, 1);
    assert.equal(chats[0].tutor, "Kathni");
    assert.equal(chats[0].title, "Fractions please");

    const one = await get("/api/admin/chats/" + encodeURIComponent(chats[0].id), admin);
    assert.equal(one.status, 200);
    assert.equal((await one.json()).messages[1].content, "2 + 2 = 4");
    assert.equal((await get("/api/admin/chats/nope", admin)).status, 404);
    assert.equal((await get("/api/admin/chats/" + encodeURIComponent(chats[0].id), tutor)).status, 403);

    // Taking the role away works on the next request, without signing out.
    env.TUTOR_CODES = JSON.stringify({ "k7p-ra9-mxe": "Kathni", "adm-123-xyz": "Parsh" });
    assert.equal((await get("/api/admin/chats", admin)).status, 403);
  });
});

test("tutors see, open and delete only their own chats; admins still see deleted ones", async () => {
  const CHATS = fakeChatKV();
  const codes = JSON.stringify({ "k7p-ra9-mxe": "Kathni", "prn-456-abc": "Prerna", "adm-123-xyz": { name: "Parsh", role: "admin" } });
  await withEnv({ CHATS, TUTOR_CODES: codes }, async () => {
    const auth = async (code) => ({ Authorization: `Bearer ${(await (await post("/api/login", { code })).json()).token}` });
    const kathni = await auth("k7p-ra9-mxe"), prerna = await auth("prn-456-abc"), admin = await auth("adm-123-xyz");
    await (await post("/api/chat", { chatId: "kk11", messages: [{ role: "user", content: "Verbs worksheet" }] }, kathni)).text();
    await (await post("/api/chat", { chatId: "pp22", messages: [{ role: "user", content: "Essay feedback" }] }, prerna)).text();
    await tick();

    const mine = (await (await get("/api/chats", kathni)).json()).chats;
    assert.deepEqual(mine.map((c) => [c.chatId, c.title]), [["kk11", "Verbs worksheet"]]);
    const one = await (await get("/api/chats/" + encodeURIComponent(mine[0].id), kathni)).json();
    assert.equal(one.chatId, "kk11");
    assert.equal(one.messages.length, 2);

    const prernasId = (await (await get("/api/chats", prerna)).json()).chats[0].id;
    assert.equal((await get("/api/chats/" + encodeURIComponent(prernasId), kathni)).status, 404);

    const del = (id, h) => worker.fetch(new Request("https://w.example/api/chats/" + encodeURIComponent(id), { method: "DELETE", headers: { Origin: "https://scholars.quest", ...h } }), env);
    assert.equal((await del(prernasId, kathni)).status, 404); // can't touch someone else's
    assert.equal((await del(mine[0].id, kathni)).status, 200);
    assert.equal((await (await get("/api/chats", kathni)).json()).chats.length, 0);
    assert.equal((await get("/api/chats/" + encodeURIComponent(mine[0].id), kathni)).status, 404);

    const all = (await (await get("/api/admin/chats", admin)).json()).chats;
    assert.equal(all.length, 2);
    assert.equal(all.find((c) => c.tutor === "Kathni").hidden, true);
    assert.equal((await (await get("/api/admin/chats/" + encodeURIComponent(mine[0].id), admin)).json()).messages.length, 2);
  });
});
