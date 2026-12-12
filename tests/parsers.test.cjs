const test = require("node:test");
const assert = require("node:assert/strict");
const { parseReset, classify } = require("../content/content.js");

const at = (h, m = 0) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.getTime();
};

test("classify: Gemini's near-limit warning, with and without a percentage", () => {
  assert.deepEqual(classify("Over 90% of your usage limit used · Refreshes at 3:00 PM"), { kind: "warning", pct: 90, explicit: true });
  assert.deepEqual(classify("Nearly 95% of your limit used"), { kind: "warning", pct: 95, explicit: true });
  assert.deepEqual(classify("You're approaching your usage limit"), { kind: "warning", pct: 90, explicit: false });
  assert.deepEqual(classify("You are nearing your limit for Pro"), { kind: "warning", pct: 90, explicit: false });
  assert.deepEqual(classify("You\u2019ve almost reached your limit"), { kind: "warning", pct: 90, explicit: false });
});

test("classify: Gemini's limit-reached notice", () => {
  assert.equal(classify("You've reached your usage limit. Your limit refreshes at 3:00 PM").kind, "limit");
  assert.equal(classify("You\u2019ve hit your limit for Pro · try again at 3pm").kind, "limit");
  assert.equal(classify("You have reached the limit for Thinking prompts").kind, "limit");
  assert.equal(classify("You are out of prompts until 3:00 PM").kind, "limit");
  assert.equal(classify("Usage limit reached · refreshes at 3:00 PM").kind, "limit");
});

test("classify: chat text that merely talks about limits is ignored", () => {
  for (const t of [
    "How do I bake bread?",
    "It says the extension flags Limit reached when you've reached your limit and refreshes at noon.",
    "An account shows \"Limit reached\" but you can still chat",
    "The popup shows 'You are out of prompts until 5:00 AM' when detection fires",
    "Usage limit reached",
    "Detects over 90% of your limit used",
    "Over 50% of your usage limit used",
    "Gemini says you're approaching your limit",
    "What happens when I reach my limit?",
    "x".repeat(400),
    "",
  ]) {
    assert.equal(classify(t), null, t.slice(0, 50));
  }
});

test("parseReset: clock times, durations, 24h, Gemini's refresh wording", () => {
  const now = at(20);
  assert.equal(parseReset("out of prompts until 11:50 PM", now), at(23, 50));
  assert.equal(parseReset("Your limit refreshes at 11:50 PM", now), at(23, 50));
  assert.equal(parseReset("Your limit will refresh at 10 pm", now), at(22));
  assert.equal(parseReset("resets in 2 hours 15 minutes", now), now + 135 * 60000);
  assert.equal(parseReset("try again in 45 min", now), now + 45 * 60000);
  assert.equal(parseReset("limit refreshes at 22:30", now), at(22, 30));
  assert.equal(parseReset("no time here", now), null);
});

test("parseReset: rejects times beyond a plausible window", () => {
  assert.equal(parseReset("resets in 30 hours", at(10)), null);
});

// ---- Gemini's Usage limits page ----
const { parsePct, parseUsageReset, parseUsageBlock } = require("../content/content.js");

test("usage page: '16% used' is read as 16", () => {
  assert.equal(parsePct("16% used"), 16);
  assert.equal(parsePct("Current usage 8.5 % used"), 8.5);
  assert.equal(parsePct("no number here"), null);
  assert.equal(parsePct("140% used"), null);
});

test("usage page: reset wording -> a time", () => {
  const now = new Date("2026-12-12T11:00:00").getTime();
  const at = (t) => new Date(parseUsageReset(t, now));
  assert.equal(at("at 12:55 PM").getHours(), 12);
  assert.equal(at("at 12:55 PM").getDate(), 12);
  assert.equal(at("at 9:00 AM").getDate(), 13, "a clock time already past means tomorrow");
  const w = at("Dec 13 at 8:55 PM");
  assert.deepEqual([w.getMonth(), w.getDate(), w.getHours(), w.getMinutes()], [11, 13, 20, 55]);
  const rolled = new Date(parseUsageReset("Jan 2 at 8:00 AM", now));
  assert.equal(rolled.getFullYear(), 2027, "a January date read in December is next year");
  assert.equal(parseUsageReset("in 2 hr 30 min", now), now + 150 * 60000);
  assert.equal(parseUsageReset("in 1 day 2 hr", now), now + 26 * 3600000);
  assert.equal(parseUsageReset("soon", now), null);
});

test("usage page: a whole row -> pct and reset time", () => {
  const now = new Date("2026-12-12T11:00:00").getTime();
  const cur = parseUsageBlock("Current usage info 16% used Resets at 12:55 PM", 16, now);
  assert.equal(cur.pct, 16);
  assert.equal(new Date(cur.resetAt).getHours(), 12);
  const wk = parseUsageBlock("Weekly limit Resets Dec 13 at 8:55 PM 8% used", null, now);
  assert.equal(wk.pct, 8);
  assert.equal(new Date(wk.resetAt).getDate(), 13);
  const fresh = parseUsageBlock("Current usage 0% used", 0, now);
  assert.deepEqual(fresh, { pct: 0, resetAt: null }, "no reset line yet when nothing is used");
  assert.equal(parseUsageBlock("Something else", null, now), null);
  assert.equal(parseUsageBlock("Current usage", 42, now).pct, 42, "falls back to the bar width");
});
