import test from "node:test";
import assert from "node:assert/strict";
import { parseListAccounts, geminiIndex, accountUrl, authuserUrl, addAccountUrl, indexOfEmail, emailFromGeminiHtml, isEmail, isUsagePage } from "../lib/accounts.js";

// What Google's ListAccounts answers (json=standard): one entry per signed-in account, in /u/N/ order.
const GOOD =
  '["gaia.l.a.r",[["gaia.l.a",1,"PANHA VAN","panha.flynnman@gmail.com","//lh3.googleusercontent.com/a/AAA=s48",1,1,0,0,1,"111"],' +
  '["gaia.l.a",1,"PANHA VAN","Panha.ITMAN@gmail.com","https://lh3.googleusercontent.com/a/BBB",1,1,0,0,1,"222"]]]';

test("parseListAccounts: reads email, name and picture, in /u/N/ order", () => {
  const { accounts, recognised } = parseListAccounts(GOOD);
  assert.equal(recognised, true);
  assert.deepEqual(accounts, [
    { index: 0, email: "panha.flynnman@gmail.com", name: "PANHA VAN", avatar: "https://lh3.googleusercontent.com/a/AAA=s48" },
    { index: 1, email: "panha.itman@gmail.com", name: "PANHA VAN", avatar: "https://lh3.googleusercontent.com/a/BBB" },
  ]);
});

test("parseListAccounts: copes with quotes in a name and with text around the list", () => {
  const t = 'while(1);' + GOOD.replace('"PANHA VAN","panha.flynn', '"Pan \\"Ha\\" Van","panha.flynn') + ';';
  const { accounts } = parseListAccounts(t);
  assert.equal(accounts.length, 2);
  assert.equal(accounts[0].name, 'Pan "Ha" Van');
});

test("parseListAccounts: falls back to a pattern when the JSON cannot be parsed", () => {
  const broken = '["gaia.l.a.r",[["gaia.l.a",1,"Ann Lee","ann@example.com","//lh3.x/y",1,1,0,0,1,"9"],,]'; // not valid JSON
  const { accounts } = parseListAccounts(broken);
  assert.deepEqual(accounts.map((a) => a.email), ["ann@example.com"]);
  assert.equal(accounts[0].name, "Ann Lee");
});

test("parseListAccounts: an empty answer in Google's format means signed out; anything else is not recognised", () => {
  assert.deepEqual(parseListAccounts('["gaia.l.a.r",[]]'), { accounts: [], recognised: true });
  assert.deepEqual(parseListAccounts("<html>consent</html>"), { accounts: [], recognised: false });
  assert.deepEqual(parseListAccounts(""), { accounts: [], recognised: false });
});

test("parseListAccounts: the same account listed twice counts once", () => {
  const dup = '["gaia.l.a.r",[["gaia.l.a",1,"A","a@x.io"],["gaia.l.a",1,"A","A@x.io"]]]';
  assert.equal(parseListAccounts(dup).accounts.length, 1);
});

test("geminiIndex: the /u/N/ position of an address; no prefix is the default account", () => {
  assert.equal(geminiIndex("https://gemini.google.com/u/2/app/abc"), 2);
  assert.equal(geminiIndex("https://gemini.google.com/u/1/usage"), 1);
  assert.equal(geminiIndex("https://gemini.google.com/app"), 0);
  assert.equal(geminiIndex("https://gemini.google.com/app?authuser=3"), 3);
  assert.equal(geminiIndex("https://gemini.google.com/app?authuser=me@x.io"), null);
  assert.equal(geminiIndex("https://mail.google.com/u/1/"), null);
  assert.equal(geminiIndex("not a url"), null);
});

test("address builders", () => {
  assert.equal(accountUrl(1), "https://gemini.google.com/u/1/app");
  assert.equal(accountUrl(2, "usage"), "https://gemini.google.com/u/2/usage");
  assert.equal(authuserUrl("a+b@x.io"), "https://gemini.google.com/app?authuser=a%2Bb%40x.io");
  const add = new URL(addAccountUrl("me@x.io"));
  assert.equal(add.origin + add.pathname, "https://accounts.google.com/AddSession");
  assert.equal(add.searchParams.get("continue"), "https://gemini.google.com/app");
  assert.equal(add.searchParams.get("Email"), "me@x.io");
  assert.equal(new URL(addAccountUrl()).searchParams.has("Email"), false);
});

test("indexOfEmail ignores case; isUsagePage; isEmail", () => {
  const list = [{ email: "a@x.io" }, { email: "b@x.io" }];
  assert.equal(indexOfEmail(list, "B@X.io"), 1);
  assert.equal(indexOfEmail(list, "c@x.io"), -1);
  assert.equal(isUsagePage("https://gemini.google.com/u/1/usage"), true);
  assert.equal(isUsagePage("https://gemini.google.com/u/1/app"), false);
  assert.equal(isEmail("a@b.co"), true);
  assert.equal(isEmail("a@b"), false);
});

test("emailFromGeminiHtml reads the address Gemini embeds in its page", () => {
  assert.equal(emailFromGeminiHtml('x,"oPEP7c":"Me\\u0040Example.com",y'), "me@example.com");
  assert.equal(emailFromGeminiHtml("<html>signed out</html>"), null);
});
