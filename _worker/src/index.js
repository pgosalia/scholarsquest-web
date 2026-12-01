// Scholar's Quest tutor assistant: a small Cloudflare Worker that sits between
// the static site (tutor.html) and the Claude API.
//
//   POST /api/login  { code }              -> { token, name, admin }
//   POST /api/chat   { messages, chatId } + Bearer -> streamed plain-text reply
//   GET  /api/worksheets/<id>  + Bearer   -> a PDF from the worksheet library
//   GET  /api/chats            + Bearer   -> the signed-in tutor's own saved chats
//   GET  /api/chats/<id>       + Bearer   -> one of their chats in full
//   DELETE /api/chats/<id>     + Bearer   -> hides it from their list (admins still see it)
//   GET  /api/admin/chats      + Bearer   -> every saved chat (admins only)
//   GET  /api/admin/chats/<id> + Bearer   -> one saved chat in full (admins only)
//
// Secrets (set with `wrangler secret put`, never committed):
//   ANTHROPIC_API_KEY  the Claude API key
//   TUTOR_CODES        JSON map of access code -> tutor name, e.g. {"k7p-ra9-mxe":"Kathni"}.
//                      An admin's entry is {"name":"Kathni","role":"admin"} instead.
//   SESSION_SECRET     long random string used to sign sign-in tokens
// Plain vars (wrangler.toml): ALLOWED_ORIGINS, comma-separated site origins;
//   DAILY_MESSAGES_PER_TUTOR, the most questions one tutor can ask per day;
//   CHAT_RETENTION_DAYS, how long saved chats are kept.
//
// Guardrails (bindings in wrangler.toml; each is skipped if its binding is missing):
//   LOGIN_LIMITER  sign-in attempts per IP address per minute (stops code guessing)
//   CHAT_LIMITER   questions per tutor per minute
//   USAGE          KV store counting each tutor's questions per day
//   FILE_LIMITER   worksheet downloads per tutor per minute
// Chat records: CHATS, a KV store holding every conversation (after redaction) so
//   admins can review them for compliance. Each admin view is logged.
// Worksheet library (optional): WORKSHEETS, an R2 bucket holding the PDFs and
//   catalog.json (see scripts/worksheets.mjs and src/library.js). Without it the
//   assistant simply writes every worksheet itself, as before.
// Every message is also scrubbed of email addresses, phone numbers and SSNs
// before it reaches Claude; see redact().

import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "./prompt.js";
import { FIND_WORKSHEETS_TOOL, getWorksheetFile, loadCatalog, searchWorksheets } from "./library.js";

const MODEL = "claude-sonnet-5-5";
const SESSION_HOURS = 12;
const MAX_TURNS = 40; // messages kept per conversation
const MAX_CHARS = 60_000; // total characters across a conversation
const MAX_MESSAGE_CHARS = 15_000; // one pasted message (about 6 pages)
const DEFAULT_DAILY_MESSAGES = 150;
const MAX_TOOL_ROUNDS = 3; // library searches per question
const DEFAULT_RETENTION_DAYS = 365;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Expose-Headers": "X-Redacted, Content-Disposition", Vary: "Origin" }
      : {};

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: allowed.includes(origin) ? 204 : 403,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/api/login") return await login(request, env, cors);
      if (request.method === "POST" && url.pathname === "/api/chat") return await chat(request, env, cors, ctx);
      if (request.method === "GET" && url.pathname === "/api/chats") return await myChats(request, env, cors);
      if ((request.method === "GET" || request.method === "DELETE") && url.pathname.startsWith("/api/chats/")) {
        return await myChat(request, env, cors, decodeURIComponent(url.pathname.slice("/api/chats/".length)));
      }
      if (request.method === "GET" && url.pathname === "/api/admin/chats") return await adminList(request, env, cors);
      if (request.method === "GET" && url.pathname.startsWith("/api/admin/chats/")) {
        return await adminChat(request, env, cors, decodeURIComponent(url.pathname.slice("/api/admin/chats/".length)));
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/worksheets/")) {
        return await worksheet(request, env, cors, decodeURIComponent(url.pathname.slice("/api/worksheets/".length)));
      }
      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      console.error(err);
      return json({ error: "Something went wrong. Please try again." }, 500, cors);
    }
  },
};

// ---------- Sign-in ----------

async function login(request, env, cors) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await allowed(env.LOGIN_LIMITER, "login:" + ip))) {
    return json({ error: "Too many sign-in attempts. Wait a minute and try again." }, 429, cors);
  }
  const body = await readJson(request);
  const code = typeof body?.code === "string" ? body.code.trim().toLowerCase() : "";
  const codes = tutorCodes(env);
  // Compare against every code so timing doesn't reveal near-misses.
  let who = null;
  for (const [known, tutor] of Object.entries(codes)) {
    if (await sameString(known, code)) who = tutor;
  }
  if (!code || !who) return json({ error: "That access code didn't work." }, 401, cors);

  const payload = { n: who.name, c: await codeTag(code), exp: Date.now() + SESSION_HOURS * 3600_000 };
  return json({ token: await sign(payload, env.SESSION_SECRET), name: who.name, admin: who.admin }, 200, cors);
}

// Returns { name, tag, admin } for the signed-in tutor, or null. A token stops working when
// it expires or when its code is removed from TUTOR_CODES (revoking that tutor). Admin
// rights are read from TUTOR_CODES on every request, so removing the role takes effect at once.
async function verify(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const [data, mac] = token.split(".");
  if (!data || !mac) return null;
  const expected = await hmac(data, env.SESSION_SECRET);
  if (!(await sameString(mac, expected))) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(data)));
  } catch {
    return null;
  }
  if (!payload || payload.exp < Date.now()) return null;
  for (const [known, who] of Object.entries(tutorCodes(env))) {
    if ((await codeTag(known)) === payload.c) return { name: payload.n, tag: payload.c, admin: who.admin };
  }
  return null;
}

// ---------- Chat ----------

async function chat(request, env, cors, ctx) {
  const session = await verify(request, env);
  if (!session) return json({ error: "Please sign in again." }, 401, cors);
  const tutor = session.name;

  const body = await readJson(request);
  const raw = cleanMessages(body?.messages);
  // The page sends an id per chat so each follow-up updates the same record.
  const chatId = typeof body?.chatId === "string" && /^[a-z0-9]{4,40}$/.test(body.chatId) ? body.chatId : newId();
  if (!raw) return json({ error: "That conversation couldn't be read. Start a new chat." }, 400, cors);
  if (raw[raw.length - 1].content.length > MAX_MESSAGE_CHARS) {
    return json({ error: "That message is too long. Try pasting a shorter section." }, 413, cors);
  }
  const chars = raw.reduce((n, m) => n + m.content.length, 0);
  if (raw.length > MAX_TURNS || chars > MAX_CHARS) {
    return json({ error: "This chat is getting long. Start a new chat to keep going." }, 413, cors);
  }

  if (!(await allowed(env.CHAT_LIMITER, "chat:" + session.tag))) {
    return json({ error: "That's a lot of questions in a minute. Wait a moment and try again." }, 429, cors);
  }
  if (!(await underDailyLimit(env, session.tag))) {
    return json({ error: "You've reached today's question limit. It resets at midnight UTC (7 PM Eastern)." }, 429, cors);
  }

  // Strip contact details from what the tutor typed before Claude sees it.
  let removed = 0;
  const messages = raw.map((m, i) => {
    if (m.role !== "user") return m;
    const r = redact(m.content);
    if (i === raw.length - 1) removed = r.count;
    return { role: m.role, content: r.text };
  });

  // ANTHROPIC_BASE_URL is only set by the tests, to point at a fake API.
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined });
  // The worksheet library is offered as a tool when the bucket is connected.
  const tools = env.WORKSHEETS ? [FIND_WORKSHEETS_TOOL] : undefined;
  const ask = (convo, lastRound) =>
    client.beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      // "low" is Anthropic's suggested starting point for content generation on
      // Sonnet 5.5: it thinks less before writing, which is most of the cost saving.
      output_config: { effort: "low" },
      // Prompt caching. The marker on the system prompt caches the tools and
      // instructions (shared by every tutor); this top-level marker also caches the
      // chat so far, so each follow-up question only pays full price for the new message.
      cache_control: { type: "ephemeral" },
      // If Claude declines a request on safety grounds, the API retries it on a
      // suitable fallback model inside the same call.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      ...(tools && { tools, tool_choice: lastRound ? { type: "none" } : { type: "auto" } }),
      system: [
        { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
        { type: "text", text: `The tutor you're helping is ${tutor}.` },
      ],
      messages: convo,
    });

  const encoder = new TextEncoder();
  const out = new ReadableStream({
    async start(controller) {
      let convo = messages;
      let wrote = ""; // what the tutor has seen so far, to space out text around searches
      const say = (text) => {
        controller.enqueue(encoder.encode(text));
        wrote += text;
      };
      try {
        for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
          const stream = ask(convo, round === MAX_TOOL_ROUNDS);
          let gap = wrote && !wrote.endsWith("\n\n") ? "\n\n" : "";
          for await (const event of stream) {
            if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
              say(gap + event.delta.text);
              gap = "";
            }
          }
          const final = await stream.finalMessage();
          // Token counts only (no content), visible in Cloudflare's Worker logs.
          const u = final.usage;
          console.log(JSON.stringify({ model: final.model, round, in: u.input_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens, out: u.output_tokens }));
          if (final.stop_reason === "tool_use") {
            const results = [];
            for (const block of final.content) {
              if (block.type !== "tool_use") continue;
              results.push({ type: "tool_result", tool_use_id: block.id, content: await runTool(env, block) });
            }
            convo = [...convo, { role: "assistant", content: final.content }, { role: "user", content: results }];
            continue;
          }
          if (final.stop_reason === "refusal") {
            say("\n\n_The assistant can't help with that request. Try rephrasing it._");
          } else if (final.stop_reason === "max_tokens") {
            say("\n\n_The reply was cut off because it got too long. Ask me to continue._");
          }
          break;
        }
      } catch (err) {
        console.error(err);
        const msg =
          err instanceof Anthropic.RateLimitError
            ? "The assistant is busy right now. Wait a minute and try again."
            : "The assistant hit an error. Please try again.";
        say(`\n\n_${msg}_`);
      } finally {
        controller.close();
        // Keep a record of the exchange as the tutor saw it (contact details already removed).
        const saving = saveChat(env, session, chatId, [...messages, { role: "assistant", content: wrote }]);
        if (ctx?.waitUntil) ctx.waitUntil(saving);
        else await saving;
      }
    },
  });

  return new Response(out, {
    headers: { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Redacted": String(removed) },
  });
}

async function runTool(env, block) {
  if (block.name !== FIND_WORKSHEETS_TOOL.name) return "Unknown tool.";
  try {
    const catalog = await loadCatalog(env);
    return searchWorksheets(catalog, block.input || {}).text;
  } catch (err) {
    console.error(err);
    return "The worksheet library is unavailable right now. Write the worksheet yourself instead.";
  }
}

// ---------- Chat records and the admin view ----------

// One KV entry per chat, keyed by the tutor's code tag so tutors can't overwrite each
// other's chats. The list view reads only the metadata.
async function saveChat(env, session, chatId, messages) {
  if (!env.CHATS) return;
  try {
    const days = Number(env.CHAT_RETENTION_DAYS) || DEFAULT_RETENTION_DAYS;
    const firstQuestion = messages[0].content.replace(/\s+/g, " ").trim();
    const meta = {
      tutor: session.name,
      title: firstQuestion.length > 90 ? firstQuestion.slice(0, 89) + "…" : firstQuestion,
      updated: Date.now(),
      questions: Math.ceil(messages.length / 2),
    };
    const expires = Math.floor(Date.now() / 1000) + days * 86400;
    const record = { id: `${session.tag}:${chatId}`, chatId, ...meta, expires, messages };
    await env.CHATS.put(`chat:${session.tag}:${chatId}`, JSON.stringify(record), { metadata: meta, expiration: expires });
  } catch (err) {
    console.error("Couldn't save chat", err);
  }
}

// Every saved chat's metadata, newest first.
async function listChats(env) {
  const chats = [];
  let cursor;
  do {
    const page = await env.CHATS.list({ prefix: "chat:", cursor });
    for (const k of page.keys) if (k.metadata) chats.push({ id: k.name.slice(5), ...k.metadata });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && chats.length < 10000);
  return chats.sort((a, b) => b.updated - a.updated);
}

const CHAT_KEY = /^[\w-]{16}:[a-z0-9]{4,40}$/;

// A tutor's own chats, matched by name so they survive a change of access code.
// Deleting only hides a chat from the tutor; the record stays for admin review.
async function myChats(request, env, cors) {
  const session = await verify(request, env);
  if (!session) return json({ error: "Please sign in again." }, 401, cors);
  if (!env.CHATS) return json({ error: "Chat records aren't switched on yet." }, 503, cors);
  const seen = new Set();
  const chats = [];
  for (const c of await listChats(env)) {
    if (c.tutor !== session.name || c.hidden) continue;
    const chatId = c.id.split(":")[1];
    if (seen.has(chatId)) continue; // same chat continued under a newer code
    seen.add(chatId);
    chats.push({ id: c.id, chatId, title: c.title, updated: c.updated });
    if (chats.length >= 100) break;
  }
  return json({ chats }, 200, cors);
}

async function myChat(request, env, cors, id) {
  const session = await verify(request, env);
  if (!session) return json({ error: "Please sign in again." }, 401, cors);
  if (!env.CHATS) return json({ error: "Chat records aren't switched on yet." }, 503, cors);
  const record = CHAT_KEY.test(id) ? await env.CHATS.get("chat:" + id, "json") : null;
  if (!record || record.tutor !== session.name || record.hidden) return json({ error: "That chat wasn't found." }, 404, cors);
  if (request.method === "DELETE") {
    const { messages, id: _id, chatId, expires, ...meta } = record;
    meta.hidden = true;
    const keep = expires && expires > Date.now() / 1000 + 60 ? { expiration: expires } : { expirationTtl: 86400 };
    await env.CHATS.put("chat:" + id, JSON.stringify({ ...record, hidden: true, hiddenAt: Date.now() }), { metadata: meta, ...keep });
    console.log(JSON.stringify({ event: "tutor_deleted_chat", tutor: session.name, chat: id }));
    return json({ ok: true }, 200, cors);
  }
  return json({ id: record.id, chatId: record.chatId || id.split(":")[1], title: record.title, updated: record.updated, messages: record.messages }, 200, cors);
}

async function requireAdmin(request, env, cors) {
  const session = await verify(request, env);
  if (!session) return { error: json({ error: "Please sign in again." }, 401, cors) };
  if (!session.admin) return { error: json({ error: "Your access code doesn't include admin access." }, 403, cors) };
  if (!env.CHATS) return { error: json({ error: "Chat records aren't switched on yet." }, 503, cors) };
  return { session };
}

async function adminList(request, env, cors) {
  const { session, error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const chats = await listChats(env);
  console.log(JSON.stringify({ audit: "admin_list", admin: session.name, count: chats.length }));
  return json({ chats }, 200, cors);
}

async function adminChat(request, env, cors, id) {
  const { session, error } = await requireAdmin(request, env, cors);
  if (error) return error;
  if (!CHAT_KEY.test(id)) return json({ error: "That chat wasn't found." }, 404, cors);
  const record = await env.CHATS.get("chat:" + id, "json");
  if (!record) return json({ error: "That chat wasn't found." }, 404, cors);
  console.log(JSON.stringify({ audit: "admin_view", admin: session.name, tutor: record.tutor, chat: id }));
  return json(record, 200, cors);
}

// ---------- Worksheet library downloads ----------

async function worksheet(request, env, cors, id) {
  const session = await verify(request, env);
  if (!session) return json({ error: "Please sign in again." }, 401, cors);
  if (!env.WORKSHEETS || !/^[a-z0-9-]{1,120}$/.test(id)) return json({ error: "That worksheet isn't in the library." }, 404, cors);
  if (!(await allowed(env.FILE_LIMITER, "file:" + session.tag))) {
    return json({ error: "That's a lot of downloads in a minute. Wait a moment and try again." }, 429, cors);
  }
  const found = await getWorksheetFile(env, id);
  if (!found) return json({ error: "That worksheet isn't in the library." }, 404, cors);
  const name = found.w.title.replace(/[^\w\s-]+/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || id;
  return new Response(found.obj.body, {
    headers: {
      ...cors,
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${name}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}

// ---------- Guardrails ----------

async function allowed(limiter, key) {
  if (!limiter) return true;
  const { success } = await limiter.limit({ key });
  return success;
}

// Counts questions per tutor per UTC day in KV. Counts are approximate under
// heavy concurrent use, which is fine for a cost cap.
async function underDailyLimit(env, tag) {
  if (!env.USAGE) return true;
  const limit = Number(env.DAILY_MESSAGES_PER_TUTOR) || DEFAULT_DAILY_MESSAGES;
  const key = `day:${new Date().toISOString().slice(0, 10)}:${tag}`;
  const used = Number(await env.USAGE.get(key)) || 0;
  if (used >= limit) return false;
  await env.USAGE.put(key, String(used + 1), { expirationTtl: 2 * 86400 });
  return true;
}

// Replaces email addresses, US phone numbers and SSNs. Numbers need separators
// (555-123-4567, (555) 123 4567, 555.123.4567) so plain math answers are left alone.
const REDACTIONS = [
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email removed]"],
  [/(?<![\w-])\d{3}-\d{2}-\d{4}(?![\w-])/g, "[number removed]"],
  [/(?<![\w.-])(?:\+?1[ .-])?(?:\(\d{3}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w.-]*\d)/g, "[phone removed]"],
];
function redact(text) {
  let count = 0;
  for (const [re, label] of REDACTIONS) {
    text = text.replace(re, () => {
      count++;
      return label;
    });
  }
  return { text, count };
}

// Accepts only plain alternating user/assistant text turns, starting and ending with the user.
function cleanMessages(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = [];
  for (const [i, m] of raw.entries()) {
    const role = i % 2 === 0 ? "user" : "assistant";
    if (!m || m.role !== role || typeof m.content !== "string" || !m.content.trim()) return null;
    out.push({ role, content: m.content });
  }
  return out[out.length - 1].role === "user" ? out : null;
}

// ---------- Helpers ----------

// code -> { name, admin }. A value is either the tutor's name or { name, role: "admin" }.
function tutorCodes(env) {
  try {
    const parsed = JSON.parse(env.TUTOR_CODES || "{}");
    return Object.fromEntries(
      Object.entries(parsed).map(([k, v]) => [
        k.trim().toLowerCase(),
        v && typeof v === "object" ? { name: String(v.name || "Tutor"), admin: v.role === "admin" } : { name: String(v), admin: false },
      ]),
    );
  } catch {
    console.error("TUTOR_CODES is not valid JSON");
    return {};
  }
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlDecode = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hmac(data, secret) {
  if (!secret) throw new Error("SESSION_SECRET is not set");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}

async function sign(payload, secret) {
  const data = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${data}.${await hmac(data, secret)}`;
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function codeTag(code) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("sq-code:" + code));
  return b64url(digest).slice(0, 16);
}

// Constant-time comparison by hashing both sides first.
async function sameString(a, b) {
  const [x, y] = await Promise.all(
    [a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))),
  );
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export { cleanMessages, redact, sign, verify };
