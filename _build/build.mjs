// Stitches the shared head links, header, footer and script tag into every page.
//
//   node _build/build.mjs          rewrite the pages in place
//   node _build/build.mjs --check  exit 1 if any page is out of date (writes nothing)
//
// Edit the files in _build/partials/, run the script, then commit the changed
// pages. The site stays plain static HTML, so GitHub Pages needs no build step.
// Bump VERSION whenever css/style.css, js/main.js or an image changes under the
// same filename, so browsers and Cloudflare fetch the new copy.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "15";
const here = dirname(fileURLToPath(import.meta.url));
const site = join(here, "..");
const check = process.argv.includes("--check");

// page file -> nav item to highlight (null = none) and URL prefix for links.
// 404.html can be served from any depth, so it uses root-absolute links.
const PAGES = {
  "index.html": { active: "index", root: "" },
  "math.html": { active: "math", root: "" },
  "english.html": { active: "english", root: "" },
  "about.html": { active: "about", root: "" },
  "team.html": { active: "team", root: "" },
  "contact.html": { active: "contact", root: "" },
  "faq.html": { active: "faq", root: "" },
  "demo.html": { active: null, root: "" },
  "login.html": { active: null, root: "" },
  "tutor.html": { active: null, root: "" },
  "admin.html": { active: null, root: "" },
  "privacy-policy.html": { active: null, root: "" },
  "404.html": { active: null, root: "/" },
};

const partial = (name) => readFileSync(join(here, "partials", name + ".html"), "utf8").replace(/\r?\n$/, "");

// name -> { partial, regex matching the pre-build markup (first run only) }
const REGIONS = {
  head: /<link rel="preconnect" href="https:\/\/fonts\.googleapis\.com">[\s\S]*?<link rel="stylesheet" href="\/?css\/style\.css[^"]*">/,
  header: /<header class="site-header">[\s\S]*?<\/header>/,
  footer: /<footer class="site-footer">[\s\S]*?<\/footer>/,
  scripts: /<script src="\/?js\/main\.js[^"]*"[^>]*><\/script>/,
};

let stale = 0;
for (const [file, { active, root }] of Object.entries(PAGES)) {
  const path = join(site, file);
  let html = readFileSync(path, "utf8");
  const eol = html.includes("\r\n") ? "\r\n" : "\n";
  html = html.replace(/\r\n/g, "\n");
  const original = html;

  for (const [name, raw] of Object.entries(REGIONS)) {
    let body = partial(name)
      .replaceAll("{{root}}", root)
      .replaceAll("{{v}}", VERSION)
      .replace(/\{\{a:(\w+)\}\}/g, (_, key) => (key === active ? ' class="active"' : ""));
    const block = `<!-- build:${name} -->\n${body}\n<!-- /build:${name} -->`;
    const open = `<!-- build:${name} -->`, close = `<!-- /build:${name} -->`;
    const i = html.indexOf(open), j = html.indexOf(close);
    if (i !== -1 && j > i) html = html.slice(0, i) + block + html.slice(j + close.length);
    else if (raw.test(html)) html = html.replace(raw, () => block);
    else throw new Error(`${file}: could not find the "${name}" region`);
  }

  if (html !== original) {
    stale++;
    if (check) console.log("out of date:", file);
    else { writeFileSync(path, html.replace(/\n/g, eol)); console.log("updated:   ", file); }
  }
}
if (check && stale) process.exit(1);
console.log(stale ? (check ? `${stale} page(s) out of date` : `${stale} page(s) rebuilt`) : "all pages up to date");
