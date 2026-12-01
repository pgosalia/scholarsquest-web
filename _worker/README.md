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

## Worksheet library

Scholar's Quest's own PDF worksheets live in a private Cloudflare R2 bucket.
When a tutor asks for a worksheet, the assistant searches the library first and
links the best one to three sheets; clicking a link opens the PDF (only for
signed-in tutors). If nothing fits, it writes a worksheet as before.

### One-time setup

R2 needs a payment method on the Cloudflare account, even though this fits in
the free tier (10 GB of storage; every grade together is likely 3-4 GB).
Then, in `_worker/`:

```sh
npm install
npx wrangler r2 bucket create scholarsquest-worksheets
```

### Adding worksheets (first time, and for every new grade)

Put each grade in its own folder named like `Kindergarten`, `1st Grade` …
`12th Grade`, with `Math` (or `Maths`) and `English` folders inside, then units
and topics as sub-folders. Extra nesting such as `5th Grade/5th Grade/...` is fine.
Then run, from `_worker/`:

```sh
npm run worksheets -- "C:\Users\Parsh\Desktop\Websites - Design\Scholars Quest\Worksheets"
```

It reads every PDF (title, page count and the directions on page 1), writes
`worksheets/catalog.json`, uploads new or changed PDFs and then the catalog.
The first run takes about 10-15 minutes; later runs skip files already uploaded.
New worksheets show up in the assistant within 5 minutes, without a redeploy.
Point it at the whole `Worksheets` folder or at one grade; either way, each
file keeps its id, so links in old chats keep working.

- Grade comes from the sheet itself ("Grade 5 - Fractions") when it says one,
  otherwise from the folder. The script prints a note whenever the two differ.
- Run with `--catalog-only` to check the catalog without uploading anything.
- Removing a PDF from the folder and re-running drops it from the catalog (the
  file stays in the bucket but can no longer be opened).
- Commit `worksheets/catalog.json` if you want a record of what's in the library.

The first deploy after creating the bucket (`npx wrangler deploy`) connects it
to the Worker. Search tuning (synonyms, scoring) is in `src/library.js`.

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

### Admins

An admin can read every tutor's chats at `scholars.quest/admin.html` (for
compliance and monitoring). Make someone an admin by writing their entry as an
object with `"role": "admin"`:

```json
{"k7p-ra9-mxe": {"name": "Kathni", "role": "admin"}, "t4w-zq2-hbn": "Sam"}
```

Admins sign in on the tutor page as usual and get an **Admin** button. Changing
an entry back to a plain name removes admin access on the next request.

## Costs and limits

- Cloudflare Workers' free plan covers 100,000 requests a day.
- Claude usage is billed to the API key. The Worker uses Claude Sonnet 5.5
  (`MODEL` in `src/index.js`; `claude-opus-5-5` is more capable at twice the
  price, `claude-haiku-5-5` much cheaper but weaker on hard math). A typical
  worksheet costs about 3-4 cents; set a spend limit in the Claude Console to cap it.
- Prompt caching is on: the instructions and the chat so far are cached for 5
  minutes, so follow-up questions in the same chat cost much less. Each request
  logs its token counts (no content) to the Worker's logs in the Cloudflare
  dashboard, so you can see cache hits (`cache_read`).
- Each conversation is capped at 40 messages / 60,000 characters, after which
  the page asks the tutor to start a new chat.
- Every chat is saved in the `CHATS` KV store (after redaction) for admin review,
  and deleted automatically after `CHAT_RETENTION_DAYS` (365 by default, in
  `wrangler.toml`). KV's free plan allows 1,000 writes a day, about 1,000 questions.
- A library search adds one extra round trip to Claude, so a question that finds
  a library worksheet costs roughly the same as before, and much less than
  writing a new worksheet.

## Guardrails

- **Sign-in:** at most 10 attempts per minute from one IP address, so codes can't be guessed.
- **Worksheet files:** only signed-in tutors can open them, at most 30 a minute each.
- **Cost:** each tutor can ask at most 12 questions a minute and 150 a day
  (`DAILY_MESSAGES_PER_TUTOR` in `wrangler.toml`; resets at midnight UTC). Keep a
  monthly spend limit in the Claude Console as the final backstop.
- **Size:** one message can be up to 15,000 characters; a whole chat up to 40 messages / 60,000 characters.
- **Privacy:** email addresses, US phone numbers and SSNs are replaced with
  "[email removed]" / "[phone removed]" before Claude sees them, and the page tells the tutor.
  Chats are kept for admin review (see Admins). Tutors see their own chats in "Previous
  chats" on any device; deleting one only hides it from them, and the admin page marks it
  "deleted by tutor". The page tells tutors chats are kept.
- **Admin audit:** every time an admin opens the chat list or a chat, the Worker logs
  who did it (`"audit"` lines in the Worker's logs in the Cloudflare dashboard).
- **Content** (`src/prompt.js`): K-12-appropriate material only, no writing students'
  graded work, ignores instructions hidden in pasted text, safeguarding guidance if a
  student may be at risk, stays on tutoring. If Claude declines on safety grounds, the
  request is retried on a fallback model; if that declines too, the tutor sees a short notice.

The rate limits and the KV stores are created automatically by `npx wrangler deploy`.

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
