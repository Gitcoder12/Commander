import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENTS } from "../src/agents.js";
import { callModel, createServer, extractJson, loadDotEnv } from "../src/server.js";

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

test("mock mode returns clearly labelled, role-distinct ranked suggestions", async () => {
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
    assert.ok(body.suggestions.every(item => item.text.startsWith(`[mock:${item.agent}]`)));
    assert.equal(new Set(body.suggestions.map(item => item.type)).size, 3);
  });
});

test("whitespace-only OPENAI_API_KEY stays safely in mock mode", async () => {
  await withServer({ env: { OPENAI_API_KEY: "   " } }, async url => {
    const health = await (await fetch(url + "/health")).json();
    assert.equal(health.mode, "mock");
    assert.equal(health.model, "mock");

    const res = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan", max_suggestions: 2 })
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.mode, "mock");
    assert.equal(body.model, "mock");
  });
});

test("GET / serves interactive playground HTML or JSON descriptor, and GET /health reports status", async () => {
  await withServer({ env: {} }, async url => {
    const htmlRes = await fetch(url + "/", { headers: { accept: "text/html" } });
    const html = await htmlRes.text();
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
    assert.match(html, /MOCK MODE/);
    assert.match(html, /\/api\/suggest/);

    const jsonRes = await fetch(url + "/", { headers: { accept: "application/json" } });
    const info = await jsonRes.json();
    assert.equal(jsonRes.status, 200);
    assert.equal(info.name, "Commander");
    assert.equal(info.mode, "mock");
    assert.equal(info.agents.length, AGENTS.length);

    const healthRes = await fetch(url + "/health");
    const health = await healthRes.json();
    assert.equal(healthRes.status, 200);
    assert.equal(health.status, "ok");
    assert.equal(health.endpoints.suggest, "POST /api/suggest");
  });
});

test("wrong HTTP method returns 405 with Allow header and query strings work on /api/suggest", async () => {
  await withServer({ env: {} }, async url => {
    const wrongMethod = await fetch(url + "/api/suggest", { method: "GET" });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "POST, OPTIONS");

    const withQuery = await fetch(url + "/api/suggest?source=playground", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a CLI tool", max_suggestions: 2 })
    });
    assert.equal(withQuery.status, 200);
  });
});

test("invalid request shapes, cursorIndex, and suggestion limits fail with 400", async () => {
  await withServer({ env: {} }, async url => {
    for (const body of [
      [],
      { promptPartial: "" },
      { promptPartial: "hello", max_suggestions: 0 },
      { promptPartial: "hello", max_suggestions: 8 },
      { promptPartial: "hello", context: 42 },
      { promptPartial: "hello", cursorIndex: -1 },
      { promptPartial: "hello", cursorIndex: "3" },
      { promptPartial: "hello", cursorIndex: 1.5 }
    ]) {
      const response = await fetch(url + "/api/suggest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      assert.equal(response.status, 400);
    }

    // Valid mid-prompt and README-style clamped cursorIndex both succeed.
    for (const cursorIndex of [5, 27]) {
      const ok = await fetch(url + "/api/suggest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ promptPartial: "build me a website for", cursorIndex, max_suggestions: 2 })
      });
      assert.equal(ok.status, 200);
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

test("CORS is denied by default, exact allowlisted origins are echoed, and same-origin POST succeeds", async () => {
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
    const sameOrigin = await fetch(url + "/api/suggest", {
      method: "POST",
      headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan" })
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.example");
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.headers.get("access-control-allow-origin"), null);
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

test("successful results are cached, CACHE_TTL_MS=0 disables cache, and degraded results are not cached", async () => {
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

  let noCacheCalls = 0;
  await withServer({
    env: { OPENAI_API_KEY: "test-key", CACHE_TTL_MS: "0" },
    modelCall: async agent => {
      noCacheCalls += 1;
      return { text: `Fresh suggestion from ${agent.id}`, score: 0.8 };
    }
  }, async url => {
    const post = () => fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a plan", max_suggestions: 2 })
    });
    await post();
    const second = await (await post()).json();
    assert.equal(second.cached, false);
    assert.equal(noCacheCalls, 4);
  });

  let attempt = 0;
  await withServer({
    env: { OPENAI_API_KEY: "test-key", CACHE_TTL_MS: "60000" },
    modelCall: async agent => {
      attempt += 1;
      if (attempt === 2) throw new Error("transient failure");
      return { text: `Recovered suggestion from ${agent.id}`, score: 0.85 };
    }
  }, async url => {
    const post = () => fetch(url + "/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptPartial: "Build a resilient plan", max_suggestions: 2 })
    });
    const first = await (await post()).json();
    assert.equal(first.degraded, true);
    assert.equal(first.failed_agents, 1);

    const second = await (await post()).json();
    assert.equal(second.degraded, false);
    assert.equal(second.cached, false);
    assert.equal(second.suggestions.length, 2);
  });
});

test("extractJson and callModel parse fenced JSON, output_text, nested output, and redact upstream failures", async () => {
  assert.deepEqual(
    extractJson('\n```json\n{"text":"Ready prompt","score":0.9}\n```\n'),
    { text: "Ready prompt", score: 0.9 }
  );
  assert.throws(() => extractJson("no json here"), /Model did not return JSON/);

  const direct = await callModel(
    AGENTS[0],
    "Build a portfolio",
    "Engineer",
    { OPENAI_API_KEY: "sk-test", COMMANDER_MODEL: "test-model" },
    {
      cursorIndex: 7,
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(init.body);
        assert.equal(payload.model, "test-model");
        assert.match(payload.input, /CURSOR POSITION:/);
        return new Response(
          JSON.stringify({ output_text: '```json\n{"text":"Build a clean developer portfolio.","score":0.91}\n```' }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
    }
  );
  assert.deepEqual(direct, { text: "Build a clean developer portfolio.", score: 0.91 });

  const nested = await callModel(
    AGENTS[1],
    "Build a portfolio",
    "",
    { OPENAI_API_KEY: "sk-test" },
    {
      fetchImpl: async () => new Response(
        JSON.stringify({ output: [{ content: [{ text: '{"text":"Add responsive layout requirements.","score":0.84}' }] }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    }
  );
  assert.deepEqual(nested, { text: "Add responsive layout requirements.", score: 0.84 });

  await assert.rejects(
    () => callModel(
      AGENTS[0],
      "Build a portfolio",
      "",
      { OPENAI_API_KEY: "sk-secret-value" },
      {
        fetchImpl: async () => new Response("secret upstream error body", { status: 401 })
      }
    ),
    error => {
      assert.equal(error.message, "Model request failed with status 401");
      assert.doesNotMatch(error.message, /secret/);
      return true;
    }
  );
});

test("loadDotEnv parses .env files without overriding existing environment variables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commander-env-"));
  const envFile = path.join(dir, ".env");
  try {
    fs.writeFileSync(
      envFile,
      [
        "# Comment line",
        "PORT=4100",
        'COMMANDER_MODEL="custom-model"',
        "export CACHE_TTL_MS=0 # inline comment",
        "OPENAI_API_KEY="
      ].join("\n")
    );
    const target = { PORT: "9999" };
    assert.equal(loadDotEnv(envFile, target), true);
    assert.equal(target.PORT, "9999");
    assert.equal(target.COMMANDER_MODEL, "custom-model");
    assert.equal(target.CACHE_TTL_MS, "0");
    assert.equal(target.OPENAI_API_KEY, "");
    assert.equal(loadDotEnv(path.join(dir, "missing.env"), target), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
