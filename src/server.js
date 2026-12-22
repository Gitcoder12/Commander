import http from "node:http";
import { pathToFileURL } from "node:url";
import { AGENTS, buildAgentPrompt } from "./agents.js";
import { addNovelty, rankSuggestions } from "./ranker.js";

const DEFAULT_MODEL_TIMEOUT_MS = 12_000;
const DEFAULT_REQUEST_LIMIT_BYTES = 64 * 1024;
const MAX_CACHE_ENTRIES = 256;
const MAX_PROMPT_LENGTH = 20_000;
const MAX_CONTEXT_LENGTH = 20_000;
const MAX_SUGGESTION_LENGTH = 4_000;

function positiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum
    ? parsed
    : fallback;
}

function allowedOrigins(env) {
  return new Set(
    String(env.COMMANDER_ALLOWED_ORIGINS || "")
      .split(",")
      .map(origin => origin.trim())
      .filter(Boolean)
  );
}

function sendJson(res, status, body, origin) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  };
  if (origin) {
    headers["access-control-allow-origin"] = origin;
    headers.vary = "Origin";
    headers["access-control-allow-methods"] = "POST, OPTIONS";
    headers["access-control-allow-headers"] = "content-type";
    headers["access-control-max-age"] = "600";
  }
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : JSON.stringify(body));
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new RequestError(413, "Request body is too large");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Request body must contain valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RequestError(400, "Request body must be a JSON object");
  }
  return parsed;
}

function validateModelResult(result) {
  if (!result || typeof result.text !== "string") {
    throw new Error("Invalid model result");
  }
  const text = result.text.trim();
  if (!text || text.length > MAX_SUGGESTION_LENGTH) {
    throw new Error("Invalid model suggestion length");
  }
  if (typeof result.score !== "number" || !Number.isFinite(result.score)
      || result.score < 0 || result.score > 1) {
    throw new Error("Invalid model suggestion score");
  }
  return { text, score: result.score };
}

async function callModel(agent, promptPartial, context, env) {
  if (!env.OPENAI_API_KEY) {
    return {
      text: `[mock:${agent.id}] Improve this prompt: ${promptPartial}`,
      score: 0.5
    };
  }

  const model = env.COMMANDER_MODEL || "gpt-6";
  const timeoutMs = positiveInteger(env.MODEL_TIMEOUT_MS, DEFAULT_MODEL_TIMEOUT_MS, 120_000);
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model,
      input: buildAgentPrompt(agent, promptPartial, context),
      text: { format: { type: "json_object" } }
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    // Do not include upstream response bodies: providers can echo sensitive metadata.
    throw new Error(`Model request failed with status ${response.status}`);
  }

  const data = await response.json();
  const outputText = data.output_text || data.output?.flatMap(item => item.content || []).find(item => item.text)?.text;
  const parsed = extractJson(outputText);
  return validateModelResult({ text: parsed.text, score: parsed.score });
}

function extractJson(text) {
  if (typeof text !== "string") throw new Error("Model did not return text");
  const cleaned = text.replace(/^\x60\x60\x60json\s*/i, "").replace(/\x60\x60\x60$/i, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Model did not return JSON");
  return JSON.parse(cleaned.slice(start, end + 1));
}

function pruneCache(cache, now) {
  for (const [key, entry] of cache) {
    if (entry.expires <= now) cache.delete(key);
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

async function buildSuggestions({ promptPartial, context, maxSuggestions, env, cache, modelCall }) {
  const key = JSON.stringify({ promptPartial, context, maxSuggestions });
  const now = Date.now();
  const ttl = positiveInteger(env.CACHE_TTL_MS, 60_000, 3_600_000);
  const cached = cache.get(key);
  if (cached && cached.expires > now) {
    // Refresh insertion order to provide bounded LRU behavior.
    cache.delete(key);
    cache.set(key, cached);
    return { ...cached.value, cached: true };
  }
  if (cached) cache.delete(key);

  const agents = AGENTS.slice(0, maxSuggestions);
  const results = await Promise.allSettled(
    agents.map(async agent => {
      const raw = await modelCall(agent, promptPartial, context, env);
      const result = validateModelResult(raw);
      return {
        id: `${agent.id}-${crypto.randomUUID()}`,
        text: result.text,
        score: result.score,
        type: agent.type,
        agent: agent.id
      };
    })
  );

  const suggestions = results.filter(item => item.status === "fulfilled").map(item => item.value);
  if (suggestions.length === 0) {
    throw new RequestError(502, "Suggestion providers did not return a usable result");
  }

  const failedAgents = results.length - suggestions.length;
  const ranked = rankSuggestions(addNovelty(suggestions, promptPartial), maxSuggestions);
  const value = {
    suggestions: ranked,
    model: env.OPENAI_API_KEY ? (env.COMMANDER_MODEL || "gpt-6") : "mock",
    mode: env.OPENAI_API_KEY ? "live" : "mock",
    degraded: failedAgents > 0,
    failed_agents: failedAgents,
    cached: false
  };

  pruneCache(cache, now);
  cache.set(key, { value, expires: now + ttl });
  return value;
}

export function createServer({
  env = process.env,
  modelCall = callModel,
  requestLimitBytes = DEFAULT_REQUEST_LIMIT_BYTES
} = {}) {
  const cache = new Map();
  const origins = allowedOrigins(env);

  const server = http.createServer(async (req, res) => {
    const requestOrigin = req.headers.origin;
    const permittedOrigin = requestOrigin && origins.has(requestOrigin) ? requestOrigin : null;

    if (req.method === "OPTIONS") {
      if (requestOrigin && !permittedOrigin) {
        return sendJson(res, 403, { error: "Origin is not allowed" });
      }
      return sendJson(res, 204, {}, permittedOrigin);
    }
    if (req.method !== "POST" || req.url !== "/api/suggest") {
      return sendJson(res, 404, { error: "Not found" }, permittedOrigin);
    }
    if (requestOrigin && !permittedOrigin) {
      return sendJson(res, 403, { error: "Origin is not allowed" });
    }
    if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      return sendJson(res, 415, { error: "Content-Type must be application/json" }, permittedOrigin);
    }

    try {
      const body = await readJsonBody(req, requestLimitBytes);
      const promptPartial = body.promptPartial;
      const context = body.context ?? "";
      const maxSuggestions = body.max_suggestions ?? positiveInteger(env.MAX_SUGGESTIONS, 5, AGENTS.length);

      if (typeof promptPartial !== "string" || !promptPartial.trim()) {
        throw new RequestError(400, "promptPartial is required and must be text");
      }
      if (promptPartial.length > MAX_PROMPT_LENGTH) {
        throw new RequestError(400, "promptPartial is too long");
      }
      if (typeof context !== "string" || context.length > MAX_CONTEXT_LENGTH) {
        throw new RequestError(400, "context must be text of at most 20000 characters");
      }
      if (!Number.isSafeInteger(maxSuggestions) || maxSuggestions < 1 || maxSuggestions > AGENTS.length) {
        throw new RequestError(400, `max_suggestions must be an integer from 1 to ${AGENTS.length}`);
      }

      const result = await buildSuggestions({
        promptPartial: promptPartial.trim(),
        context,
        maxSuggestions,
        env,
        cache,
        modelCall
      });
      return sendJson(res, 200, result, permittedOrigin);
    } catch (error) {
      const status = error instanceof RequestError ? error.status : 502;
      const message = error instanceof RequestError ? error.message : "Suggestion generation failed";
      // Avoid logging provider payloads, request contents, or credentials.
      if (status >= 500) console.error("Commander request failed:", error?.name || "Error");
      return sendJson(res, status, { error: message }, permittedOrigin);
    }
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}

const server = createServer();
const port = positiveInteger(process.env.PORT, 3000, 65_535);
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(port, () => console.log(`Commander listening on http://localhost:${port}`));
}
