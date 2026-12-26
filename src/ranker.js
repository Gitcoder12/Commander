const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));

function normalize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function similarity(a, b) {
  const aa = new Set(normalize(a).split(" ").filter(Boolean));
  const bb = new Set(normalize(b).split(" ").filter(Boolean));
  if (!aa.size || !bb.size) return 0;
  let intersection = 0;
  for (const token of aa) if (bb.has(token)) intersection++;
  return intersection / new Set([...aa, ...bb]).size;
}

export function rankSuggestions(suggestions, max = 5) {
  if (!Array.isArray(suggestions) || !Number.isFinite(max) || max <= 0) {
    return [];
  }
  const limit = Math.floor(max);
  const deduplicated = new Map();

  for (const item of suggestions) {
    if (!item || typeof item !== "object") continue;
    const text = String(item.text ?? "").trim();
    if (!text) continue;
    const key = normalize(text) || text.toLowerCase();

    const raw = typeof item.score === "number" && Number.isFinite(item.score) ? item.score : 0.6;
    const novelty = typeof item.novelty === "number" && Number.isFinite(item.novelty) ? item.novelty : 0;
    const words = text.split(/\s+/).length;
    const lengthPenalty = words < 4 ? 0.08 : words > 100 ? 0.08 : 0;
    const finalScore = clamp(raw + novelty - lengthPenalty);
    const candidate = { ...item, text, score: Number(finalScore.toFixed(3)) };
    const existing = deduplicated.get(key);

    // Keep the strongest variant when two agents produce the same text.
    if (!existing || candidate.score > existing.score) {
      deduplicated.set(key, candidate);
    }
  }

  const uniqueEntries = [...deduplicated.entries()].sort(([, a], [, b]) => b.score - a.score);

  // Pass 1: prefer diversity so Commander surfaces distinct agent types first.
  const selected = [];
  const selectedKeys = new Set();
  const usedTypes = new Set();
  for (const [key, item] of uniqueEntries) {
    if (selected.length >= limit) break;
    if (!usedTypes.has(item.type)) {
      selected.push(item);
      selectedKeys.add(key);
      usedTypes.add(item.type);
    }
  }

  // Pass 2: backfill any remaining slots with the strongest unselected candidates.
  for (const [key, item] of uniqueEntries) {
    if (selected.length >= limit) break;
    if (!selectedKeys.has(key)) {
      selected.push(item);
      selectedKeys.add(key);
    }
  }

  selected.sort((a, b) => b.score - a.score);
  return selected;
}

export function addNovelty(suggestions, promptPartial = "") {
  if (!Array.isArray(suggestions)) return [];
  const basePrompt = String(promptPartial ?? "");
  return suggestions.map(item => {
    if (!item || typeof item !== "object") return item;
    const sim = similarity(item.text || "", basePrompt);
    return {
      ...item,
      novelty: Number(((1 - sim) * 0.1).toFixed(4))
    };
  });
}

