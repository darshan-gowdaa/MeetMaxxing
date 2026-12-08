import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Validate ALLOWED_GEMINI_PATH_RE contract directly against frontend relay route source
const routeSrc = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
const match = routeSrc.match(/const ALLOWED_GEMINI_PATH_RE =\s*\n?\s*(\/[\s\S]*?\/);/);
assert.ok(match, "ALLOWED_GEMINI_PATH_RE must remain declared in api/gemini/route.ts");
const ALLOWED_GEMINI_PATH_RE = eval(match[1]) as RegExp;

test("allows paginated model list and standard Gemini model actions", () => {
  const validPaths = [
    "models",
    "models?pageSize=1000",
    "models?pageSize=1000&pageToken=next-page_1.2~3%2B",
    "models/gemini-2.5-flash:generateContent",
    "models/gemini-3.8-flash:streamGenerateContent",
    "models/gemini-embedding-001:embedContent",
    "models/gemini-embedding-001:batchEmbedContents",
  ];
  for (const p of validPaths) {
    assert.equal(ALLOWED_GEMINI_PATH_RE.test(p), true, `Expected valid Gemini path: ${p}`);
  }
});

test("rejects traversal, unknown verbs, and arbitrary URLs", () => {
  const invalidPaths = [
    "",
    "files/secret",
    "models/../../etc/passwd",
    "models/gemini-2.5-flash:delete",
    "models?foo=bar",
    "https://evil.com/models",
  ];
  for (const p of invalidPaths) {
    assert.equal(ALLOWED_GEMINI_PATH_RE.test(p), false, `Expected rejected Gemini path: ${p}`);
  }
});
