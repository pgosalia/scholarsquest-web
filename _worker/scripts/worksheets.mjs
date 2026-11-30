// Adds a folder of worksheet PDFs to the tutor assistant's private library.
//
//   npm run worksheets -- "<folder>"                 catalog + upload to R2
//   npm run worksheets -- "<folder>" --catalog-only  catalog only (no Cloudflare needed)
//
// <folder> can be one grade ("...\Worksheets\6th Grade") or several
// ("...\Worksheets"). Expected layout, at any depth below the grade folder:
//
//   <N>th Grade | Kindergarten / Math(s) | English / <Unit> / [<Topic> /] file.pdf
//
// For each PDF it reads the title, page count and the intro/directions from
// page 1, then writes worksheets/catalog.json (committed, so changes show up in
// review) and uploads new or changed PDFs plus the catalog to the R2 bucket.
// Re-running is safe: unchanged files are skipped, and each file keeps its id.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // _worker/
const CATALOG = path.join(ROOT, "worksheets", "catalog.json");
const UPLOADED = path.join(ROOT, "worksheets", ".uploaded.json"); // local record of what's in R2 (git-ignored)
const BUCKET = "scholarsquest-worksheets"; // must match bucket_name in wrangler.toml
const PARALLEL_UPLOADS = 4;

// Folder names that need a nicer label. Anything else is used as written.
const RENAME = {
  "verb 2": "Verbs",
  grammer: "Grammar",
  punctuations: "Punctuation",
  "multi-digit divison": "Multi-Digit Division",
  "advanced_writing_worksheets": "Advanced Writing",
  "reading cvc words & simple sentences": "Early Reading (CVC Words)",
};

const args = process.argv.slice(2);
const catalogOnly = args.includes("--catalog-only");
const folder = args.find((a) => !a.startsWith("--"));
if (!folder || !fs.existsSync(folder)) {
  console.error('Usage: npm run worksheets -- "<folder of worksheet PDFs>" [--catalog-only]');
  process.exit(1);
}

// ---------- Reading the folder ----------

function gradeOf(text) {
  const t = String(text).toLowerCase();
  if (/\b(kindergarten|kinder)\b|^k$|^grade k$/.test(t.trim())) return "K";
  const m = t.match(/\bgrade\s*(\d{1,2})\b/) || t.match(/\b(\d{1,2})(?:st|nd|rd|th)\s*grade\b/);
  return m && Number(m[1]) >= 1 && Number(m[1]) <= 12 ? String(Number(m[1])) : null;
}
const subjectOf = (seg) =>
  /^maths?$|^mathematics$/i.test(seg) ? "Math" : /^(english|ela|language arts)$/i.test(seg) ? "English" : null;
const label = (seg) => RENAME[seg.toLowerCase()] || seg.replace(/_/g, " ").replace(/\s+/g, " ").trim();
const slug = (s) =>
  s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.pdf$/i.test(e.name)) out.push(p);
  }
  return out;
}

// Undo letter-spaced headings ("S H E E T  1  O F  5") and tidy whitespace.
function tidy(s) {
  return s
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/\b(?:[A-Z0-9]{1,2} {1,3}){3,}[A-Z0-9]{1,2}\b/g, (m) => m.replace(/ {2,}/g, "\u0000").replace(/ /g, "").replace(/\u0000/g, " "))
    .replace(/[ \t]+/g, " ")
    .replace(/\s+([.,;:!?)])/g, "$1")
    .replace(/\(\s+/g, "(")
    .trim();
}

async function readPdf(file) {
  const data = new Uint8Array(fs.readFileSync(file));
  const doc = await getDocument({ data, verbosity: 0, isEvalSupported: false }).promise;
  const { info } = await doc.getMetadata().catch(() => ({ info: {} }));
  const page = await doc.getPage(1);
  let text = "";
  for (const it of (await page.getTextContent()).items) text += it.str + (it.hasEOL ? "\n" : " ");
  const pages = doc.numPages;
  await doc.destroy();
  const lines = text.split("\n").map(tidy).filter(Boolean);
  return { title: (info?.Title || "").trim(), pages, lines };
}

function describe(file, rel, pdf) {
  const segs = rel.split(/[\\/]/);
  const name = segs.pop();
  let si = segs.findIndex((s) => subjectOf(s));
  if (si === -1) return { problem: "no Math or English folder in its path" };
  while (subjectOf(segs[si + 1] || "")) si++; // "Maths/Maths/..." counts once
  const folderGrade = segs.map(gradeOf).filter(Boolean).pop();
  const printedGrade = gradeOf(pdf.lines[0] || "");
  const grade = printedGrade || folderGrade;
  if (!grade) return { problem: "no grade folder in its path" };
  const subject = subjectOf(segs[si]);
  const unit = label(segs[si + 1] || subject);
  const topic = label(segs[segs.length - 1] === segs[si] ? unit : segs[segs.length - 1]);

  // Title: the PDF's own title, minus the "Scholar's Quest – " prefix some have.
  let title = pdf.title.replace(/^scholar.?s quest\s*[–—-]\s*/i, "").trim();
  if (!title || /^untitled|^microsoft|\.(pdf|html?|docx?)$/i.test(title)) title = label(name.replace(/\.pdf$/i, "").replace(/([a-z])([A-Z])/g, "$1 $2"));

  // "SHEET 1 OF 5 — LIKE DENOMINATORS" if the sheet has one, else "Sheet 3" from the file name.
  const sheetLine = pdf.lines.find((l) => /\b(sheet|worksheet)\s*\d+\s*of\s*\d+/i.test(l));
  let sheet = "";
  if (sheetLine) {
    const m = sheetLine.match(/(?:work)?sheet\s*(\d+)\s*of\s*(\d+)\s*(?:[-–—·•:]\s*(.+))?/i);
    // Skip a subtitle whose letter-spacing couldn't be undone cleanly (words run together).
    sheet = `Sheet ${m[1]} of ${m[2]}` + (m[3] && !/[a-z]{15,}/i.test(m[3]) ? ` · ${titleCase(m[3])}` : "");
  } else {
    const m = name.match(/(?:sheet|_w|^ws)\s*0*(\d+)/i);
    if (m) sheet = `Sheet ${m[1]}`;
  }

  // Summary: the intro and directions between the title and the Name/Date line.
  const start = Math.max(1, pdf.lines.findIndex((l, i) => i > 0 && !/sheet\s*\d+\s*of/i.test(l)) + 1);
  const end = pdf.lines.findIndex((l) => /^name\b|\bname:|^date\b/i.test(l));
  let summary = pdf.lines
    .slice(start, end > start ? end : start + 4)
    .filter((l) => !/sheet\s*\d+\s*of\s*\d+/i.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (summary.length > 280) summary = summary.slice(0, 277).replace(/\s+\S*$/, "") + "…";

  // Generic file names ("ws_01.pdf") get the topic in their id.
  let base = slug(name.replace(/\.pdf$/i, ""));
  if (/^(ws|worksheet|sheet|w)-?\d+$/.test(base)) base = `${slug(topic)}-${base}`;
  return { grade, folderGrade, printedGrade, subject, unit, topic, title, sheet, summary, pages: pdf.pages, base };
}

function titleCase(s) {
  return s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\b(And|Of|The|To|In|On|For|A|An|With)\b/g, (w) => w.toLowerCase()).replace(/^./, (c) => c.toUpperCase());
}

// ---------- Main ----------

const catalog = fs.existsSync(CATALOG) ? JSON.parse(fs.readFileSync(CATALOG, "utf8")) : { worksheets: [] };
const bySource = new Map(catalog.worksheets.map((w) => [w.source, w]));
const usedIds = new Set(catalog.worksheets.map((w) => w.id));

const abs = path.resolve(folder);
const files = walk(abs).sort();
console.log(`Reading ${files.length} PDFs in ${abs} …`);

const problems = [];
const notes = [];
const seen = new Set();
const added = [];
for (const [n, file] of files.entries()) {
  // Source path from the first grade folder down, so it's the same whichever folder was given.
  const parts = file.split(/[\\/]/);
  const gi = parts.findIndex((s) => gradeOf(s));
  const rel = (gi === -1 ? path.relative(path.dirname(abs), file).split(/[\\/]/) : parts.slice(gi)).join("/");
  let pdf;
  try {
    pdf = await readPdf(file);
  } catch (err) {
    problems.push(`${rel}: couldn't read the PDF (${err.message})`);
    continue;
  }
  const d = describe(file, rel, pdf);
  if (d.problem) {
    problems.push(`${rel}: skipped, ${d.problem}`);
    continue;
  }
  if (d.printedGrade && d.folderGrade && d.printedGrade !== d.folderGrade) {
    notes.push(`${rel}: in a Grade ${d.folderGrade} folder but the sheet says Grade ${d.printedGrade}; listed as Grade ${d.printedGrade}`);
  }
  const bytes = fs.statSync(file).size;
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const prev = bySource.get(rel);
  let id = prev?.id;
  if (!id) {
    const stem = `g${d.grade.toLowerCase()}-${d.base}`;
    id = stem;
    if (usedIds.has(id)) id = `${stem}-${slug(rel.split("/").at(-2))}`;
    for (let i = 2; usedIds.has(id); i++) id = `${stem}-${i}`;
    usedIds.add(id);
  }
  const entry = {
    id,
    grade: d.grade,
    subject: d.subject,
    unit: d.unit,
    topic: d.topic,
    title: d.title,
    sheet: d.sheet,
    summary: d.summary,
    pages: d.pages,
    bytes,
    sha256,
    key: `grade-${d.grade.toLowerCase()}/${id}.pdf`,
    source: rel,
  };
  bySource.set(rel, entry);
  seen.add(rel);
  added.push({ entry, file });
  if ((n + 1) % 50 === 0) console.log(`  ${n + 1} / ${files.length}`);
}

// Drop entries whose file was removed from a folder that was just scanned.
const scannedRoots = new Set([...seen].map((s) => s.split("/")[0]));
const removed = [];
for (const [src, w] of bySource) {
  if (scannedRoots.has(src.split("/")[0]) && !seen.has(src)) {
    bySource.delete(src);
    removed.push(w);
  }
}

const order = { K: 0 };
const worksheets = [...bySource.values()].sort(
  (a, b) =>
    (order[a.grade] ?? Number(a.grade)) - (order[b.grade] ?? Number(b.grade)) ||
    a.subject.localeCompare(b.subject) ||
    a.source.localeCompare(b.source, "en", { numeric: true }),
);
fs.mkdirSync(path.dirname(CATALOG), { recursive: true });
fs.writeFileSync(CATALOG, JSON.stringify({ updated: new Date().toISOString().slice(0, 10), worksheets }, null, 1) + "\n");

const counts = {};
for (const w of worksheets) counts[`Grade ${w.grade} ${w.subject}`] = (counts[`Grade ${w.grade} ${w.subject}`] || 0) + 1;
console.log(`\nCatalog: ${worksheets.length} worksheets → ${path.relative(process.cwd(), CATALOG)}`);
for (const [k, v] of Object.entries(counts)) console.log(`  ${k}: ${v}`);
if (removed.length) console.log(`  Removed ${removed.length} that are no longer in the folder.`);
for (const n of notes) console.log("Note: " + n);
for (const p of problems) console.log("Problem: " + p);

if (catalogOnly) {
  console.log("\n--catalog-only: nothing uploaded.");
  process.exit(0);
}

// ---------- Upload ----------

const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
function r2Put(key, file, contentType) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [WRANGLER, "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--content-type", contentType, "--remote"], {
      cwd: ROOT,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split("\n").pop() || `wrangler exited ${code}`))));
  });
}

const uploaded = fs.existsSync(UPLOADED) ? JSON.parse(fs.readFileSync(UPLOADED, "utf8")) : {};
const todo = added.filter(({ entry }) => uploaded[entry.key] !== entry.sha256);
console.log(`\nUploading ${todo.length} PDFs to R2 bucket "${BUCKET}" (${added.length - todo.length} already there) …`);
let done = 0;
const failed = [];
async function worker() {
  while (todo.length) {
    const { entry, file } = todo.shift();
    try {
      await r2Put(entry.key, file, "application/pdf");
      uploaded[entry.key] = entry.sha256;
      fs.writeFileSync(UPLOADED, JSON.stringify(uploaded, null, 1));
    } catch (err) {
      failed.push(`${entry.source}: ${err.message}`);
    }
    if (++done % 25 === 0) console.log(`  ${done} uploaded`);
  }
}
await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, worker));

// The Worker reads the catalog from the bucket, so new grades go live without a redeploy.
await r2Put("catalog.json", CATALOG, "application/json");
console.log(`Done. Uploaded ${done - failed.length} PDFs and the catalog.`);
if (failed.length) {
  console.log(`${failed.length} failed; run the same command again to retry them:`);
  for (const f of failed) console.log("  " + f);
  process.exitCode = 1;
}
