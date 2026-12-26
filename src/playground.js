function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderPlaygroundHtml({ mode, model, agents }) {
  const isMock = mode === "mock";
  const badgeText = isMock
    ? "MOCK MODE — no OPENAI_API_KEY set (safe local test mode)"
    : `LIVE MODE — model: ${model}`;
  const agentChips = agents
    .map(agent => `<span class="chip"><strong>${escapeHtml(agent.id)}</strong> (${escapeHtml(agent.type)})</span>`)
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Commander — Prompt Copilot Playground</title>
  <style>
    :root { color-scheme: light dark; --bg: #0f172a; --card: #1e293b; --text: #f8fafc; --muted: #94a3b8; --border: #334155; --accent: #38bdf8; --warn-bg: #451a03; --warn-fg: #fde68a; --ok-bg: #052e16; --ok-fg: #bbf7d0; }
    @media (prefers-color-scheme: light) { :root { --bg: #f8fafc; --card: #ffffff; --text: #0f172a; --muted: #475569; --border: #cbd5e1; --accent: #0284c7; --warn-bg: #fef3c7; --warn-fg: #92400e; --ok-bg: #dcfce7; --ok-fg: #166534; } }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    main { max-width: 820px; margin: 0 auto; padding: 24px 16px 48px; }
    h1 { margin: 0 0 6px; font-size: 1.6rem; }
    p.lead { margin: 0 0 14px; color: var(--muted); }
    .badge { display: inline-block; padding: 6px 12px; border-radius: 999px; font-size: 0.85rem; font-weight: 600; margin-bottom: 14px; background: ${isMock ? "var(--warn-bg)" : "var(--ok-bg)"}; color: ${isMock ? "var(--warn-fg)" : "var(--ok-fg)"}; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    label { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 6px; }
    textarea, input, select { width: 100%; padding: 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit; }
    .row { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; margin-top: 12px; }
    .row > .grow { flex: 1 1 260px; }
    .row > .fixed { flex: 0 0 140px; }
    button { cursor: pointer; border: 1px solid var(--border); border-radius: 8px; padding: 9px 14px; font: inherit; font-weight: 600; background: var(--bg); color: var(--text); }
    button.primary { background: var(--accent); color: #ffffff; border-color: transparent; }
    button.small { padding: 4px 10px; font-size: 0.8rem; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .examples, .chips { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 0; }
    .chip { font-size: 0.78rem; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--border); color: var(--muted); }
    .status { font-size: 0.88rem; color: var(--muted); margin: 0 0 12px; }
    .error { color: #f87171; font-weight: 600; }
    .suggestion { border: 1px solid var(--border); border-radius: 8px; padding: 12px; margin-bottom: 10px; background: var(--bg); }
    .suggestion-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; font-size: 0.82rem; color: var(--muted); }
    .suggestion-text { margin: 0; white-space: pre-wrap; }
    pre { margin: 8px 0 0; padding: 10px; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); overflow-x: auto; font-size: 0.82rem; }
  </style>
</head>
<body>
  <main>
    <h1>Commander</h1>
    <p class="lead">Multi-agent prompt copilot. Type a partial prompt to test parallel specialist agents, ranking, and type diversity via <code>POST /api/suggest</code>.</p>
    <div class="badge" id="mode-badge">${escapeHtml(badgeText)}</div>

    <section class="card">
      <form id="suggest-form">
        <label for="prompt">Partial prompt</label>
        <textarea id="prompt" rows="3" placeholder="e.g. build me a portfolio website for a backend engineer"></textarea>
        <div class="examples" aria-label="Example prompts">
          <button type="button" class="small" data-example="build me a portfolio website for">Portfolio site</button>
          <button type="button" class="small" data-example="write a SQL query to find">SQL query</button>
          <button type="button" class="small" data-example="debug why my Node API slows down when">Debug latency</button>
        </div>

        <div class="row">
          <div class="grow">
            <label for="context">Optional context</label>
            <input id="context" type="text" placeholder="e.g. Target audience is hiring managers" />
          </div>
          <div class="fixed">
            <label for="max">Max suggestions</label>
            <select id="max">
              <option value="3">3</option>
              <option value="5" selected>5</option>
              <option value="7">7 (all agents)</option>
            </select>
          </div>
          <div>
            <button type="submit" class="primary" id="submit-btn">Run Suggestions</button>
          </div>
        </div>
      </form>
      <div class="chips" aria-label="Registered agents">${agentChips}</div>
    </section>

    <section class="card" aria-live="polite">
      <p class="status" id="status">Enter a partial prompt or click an example above (Ctrl/Cmd+Enter to run).</p>
      <div id="results"></div>
    </section>

    <section class="card">
      <label>Equivalent API request</label>
      <pre id="curl-preview">curl -X POST http://localhost:3000/api/suggest -H "content-type: application/json" -d '{"promptPartial":"build me a portfolio website for","max_suggestions":5}'</pre>
    </section>
  </main>

  <script>
    const form = document.getElementById("suggest-form");
    const promptEl = document.getElementById("prompt");
    const contextEl = document.getElementById("context");
    const maxEl = document.getElementById("max");
    const statusEl = document.getElementById("status");
    const resultsEl = document.getElementById("results");
    const submitBtn = document.getElementById("submit-btn");
    const curlEl = document.getElementById("curl-preview");

    function updateCurl() {
      const payload = {
        promptPartial: promptEl.value.trim() || "build me a portfolio website for",
        max_suggestions: Number(maxEl.value)
      };
      if (contextEl.value.trim()) payload.context = contextEl.value.trim();
      const body = JSON.stringify(payload).replace(/'/g, "'\\\\''");
      curlEl.textContent = "curl -X POST " + window.location.origin + "/api/suggest -H \\"content-type: application/json\\" -d '" + body + "'";
    }

    async function runSuggest() {
      const promptPartial = promptEl.value.trim();
      if (!promptPartial) {
        statusEl.textContent = "Please enter a partial prompt first.";
        statusEl.className = "status error";
        return;
      }
      updateCurl();
      submitBtn.disabled = true;
      statusEl.className = "status";
      statusEl.textContent = "Running specialist agents...";
      resultsEl.textContent = "";

      try {
        const res = await fetch("/api/suggest", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            promptPartial,
            context: contextEl.value.trim(),
            max_suggestions: Number(maxEl.value)
          })
        });
        const data = await res.json();
        if (!res.ok) {
          statusEl.textContent = "Error (" + res.status + "): " + (data.error || "Request failed");
          statusEl.className = "status error";
          return;
        }
        statusEl.textContent = "Mode: " + data.mode + " | Model: " + data.model + " | Cached: " + data.cached + (data.degraded ? " | Degraded (" + data.failed_agents + " failed)" : "");
        for (const item of data.suggestions || []) {
          const card = document.createElement("article");
          card.className = "suggestion";
          const head = document.createElement("div");
          head.className = "suggestion-head";
          const meta = document.createElement("span");
          meta.textContent = item.agent + " · " + item.type + " · score " + item.score;
          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "small";
          copyBtn.textContent = "Copy";
          copyBtn.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(item.text);
              copyBtn.textContent = "Copied";
              setTimeout(() => { copyBtn.textContent = "Copy"; }, 1200);
            } catch {
              copyBtn.textContent = "Copy failed";
            }
          });
          head.append(meta, copyBtn);
          const text = document.createElement("p");
          text.className = "suggestion-text";
          text.textContent = item.text;
          card.append(head, text);
          resultsEl.append(card);
        }
      } catch (err) {
        statusEl.textContent = "Network error: " + (err && err.message ? err.message : "Could not reach server");
        statusEl.className = "status error";
      } finally {
        submitBtn.disabled = false;
      }
    }

    form.addEventListener("submit", event => { event.preventDefault(); runSuggest(); });
    promptEl.addEventListener("keydown", event => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); runSuggest(); }
    });
    for (const btn of document.querySelectorAll("[data-example]")) {
      btn.addEventListener("click", () => {
        promptEl.value = btn.getAttribute("data-example") || "";
        updateCurl();
        runSuggest();
      });
    }
    promptEl.addEventListener("input", updateCurl);
    contextEl.addEventListener("input", updateCurl);
    maxEl.addEventListener("change", updateCurl);
    updateCurl();
  </script>
</body>
</html>
`;
}
