# Tutor assistant backend (Cloudflare Worker)

`tutor.html` is the chat page tutors see. It can't talk to Claude directly,
because anything in a static page is public, including an API key. This small
Worker sits in between: it checks each tutor's access code, holds the Claude
API key, and streams Claude's replies back to the page.

It lives in `_worker/` so GitHub Pages doesn't publish it.

## One-time setup (about 15 minutes)

You need:
- A free Cloudflare account: https://dash.cloudflare.com/sign-up
- An Anthropic API key from https://platform.claude.com (Settings > API keys).
  Add a monthly spend limit there too.
- Node.js 20 or newer on your computer.

Then, in a terminal:

```sh
cd _worker
npm install
npx wrangler login                      # opens Cloudflare in your browser

npx wrangler secret put ANTHROPIC_API_KEY   # paste the key
npx wrangler secret put SESSION_SECRET      # paste any long random string, e.g. from: openssl rand -base64 32
npx wrangler secret put TUTOR_CODES         # paste the codes JSON (see below)

npx wrangler deploy
```

`deploy` prints the Worker's address, something like
`https://scholarsquest-tutor-assistant.<your-account>.workers.dev`.
Put that address in `tutor.html`:

```html
<main id="tutorApp" data-api="https://scholarsquest-tutor-assistant.<your-account>.workers.dev">
```

Commit and push, and the tutor login page goes live.

## Tutor access codes

`TUTOR_CODES` is a JSON object of code to tutor name:

```json
{"k7p-ra9-mxe": "Kathni", "t4w-zq2-hbn": "Sam"}
```

- Make codes long and random (for example three groups of three letters and
  digits). Codes are not case-sensitive.
- To add or remove a tutor, run `npx wrangler secret put TUTOR_CODES` again
  with the updated JSON. Removing a code signs that tutor out right away.
- Sign-ins last 12 hours, then the tutor enters their code again.

## Costs and limits

- Cloudflare Workers' free plan covers 100,000 requests a day.
- Claude usage is billed to the API key. The Worker uses Claude Opus 5.5
  (`MODEL` in `src/index.js`). A typical request costs a few cents; set a spend
  limit in the Claude Console to cap it.
- Each conversation is capped at 40 messages / 60,000 characters, after which
  the page asks the tutor to start a new chat.
- Nothing is stored: conversations live only in the tutor's browser tab.

## Changing the assistant

- What it does and how it answers: `src/prompt.js`.
- Which sites may call it: `ALLOWED_ORIGINS` in `wrangler.toml`.

## Testing

`npm test` runs the Worker against a fake Claude API (no key, no cost).
To try the whole thing locally, create `_worker/.dev.vars` (git-ignored):

```
ANTHROPIC_API_KEY=sk-ant-...
TUTOR_CODES={"test-code":"Test"}
SESSION_SECRET=any-long-string
ALLOWED_ORIGINS=http://localhost:8000
```

then run `npx wrangler dev` in `_worker/`, serve the site with
`python3 -m http.server 8000` from the repo root, and temporarily set
`data-api="http://localhost:8787"` in `tutor.html`.
