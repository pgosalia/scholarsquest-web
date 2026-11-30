// The worksheet library: Scholar's Quest's own PDF worksheets, kept private in
// the R2 bucket bound as WORKSHEETS. scripts/worksheets.mjs uploads the PDFs and
// a catalog.json describing them; this file searches that catalog for Claude
// (the find_worksheets tool) and serves a PDF to a signed-in tutor.

const CATALOG_KEY = "catalog.json";
const CATALOG_TTL_MS = 5 * 60_000; // new uploads show up within 5 minutes
const MAX_RESULTS = 8;

export const FIND_WORKSHEETS_TOOL = {
  name: "find_worksheets",
  description:
    "Search Scholar's Quest's own library of ready-made PDF worksheets. Call this before writing a worksheet, practice set, " +
    "reading passage or quiz, and when the tutor asks what worksheets exist. Returns matching sheets with their ids. " +
    "With an empty query it lists the topics available for that grade and subject instead.",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "The skill or topic, e.g. 'adding fractions with unlike denominators', 'main idea', 'subject-verb agreement'. Empty to list topics." },
      grade: { type: "string", description: "Grade level: 'K' or '1' to '12'. Leave out if unknown." },
      subject: { type: "string", enum: ["Math", "English"], description: "Leave out if unclear." },
    },
    required: ["query"],
  },
};

let cache = null; // { at, catalog }

export async function loadCatalog(env) {
  if (!env.WORKSHEETS) return null;
  if (cache && Date.now() - cache.at < CATALOG_TTL_MS) return cache.catalog;
  const obj = await env.WORKSHEETS.get(CATALOG_KEY);
  const catalog = obj ? await obj.json() : { worksheets: [] };
  const byId = new Map(catalog.worksheets.map((w) => [w.id, w]));
  const prepared = {
    byId,
    worksheets: catalog.worksheets.map((w) => ({
      w,
      topic: tokens(`${w.topic} ${w.unit === w.topic ? "" : w.unit}`),
      title: tokens(`${w.title} ${w.sheet}`),
      summary: tokens(w.summary),
    })),
  };
  cache = { at: Date.now(), catalog: prepared };
  return prepared;
}

export function resetCatalogCache() {
  cache = null;
}

// ---------- Search ----------

// Words that mean the same thing to a tutor, folded to one form.
const SAME = {
  add: ["add", "adding", "addition", "sum", "sums", "plus"],
  subtract: ["subtract", "subtracting", "subtraction", "minus", "difference", "take away"],
  multiply: ["multiply", "multiplying", "multiplication", "product", "times"],
  divide: ["divide", "dividing", "division", "divison", "quotient"],
  compare: ["compare", "comparing", "comparison"],
  order: ["order", "ordering"],
  round: ["round", "rounding"],
  simplify: ["simplify", "simplifying", "simplest", "reduce", "reducing", "lowest"],
  graph: ["graph", "graphs", "graphing", "chart", "charts", "plot", "plots"],
  measure: ["measure", "measuring", "measurement", "measurements"],
  convert: ["convert", "converting", "conversion", "conversions"],
  capital: ["capital", "capitals", "capitalization", "capitalisation", "capitalize", "capitalise", "capitalizing"],
  punctuation: ["punctuation", "punctuations", "punctuate", "punctuating", "comma", "commas"],
  read: ["read", "reading", "comprehension", "passage", "passages"],
  write: ["write", "writing", "essay", "essays", "composition"],
  vocabulary: ["vocabulary", "vocab", "word", "words"],
  synonym: ["synonym", "synonyms", "antonym", "antonyms", "synant"],
  inference: ["inference", "inferences", "infer", "inferring"],
  figurative: ["figurative", "simile", "similes", "metaphor", "metaphors", "idiom", "idioms", "personification"],
  fraction: ["fraction", "fractions", "fractional"],
  decimal: ["decimal", "decimals"],
  count: ["count", "counting", "cardinality"],
  pattern: ["pattern", "patterns"],
  shape: ["shape", "shapes", "geometry", "polygon", "polygons"],
  money: ["money", "coin", "coins", "dollar", "dollars", "cent", "cents"],
  time: ["time", "clock", "clocks", "elapsed"],
  phonics: ["phonics", "cvc", "decodable", "sound", "sounds", "letter", "letters", "alphabet"],
  review: ["review", "mixed", "assessment", "test", "quiz", "exam"],
  word_problem: ["word problem", "word problems", "story problem", "story problems"],
};
const CANON = new Map();
for (const [canon, words] of Object.entries(SAME)) for (const w of words) CANON.set(w, canon);

const STOP = new Set(
  "a an the and or of to in on for with about some me my our i we need want give find get make please can could worksheet worksheets sheet sheets practice student students kid kids grade grades level th st nd rd math maths english ela help".split(" "),
);

export function tokens(text) {
  let t = String(text || "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9\s-]/g, " ");
  // Fold multi-word phrases first ("word problems" -> word_problem).
  for (const [phrase, canon] of CANON) if (phrase.includes(" ")) t = t.split(phrase).join(` ${canon} `);
  const out = [];
  for (let w of t.split(/[\s-]+/)) {
    if (!w || STOP.has(w) || /^\d+(st|nd|rd|th)?$/.test(w)) continue;
    if (CANON.has(w)) w = CANON.get(w);
    else if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
    out.push(w);
  }
  return out;
}

function hit(q, words) {
  if (words.includes(q)) return 1;
  // Partial credit for a shared start ("pronoun" vs "pronouns", "multi" vs "multistep").
  return q.length >= 5 && words.some((w) => w.length >= 5 && (w.startsWith(q) || q.startsWith(w))) ? 0.5 : 0;
}

export function normalizeGrade(g) {
  if (g == null || g === "") return null;
  const s = String(g).trim().toLowerCase();
  if (/^(k|kg|kinder|kindergarten|grade k|0)$/.test(s)) return "K";
  const m = s.match(/\d{1,2}/);
  return m && Number(m[0]) >= 1 && Number(m[0]) <= 12 ? String(Number(m[0])) : null;
}

const naturally = (a, b) => a.localeCompare(b, "en", { numeric: true });

export function searchWorksheets(catalog, input = {}) {
  const grade = normalizeGrade(input.grade);
  const subject = /^math/i.test(input.subject || "") ? "Math" : /^eng/i.test(input.subject || "") ? "English" : null;
  const all = catalog.worksheets;
  const grades = [...new Set(all.map((x) => x.w.grade))].sort((a, b) => (a === "K" ? -1 : b === "K" ? 1 : a - b));
  const pool = all.filter((x) => (!grade || x.w.grade === grade) && (!subject || x.w.subject === subject));
  const coverage = `The library has worksheets for: ${grades.map((g) => (g === "K" ? "Kindergarten" : `Grade ${g}`)).join(", ") || "nothing yet"}.`;

  if (!pool.length) {
    return { text: `No library worksheets for ${[grade && `grade ${grade}`, subject].filter(Boolean).join(" ")}. ${coverage}`, results: [] };
  }

  const q = tokens(input.query);
  if (!q.length) {
    // Browse: topics with how many sheets each.
    const topics = new Map();
    for (const { w } of pool) {
      const k = `Grade ${w.grade} ${w.subject} › ${w.unit}${w.unit === w.topic ? "" : ` › ${w.topic}`}`;
      topics.set(k, (topics.get(k) || 0) + 1);
    }
    const lines = [...topics].sort((a, b) => naturally(a[0], b[0])).map(([k, n]) => `- ${k} (${n} sheet${n === 1 ? "" : "s"})`);
    return { text: `Topics in the library:\n${lines.join("\n")}\nSearch a topic to get sheet ids.`, results: [] };
  }

  const scored = [];
  for (const x of pool) {
    let score = 0, inTopicOrTitle = 0;
    for (const t of q) {
      const s = Math.max(4 * hit(t, x.topic), 3 * hit(t, x.title), 1 * hit(t, x.summary));
      if (hit(t, x.topic) || hit(t, x.title)) inTopicOrTitle++;
      score += s;
    }
    if (!inTopicOrTitle) continue; // a summary-only match is too loose
    if (inTopicOrTitle === q.length) score += 3; // every word matched the topic or title
    scored.push({ x, score });
  }
  scored.sort((a, b) => b.score - a.score || naturally(a.x.w.source, b.x.w.source));
  const best = scored.length ? scored[0].score : 0;
  const results = scored.filter((s) => s.score >= best * 0.6).slice(0, MAX_RESULTS).map((s) => s.x.w);

  if (!results.length) {
    return { text: `No library worksheet matches "${input.query}"${grade ? ` for grade ${grade}` : ""}. ${coverage}`, results };
  }
  const lines = results.map(
    (w) =>
      `- id: ${w.id}\n  ${w.title}${w.sheet ? ` (${w.sheet})` : ""} · ${w.grade === "K" ? "Kindergarten" : `Grade ${w.grade}`} ${w.subject} › ${w.unit}${w.unit === w.topic ? "" : ` › ${w.topic}`} · ${w.pages} page${w.pages === 1 ? "" : "s"}\n  ${w.summary}`,
  );
  const more = scored.length > results.length ? `\n(${scored.length - results.length} weaker matches not shown.)` : "";
  return { text: `Library matches:\n${lines.join("\n")}${more}`, results };
}

// ---------- Serving a PDF ----------

export async function getWorksheetFile(env, id) {
  const catalog = await loadCatalog(env);
  const w = catalog?.byId.get(id);
  if (!w) return null;
  const obj = await env.WORKSHEETS.get(w.key);
  return obj ? { w, obj } : null;
}
