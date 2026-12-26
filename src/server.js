import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AGENTS, buildAgentPrompt, buildMockSuggestion } from "./agents.js";
import { renderPlaygroundHtml } from "./playground.js";
import { addNovelty, rankSuggestions } from "./ranker.js";

const DEFAULT_MODEL = "gpt-6-luna";
const DEFAULT_MODEL_TIMEOUT_MS = 12_000;
const DEFAULT_REQUEST_LIMIT_BYTES = 64 * 1024;
const MAX_CACHE_ENTRIES = 256;
const MAX_PROMPT_LENGTH = 20_000;
const MAX_CONTEXT_LENGTH = 20_000;
const MAX_SUGGESTION_LENGTH = 4_000;

function parseBoundedInteger(value, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function positiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  return parseBoundedInteger(value, fallback, 1, maximum);
}

function nonNegativeInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  return parseBoundedInteger(value, fallback, 0, maximum);
}

export function loadDotEnv(filePath = path.resolve(process.cwd(), ".env"), targetEnv = process.env) {
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return false;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = normalized.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = normalized.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || targetEnv[key] !== undefined) {
      continue;
    }

    let value = normalized.slice(eqIndex + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.search(/\s+#/);
      if (commentIndex >= 0) value = value.slice(0, commentIndex).trim();
    }

    targetEnv[key] = value;
  }

  return true;
}

function resolveRuntimeConfig(env = {}) {
  const apiKey = String(env.OPENAI_API_KEY || "").trim();
  const mode = apiKey ? "live" : "mock";
  const model = apiKey ? (String(env.COMMANDER_MODEL || "").trim() || DEFAULT_MODEL) : "mock";
  return { apiKey, mode, model };
}

function allowedOrigins(env) {
  return new Set(
    String(env.COMMANDER_ALLOWED_ORIGINS || "")
      .split(",")
      .map(origin => origin.trim())
      .filter(Boolean)
  );
}

function isSameOriginRequest(req, requestOrigin) {
  const host = req.headers.host;
  return Boolean(requestOrigin && host && requestOrigin === `http://${host}`);
}

function sendJson(res, status, body, origin, extraHeaders = {}, headOnly = false) {
  if (res.writableEnded) return;
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  };
  if (origin) {
    headers["access-control-allow-origin"] = origin;
    headers.vary = "Origin";
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
    headers["access-control-allow-headers"] = "content-type";
    headers["access-control-max-age"] = "600";
  }
  res.writeHead(status, headers);
  res.end(status === 204 || headOnly ? undefined : JSON.stringify(body));
}

function sendHtml(res, status, html, headOnly = false) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"
  });
  res.end(headOnly ? undefined : html);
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

export function validateModelResult(result) {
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

export function extractJson(text) {
  if (typeof text !== "string") throw new Error("Model did not return text");
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Model did not return JSON");
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Model did not return a JSON object");
  }
  return parsed;
}

export async function callModel(agent, promptPartial, context, env, { cursorIndex, fetchImpl = fetch } = {}) {
  const { apiKey, model } = resolveRuntimeConfig(env);
  if (!apiKey) {
    return buildMockSuggestion(agent, promptPartial, context);
  }

  const timeoutMs = positiveInteger(env.MODEL_TIMEOUT_MS, DEFAULT_MODEL_TIMEOUT_MS, 120_000);
  const response = await fetchImpl("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model,
      input: buildAgentPrompt(agent, promptPartial, context, cursorIndex),
      text: { format: { type: "json_object" } }
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    // Do not include upstream response bodies: providers can echo sensitive metadata.
    throw new Error(`Model request failed with status ${response.status}`);
  }

  const data = await response.json();
  const outputText = typeof data?.output_text === "string" && data.output_text.trim()
    ? data.output_text
    : data?.output
      ?.flatMap(item => (Array.isArray(item?.content) ? item.content : []))
      .find(item => typeof item?.text === "string" && item.text.trim())?.text;
  const parsed = extractJson(outputText);
  return validateModelResult({ text: parsed.text, score: parsed.score });
}

function pruneCache(cache, now) {
  for (const [key, entry] of cache) {
    if (entry.expires <= now) cache.delete(key);
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

async function buildSuggestions({
  promptPartial,
  context,
  cursorIndex,
  maxSuggestions,
  env,
  cache,
  modelCall,
  fetchImpl
}) {
  const { mode, model } = resolveRuntimeConfig(env);
  const effectiveCursor = Number.isSafeInteger(cursorIndex) && cursorIndex < promptPartial.length
    ? cursorIndex
    : null;
  const key = JSON.stringify({ mode, model, promptPartial, context, maxSuggestions, cursorIndex: effectiveCursor });
  const now = Date.now();
  const ttl = nonNegativeInteger(env.CACHE_TTL_MS, 60_000, 3_600_000);

  if (ttl > 0) {
    const cached = cache.get(key);
    if (cached && cached.expires > now) {
      // Refresh insertion order to provide bounded LRU behavior.
      cache.delete(key);
      cache.set(key, cached);
      return { ...cached.value, cached: true };
    }
    if (cached) cache.delete(key);
  }

  const agents = AGENTS.slice(0, maxSuggestions);
  const results = await Promise.allSettled(
    agents.map(async agent => {
      const raw = await modelCall(agent, promptPartial, context, env, {
        cursorIndex: effectiveCursor ?? undefined,
        fetchImpl
      });
      const result = validateModelResult(raw);
      return {
        id: `${agent.id}-${randomUUID()}`,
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
    model,
    mode,
    degraded: failedAgents > 0,
    failed_agents: failedAgents,
    cached: false
  };

  // Avoid caching degraded partial responses so transient provider errors recover on retry.
  if (ttl > 0 && failedAgents === 0) {
    pruneCache(cache, now);
    cache.set(key, { value, expires: now + ttl });
  }
  return value;
}

export function createServer({
  env = process.env,
  modelCall = callModel,
  fetchImpl = fetch,
  requestLimitBytes = DEFAULT_REQUEST_LIMIT_BYTES
} = {}) {
  const cache = new Map();
  const origins = allowedOrigins(env);

  const server = http.createServer(async (req, res) => {
    const requestOrigin = req.headers.origin;
    const permittedOrigin = requestOrigin && origins.has(requestOrigin) ? requestOrigin : null;
    const originAllowed = !requestOrigin || Boolean(permittedOrigin) || isSameOriginRequest(req, requestOrigin);

    try {
      let pathname;
      try {
        pathname = new URL(req.url || "/", "http://localhost").pathname;
      } catch {
        return sendJson(res, 400, { error: "Invalid request URL" });
      }

      if (req.method === "OPTIONS") {
        if (!originAllowed) {
          return sendJson(res, 403, { error: "Origin is not allowed" });
        }
        const allow = pathname === "/api/suggest" ? "POST, OPTIONS" : "GET, HEAD, OPTIONS";
        return sendJson(res, 204, {}, permittedOrigin, { allow });
      }

      if (pathname === "/health" || pathname === "/api/health") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return sendJson(
            res,
            405,
            { error: "Method not allowed. Use GET /health." },
            permittedOrigin,
            { allow: "GET, HEAD, OPTIONS" }
          );
        }
        if (!originAllowed) {
          return sendJson(res, 403, { error: "Origin is not allowed" });
        }
        const { mode, model } = resolveRuntimeConfig(env);
        return sendJson(
          res,
          200,
          {
            status: "ok",
            mode,
            model,
            agents: AGENTS.map(agent => ({ id: agent.id, type: agent.type })),
            endpoints: {
              playground: "GET /",
              health: "GET /health",
              suggest: "POST /api/suggest"
            }
          },
          permittedOrigin,
          {},
          req.method === "HEAD"
        );
      }

      if (pathname === "/") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return sendJson(
            res,
            405,
            { error: "Method not allowed. Use GET / or POST /api/suggest." },
            permittedOrigin,
            { allow: "GET, HEAD, OPTIONS" }
          );
        }
        const { mode, model } = resolveRuntimeConfig(env);
        const accept = String(req.headers.accept || "").toLowerCase();
        if (accept.includes("application/json") && !accept.includes("text/html")) {
          return sendJson(
            res,
            200,
            {
              name: "Commander",
              mode,
              model,
              agents: AGENTS.map(agent => ({ id: agent.id, type: agent.type })),
              endpoints: {
                playground: "GET /",
                health: "GET /health",
                suggest: "POST /api/suggest"
              },
              example: {
                method: "POST",
                path: "/api/suggest",
                body: {
                  promptPartial: "build me a portfolio website for",
                  max_suggestions: 5
                }
              }
            },
            permittedOrigin,
            {},
            req.method === "HEAD"
          );
        }
        return sendHtml(
          res,
          200,
          renderPlaygroundHtml({ mode, model, agents: AGENTS }),
          req.method === "HEAD"
        );
      }

      if (pathname !== "/api/suggest") {
        return sendJson(
          res,
          404,
          {
            error: "Not found",
            endpoints: {
              playground: "GET /",
              health: "GET /health",
              suggest: "POST /api/suggest"
            }
          },
          permittedOrigin
        );
      }

      if (req.method !== "POST") {
        return sendJson(
          res,
          405,
          { error: "Method not allowed. Use POST /api/suggest with a JSON body." },
          permittedOrigin,
          { allow: "POST, OPTIONS" }
        );
      }
      if (!originAllowed) {
        return sendJson(res, 403, { error: "Origin is not allowed" });
      }
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
        return sendJson(res, 415, { error: "Content-Type must be application/json" }, permittedOrigin);
      }

      const body = await readJsonBody(req, requestLimitBytes);
      const promptPartial = body.promptPartial;
      const context = body.context ?? "";
      const cursorIndex = body.cursorIndex;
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
      if (
        cursorIndex !== undefined
        && (!Number.isSafeInteger(cursorIndex) || cursorIndex < 0 || cursorIndex > MAX_PROMPT_LENGTH)
      ) {
        throw new RequestError(400, `cursorIndex must be an integer from 0 to ${MAX_PROMPT_LENGTH}`);
      }
      if (!Number.isSafeInteger(maxSuggestions) || maxSuggestions < 1 || maxSuggestions > AGENTS.length) {
        throw new RequestError(400, `max_suggestions must be an integer from 1 to ${AGENTS.length}`);
      }

      const trimmedPrompt = promptPartial.trim();
      const clampedCursor = cursorIndex === undefined ? undefined : Math.min(cursorIndex, trimmedPrompt.length);
      const result = await buildSuggestions({
        promptPartial: trimmedPrompt,
        context: context.trim(),
        cursorIndex: clampedCursor,
        maxSuggestions,
        env,
        cache,
        modelCall,
        fetchImpl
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

const isMain = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
);

if (isMain) {
  const loadedEnv = loadDotEnv();
  const host = String(process.env.HOST || "127.0.0.1").trim() || "127.0.0.1";
  const port = positiveInteger(process.env.PORT, 3000, 65_535);
  const { mode, model } = resolveRuntimeConfig(process.env);
  const server = createServer({ env: process.env });

  server.listen(port, host, () => {
    const displayHost = host === "127.0.0.1" || host === "0.0.0.0" ? "localhost" : host;
    console.log(`Commander listening on http://${host}:${port} (playground: http://${displayHost}:${port}/)`);
    console.log(
      mode === "mock"
        ? `Mode: mock${loadedEnv ? " (loaded .env)" : ""} — set OPENAI_API_KEY to enable live OpenAI Responses API calls`
        : `Mode: live (model: ${model})${loadedEnv ? " (loaded .env)" : ""}`
    );
    console.log("Endpoints: GET / | GET /health | POST /api/suggest");
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
