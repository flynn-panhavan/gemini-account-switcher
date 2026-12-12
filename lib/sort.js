// Pure helpers for ordering accounts. Shared by the popup and the tests.

// Smart order, best to worst:
//   1. accounts that can chat and Gemini has not warned about (user's own order, so rows
//      don't jump as usage changes)
//   2. accounts that can chat but carry Gemini's near-limit warning (own order)
//   3. limited accounts, by soonest reset
// info(id) -> { limited: bool, end: ms|null, warn?: number }
export function smartSort(profiles, info) {
  const clear = [];
  const warned = [];
  const limited = [];
  for (const p of profiles) {
    const i = info(p.id);
    (i.limited ? limited : i.warn ? warned : clear).push(p);
  }
  limited.sort((a, b) => (info(a.id).end || Infinity) - (info(b.id).end || Infinity));
  return [...clear, ...warned, ...limited];
}

// What to suggest in the "next up" line.
// info(id) -> { limited, end, warn, pct }   (pct = % used, from Gemini's Usage page)
// -> { kind: "free", profile, pct } | { kind: "reset", profile, end } | null
export function nextUp(profiles, info) {
  const free = profiles.filter((p) => !info(p.id).limited);
  if (free.length) {
    // Prefer accounts Gemini has not warned about, then the lowest usage.
    const rank = (p) => (info(p.id).warn ? 1e6 : 0) + (info(p.id).pct || 0);
    const best = free.reduce((a, b) => (rank(b) < rank(a) ? b : a));
    return { kind: "free", profile: best, pct: info(best.id).pct == null ? null : info(best.id).pct };
  }
  const lim = profiles.filter((p) => info(p.id).end);
  if (!lim.length) return null;
  const soon = lim.reduce((a, b) => (info(b.id).end < info(a.id).end ? b : a));
  return { kind: "reset", profile: soon, end: info(soon.id).end };
}
