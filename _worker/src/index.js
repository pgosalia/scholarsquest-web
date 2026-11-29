// Scholar's Quest tutor assistant: a small Cloudflare Worker that sits between
// the static site (tutor.html) and the Claude API.
//
//   POST /api/login  { code }              -> { token, name }   (tutor signs in)
//   POST /api/chat   { messages } + Bearer -> streamed plain-text reply
//
// Secrets (set with `wrangler secret put`, never committed):
//   ANTHROPIC_API_KEY  the Claude API key
//   TUTOR_CODES        JSON map of access code -> tutor name, e.g. {"k7p-ra9-mxe":"Kathni"}
//   SESSION_SECRET     long random string used to sign sign-in tokens
// Plain vars (wrangler.toml): ALLOWED_ORIGINS, comma-separated site origins.

import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "./prompt.js";

const MODEL = "claude-opus-5-5";
const SESSION_HOURS = 12;
const MAX_TURNS = 40; // messages kept per conversation
const MAX_CHARS = 60_000; // total characters across a conversation

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
      : {};

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: allowed.includes(origin) ? 204 : 403,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/api/login") return await login(request, env, cors);
      if (request.method === "POST" && url.pathname === "/api/chat") return await chat(request, env, cors);
      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      console.error(err);
      return json({ error: "Something went wrong. Please try again." }, 500, cors);
    }
  },
};

// ---------- Sign-in ----------

async function login(request, env, cors) {
  const body = await readJson(request);
  const code = typeof body?.code === "string" ? body.code.trim().toLowerCase() : "";
  const codes = tutorCodes(env);
  // Compare against every code so timing doesn't reveal near-misses.
  let name = null;
  for (const [known, tutor] of Object.entries(codes)) {
    if (await sameString(known, code)) name = tutor;
  }
  if (!code || !name) return json({ error: "That access code didn't work." }, 401, cors);

  const payload = { n: name, c: await codeTag(code), exp: Date.now() + SESSION_HOURS * 3600_000 };
  return json({ token: await sign(payload, env.SESSION_SECRET), name }, 200, cors);
}

// Returns the signed-in tutor's name, or null. A token stops working when it
// expires or when its code is removed from TUTOR_CODES (revoking that tutor).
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
  for (const known of Object.keys(tutorCodes(env))) {
    if ((await codeTag(known)) === payload.c) return payload.n;
  }
  return null;
}

// ---------- Chat ----------

async function chat(request, env, cors) {
  const tutor = await verify(request, env);
  if (!tutor) return json({ error: "Please sign in again." }, 401, cors);

  const body = await readJson(request);
  const messages = cleanMessages(body?.messages);
  if (!messages) return json({ error: "That conversation couldn't be read. Start a new chat." }, 400, cors);
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  if (messages.length > MAX_TURNS || chars > MAX_CHARS) {
    return json({ error: "This chat is getting long. Start a new chat to keep going." }, 413, cors);
  }

  // ANTHROPIC_BASE_URL is only set by the tests, to point at a fake API.
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL || undefined });
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: "medium" },
    // If Claude declines a request on safety grounds, the API retries it on a
    // suitable fallback model inside the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
      { type: "text", text: `The tutor you're helping is ${tutor}.` },
    ],
    messages,
  });

  const encoder = new TextEncoder();
  const out = new ReadableStream({
    async start(controller) {
      try {
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            controller.enqueue(encoder.encode(event.delta.text));
          }
        }
        const final = await stream.finalMessage();
        if (final.stop_reason === "refusal") {
          controller.enqueue(encoder.encode("\n\n_The assistant can't help with that request. Try rephrasing it._"));
        } else if (final.stop_reason === "max_tokens") {
          controller.enqueue(encoder.encode("\n\n_The reply was cut off because it got too long. Ask me to continue._"));
        }
      } catch (err) {
        console.error(err);
        const msg =
          err instanceof Anthropic.RateLimitError
            ? "The assistant is busy right now. Wait a minute and try again."
            : "The assistant hit an error. Please try again.";
        controller.enqueue(encoder.encode(`\n\n_${msg}_`));
      } finally {
        controller.close();
      }
    },
  });

  return new Response(out, {
    headers: { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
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

function tutorCodes(env) {
  try {
    const parsed = JSON.parse(env.TUTOR_CODES || "{}");
    return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k.trim().toLowerCase(), String(v)]));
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

export { cleanMessages, sign, verify };
