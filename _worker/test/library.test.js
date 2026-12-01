// Search over the worksheet catalog (src/library.js). No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCatalog, normalizeGrade, resetCatalogCache, searchWorksheets, tokens } from "../src/library.js";

const sheet = (id, grade, subject, unit, topic, title, summary = "") => ({ id, grade, subject, unit, topic, title, sheet: "", summary, pages: 2, key: `grade-${grade.toLowerCase()}/${id}.pdf`, source: id });
const worksheets = [
  sheet("g5-adding-fractions-sheet1", "5", "Math", "Fractions", "Adding Fractions", "Adding Fractions"),
  sheet("g5-multiplying-fractions-sheet1", "5", "Math", "Fractions", "Multiplying Fractions", "Multiplying Fractions"),
  sheet("g5-adding-decimals-w4", "5", "Math", "Decimals", "Adding Decimals", "Decimal Addition Basics"),
  sheet("g5-data-word-problems-sheet1", "5", "Math", "Data & Graphing", "Data Word Problems", "Data Word Problems"),
  sheet("g5-agreement-sheet1", "5", "English", "Grammar", "Subject-Verb Agreement", "Subject-Verb Agreement"),
  sheet("g5-main-idea-sheet1", "5", "English", "Reading", "Main Idea & Evidence", "Main Idea and Evidence", "Find the main idea of each passage about volcanoes."),
  sheet("gk-addition-sheet1", "K", "Math", "Addition Basics", "Addition Basics", "Adding to 5"),
];
let catalog;
test("loads the catalog from the bucket", async () => {
  resetCatalogCache();
  catalog = await loadCatalog({ WORKSHEETS: { get: async () => ({ json: async () => ({ worksheets }) }) } });
  assert.equal(catalog.byId.get("g5-agreement-sheet1").topic, "Subject-Verb Agreement");
});

const ids = (input) => searchWorksheets(catalog, input).results.map((w) => w.id);

test("finds sheets by topic, folding synonyms", () => {
  assert.deepEqual(ids({ query: "fraction addition", grade: "5" }), ["g5-adding-fractions-sheet1"]);
  assert.deepEqual(ids({ query: "multiplication of fractions" }), ["g5-multiplying-fractions-sheet1"]);
  assert.deepEqual(ids({ query: "subject verb agreement" }), ["g5-agreement-sheet1"]);
  assert.deepEqual(ids({ query: "word problems with graphs" }), ["g5-data-word-problems-sheet1"]);
});

test("filters by grade and subject", () => {
  assert.deepEqual(ids({ query: "addition", grade: "kindergarten" }), ["gk-addition-sheet1"]);
  assert.deepEqual(ids({ query: "adding", grade: "5", subject: "English" }), []);
  assert.match(searchWorksheets(catalog, { query: "nouns", grade: "3" }).text, /No library worksheets for grade 3.*Kindergarten, Grade 5/);
});

test("doesn't match on the summary alone", () => {
  assert.deepEqual(ids({ query: "volcanoes" }), []);
  assert.deepEqual(ids({ query: "main idea volcanoes" }), ["g5-main-idea-sheet1"]);
});

test("an empty query lists topics", () => {
  const { text } = searchWorksheets(catalog, { query: "", grade: "5", subject: "Math" });
  assert.match(text, /Grade 5 Math › Fractions › Adding Fractions \(1 sheet\)/);
  assert.doesNotMatch(text, /English|Grade K/);
});

test("grade and word helpers", () => {
  assert.equal(normalizeGrade("5th grade"), "5");
  assert.equal(normalizeGrade("K"), "K");
  assert.equal(normalizeGrade("13"), null);
  assert.deepEqual(tokens("Practice worksheet: Adding Fractions for 5th grade"), ["add", "fraction"]);
});
