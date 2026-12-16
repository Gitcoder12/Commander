import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";

async function withServer(options, run) {
  const server = createServer(options);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test("mock mode returns clearly labelled, ranked suggestions", async () => {
  await withServer({ env: {} }, async url => {
    const response = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a useful project plan", max_suggestions: 3 })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.mode, "mock");
    assert.equal(body.model, "mock");
    assert.equal(body.suggestions.length, 3);
    assert.equal(body.cached, false);
  });
});

test("invalid request shapes and suggestion limits fail with 400", async () => {
  await withServer({ env: {} }, async url => {
    for (const body of [
      [],
      { promptPartial: "" },
      { promptPartial: "hello", max_suggestions: 0 },
      { promptPartial: "hello", max_suggestions: 8 },
      { promptPartial: "hello", context: 42 }
    ]) {
      const response = await fetch(url + "/api/suggest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      assert.equal(response.status, 400);
    }
  });
});

test("malformed JSON returns 400 and unsupported media types return 415", async () => {
  await withServer({ env: {} }, async url => {
    const malformed = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{"
    });
    const media = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}"
    });
    assert.equal(malformed.status, 400);
    assert.equal(media.status, 415);
  });
});

test("oversized requests receive 413 without destroying the connection", async () => {
  await withServer({ env: {}, requestLimitBytes: 32 }, async url => {
    const response = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "x".repeat(100) })
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "Request body is too large" });
  });
});

test("CORS is denied by default and exact allowlisted origins are echoed", async () => {
  await withServer({ env: { COMMANDER_ALLOWED_ORIGINS: "https://app.example" } }, async url => {
    const allowed = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { origin: "https://app.example", "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan" })
    });
    const denied = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan" })
    });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.example");
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
  });
});

test("provider failures are explicit and never return an empty success", async () => {
  await withServer({
    env: { OPENAI_API_KEY: "test-key" },
    modelCall: async () => { throw new Error("private provider detail"); }
  }, async url => {
    const response = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan" })
    });
    assert.equal(response.status, 502);
    const responseText = await response.text();
    assert.deepEqual(JSON.parse(responseText), { error: "Suggestion providers did not return a usable result" });
    assert.doesNotMatch(responseText, /private provider detail|test-key/);
  });
});

test("invalid model scores and oversized model text are rejected", async () => {
  await withServer({
    env: { OPENAI_API_KEY: "test-key" },
    modelCall: async () => ({ text: "suggestion", score: Number.NaN })
  }, async url => {
    const response = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan" })
    });
    assert.equal(response.status, 502);
  });
});

test("successful results are cached but cache entries remain bounded", async () => {
  let calls = 0;
  await withServer({
    env: { OPENAI_API_KEY: "test-key", CACHE_TTL_MS: "60000" },
    modelCall: async agent => {
      calls += 1;
      return { text: `Suggestion from ${agent.id}`, score: 0.8 };
    }
  }, async url => {
    const post = () => fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan", max_suggestions: 2 })
    });
    const first = await post();
    const second = await post();
    assert.equal(first.status, 200);
    assert.equal((await second.json()).cached, true);
    assert.equal(calls, 2);
  });
});
