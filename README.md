# Scholar's Quest — "Scholar's Quest" static site (v4)

Rebuilt as plain, dependency-free static HTML/CSS/JS from the latest Claude
Design canvas redesign (`Scholars Quest Site.dc.html`) — cream ground, teal/pink
brand pair, pill buttons with a sticker shadow, Montserrat / Nunito / IBM Plex
Mono. The `.dc.html` canvas file only renders inside the Design canvas editor
(it needs `window.React`/`window.ReactDOM` and the canvas runtime), so this
version reproduces the same look, copy and structure as flat pages that drop
straight into GitHub Pages. This replaces the earlier "Nocturne" dark-theme
build that previously lived at the repo root (removed in the "Delete v3" commit).

## What's here
- `index.html`, `faq.html`, `math.html`, `english.html`, `about.html`, `contact.html`, `demo.html`, `login.html`, `privacy-policy.html`
- `scheduling.html` — a redirect to `demo.html`, so the old live URL doesn't break for anyone who bookmarked it
- `css/style.css` — the cream "Scholar's Quest" theme; all colors/spacing/shadows are CSS variables at the top, copied from the design system's tokens
- `js/main.js` — mobile nav toggle, the testimonial carousel, the Math/English "tap a topic" definitions, footer year, and a client-side "success" state for the two placeholder forms
- `assets/logo-primary.png`, `assets/logo-white.png` — the real wordmark, used in the header and footer
- `404.html`, `robots.txt`, `sitemap.xml` — not-found page, crawler rules, and the page list for search engines (add new pages to the sitemap)
- `favicon.ico`, `apple-touch-icon.png`, `assets/favicon-32.png` — browser-tab and home-screen icons, cut from the cap-and-smiley mark in the logo
- `_build/` — the header/footer/head stitcher (see below). Underscore folders aren't published by GitHub Pages.

## Icons
The design references Lucide icons fetched live from a CDN inside the canvas
editor. To keep this build fully static and dependency-free, the icons here
are hand-drawn inline SVGs in the same visual language (2px stroke, rounded
caps/joins) rather than pixel-exact Lucide glyphs — the same kind of
close-match substitution already used for the fonts (see `tokens/fonts.css`
in the design bundle).

## Still needs your attention
- **Images**: the home, Math and English hero photos are real (`assets/hero-home.jpg`, `assets/hero-math.jpg`, `assets/hero-english.jpg`), and so is the About page founder portrait (`assets/founder-kathni-patel.jpg`, cropped 4:5 from the original).
- **Forms** (`contact.html`, `demo.html`) post with `fetch` (see `js/main.js`) to a Formspree endpoint set in each `<form action>`, and show the success message only if the request succeeds (otherwise an error with the email/phone). Both currently use the same endpoint; a hidden `_subject` field tells the emails apart, and `_gotcha` is a spam honeypot. Submissions are processed by Formspree, which the privacy policy discloses.
- **Login button** links to `login.html`, which explains the portal is in development. Point it at the real portal once that's live.
- **Tutor assistant** (`tutor.html`, `js/tutor.js`): an AI chat for tutors behind a per-tutor access code, linked as "Tutor login" from the footer and the login page. It needs the small Cloudflare Worker in `_worker/` to be deployed; until its address is set in `tutor.html`'s `data-api`, the page says the assistant isn't switched on yet. Setup steps are in `_worker/README.md`. The page is `noindex` and left out of the sitemap. Each reply has a **Download PDF** button that builds a handout in the browser (logo top right, Name/Date line and answer key on its own page for worksheets) using pdfmake 0.2.20, vendored in `js/vendor/` and loaded only on first use.
- **Home hero**: the "200+ students" chip was removed (the number already appears in the stats strip). The "Session notes" card remains and is labeled "Example". The "80%" stat carries a footnote ("Based on Scholar's Quest's own records. Individual results vary."). Make sure that wording matches the data you actually hold.

## Shared header, footer and head
The header, footer, `<head>` links (icons, fonts, stylesheet) and the `main.js` tag are the same on every page, so they live once in `_build/partials/` and are stitched into each page between `<!-- build:... -->` markers. To change the nav, footer text, fonts or icons:

```
# edit _build/partials/header.html (or footer.html, head.html, scripts.html)
node _build/build.mjs          # rewrites every page in place
node _build/build.mjs --check  # exits 1 if any page is out of date
```

Don't hand-edit anything between the markers; it is overwritten on the next build. The output is plain HTML, so GitHub Pages still needs no build step. When `css/style.css`, `js/main.js` or an image changes under the same filename, bump `VERSION` at the top of `_build/build.mjs` and rebuild, so browsers and Cloudflare fetch the new copy. (Hero image links in `index.html`, `faq.html`, `math.html`, `english.html` and `about.html` carry the same `?v=` by hand.)

## Local preview
```
python3 -m http.server 8000
```
then visit `http://localhost:8000`.
