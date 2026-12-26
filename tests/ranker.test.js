import test from "node:test";
import assert from "node:assert/strict";
import { addNovelty, rankSuggestions } from "../src/ranker.js";

test("rankSuggestions removes duplicate text and sorts by score", () => {
  const result = rankSuggestions([
    { id: "a", text: "Make a clear plan", score: 0.7, type: "complete" },
    { id: "b", text: "Make a clear plan", score: 0.9, type: "expand" },
    { id: "c", text: "Identify missing constraints", score: 0.8, type: "clarify" },
  ], 5);

  assert.equal(result.length, 2);
  assert.equal(result[0].text, "Make a clear plan");
  assert.equal(result[0].score, 0.9);
});

test("rankSuggestions preserves type diversity when possible", () => {
  const result = rankSuggestions([
    { id: "a", text: "Complete this detailed prompt", score: 0.9, type: "complete" },
    { id: "b", text: "Expand this prompt with useful context", score: 0.8, type: "expand" },
    { id: "c", text: "Clarify the missing requirement", score: 0.7, type: "clarify" },
  ], 3);

  assert.deepEqual(result.map((item) => item.type), ["complete", "expand", "clarify"]);
});

test("rankSuggestions backfills remaining slots when fewer distinct types exist than max", () => {
  const result = rankSuggestions([
    { id: "a", text: "First complete suggestion for backend API", score: 0.92, type: "complete" },
    { id: "b", text: "Second complete suggestion for backend API", score: 0.88, type: "complete" },
    { id: "c", text: "Third complete suggestion for backend API", score: 0.81, type: "complete" },
    { id: "d", text: "Expand the backend API prompt with limits", score: 0.75, type: "expand" },
  ], 4);

  assert.equal(result.length, 4);
  assert.deepEqual(result.map((item) => item.id), ["a", "b", "c", "d"]);
});

test("rankSuggestions does not collapse distinct non-ASCII or Unicode suggestions", () => {
  const result = rankSuggestions([
    { id: "hi-1", text: "एक पोर्टफोलियो वेबसाइट बनाने की स्पष्ट योजना लिखें", score: 0.85, type: "complete" },
    { id: "hi-2", text: "इस वेबसाइट के लिए मुख्य सीमाएँ और लक्ष्य दर्शक बताएं", score: 0.80, type: "clarify" },
    { id: "jp-1", text: "ポートフォリオサイトの要件と構成案をまとめてください", score: 0.78, type: "expand" },
  ], 5);

  assert.equal(result.length, 3);
  assert.deepEqual(result.map((item) => item.id), ["hi-1", "hi-2", "jp-1"]);
});

test("rankSuggestions ignores malformed items and prevents NaN scores", () => {
  const result = rankSuggestions([
    null,
    undefined,
    { id: "empty", text: "   ", score: 0.9, type: "complete" },
    { id: "nan", text: "Valid suggestion with invalid novelty value", score: 0.8, novelty: Number.NaN, type: "expand" },
    { id: "inf", text: "Valid suggestion with non finite score value", score: Number.POSITIVE_INFINITY, type: "clarify" },
  ], 5);

  assert.equal(result.length, 2);
  assert.equal(result[0].id, "nan");
  assert.equal(result[0].score, 0.8);
  assert.equal(result[1].id, "inf");
  assert.equal(result[1].score, 0.6);
  assert.deepEqual(rankSuggestions(null, 5), []);
  assert.deepEqual(rankSuggestions(result, 0), []);
});

test("addNovelty handles missing promptPartial, Unicode tokens, and avoids float noise", () => {
  const identical = addNovelty([{ text: "पोर्टफोलियो वेबसाइट" }], "पोर्टफोलियो वेबसाइट");
  const distinct = addNovelty([{ text: "Build a responsive portfolio site" }], "SQL query optimization");
  const fallback = addNovelty([{ text: "Write unit tests" }], undefined);

  assert.equal(identical[0].novelty, 0);
  assert.equal(distinct[0].novelty, 0.1);
  assert.equal(fallback[0].novelty, 0.1);
});
