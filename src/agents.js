export const AGENTS = [
  {
    id: "finisher",
    type: "complete",
    instruction: "Finish the user's partial prompt into one concise, ready-to-send prompt. Preserve intent and avoid inventing requirements."
  },
  {
    id: "expander",
    type: "expand",
    instruction: "Turn the partial prompt into a stronger actionable prompt with useful context, constraints, and an expected output when appropriate."
  },
  {
    id: "clarifier",
    type: "clarify",
    instruction: "Identify the single most valuable missing constraint. Return a short question or a short constraint the user could add."
  },
  {
    id: "critic",
    type: "critique",
    instruction: "Spot the biggest ambiguity, weak assumption, or failure mode in the prompt and propose a concise improvement."
  },
  {
    id: "formatter",
    type: "format",
    instruction: "Suggest a useful output format or instruction that would make the requested result easier to use."
  },
  {
    id: "stepper",
    type: "steps",
    instruction: "Convert the task into a compact sequence of 3–5 actionable steps that an AI can follow."
  },
  {
    id: "persona",
    type: "role",
    instruction: "Suggest a useful expert role or perspective only when it materially improves the prompt. Keep it concise."
  }
];

export function buildAgentPrompt(agent, promptPartial, context = "", cursorIndex) {
  const cleanContext = String(context || "").trim() || "None provided.";
  const hasMidPromptCursor = Number.isSafeInteger(cursorIndex)
    && cursorIndex >= 0
    && cursorIndex < promptPartial.length;
  const cursorBlock = hasMidPromptCursor
    ? `\nCURSOR POSITION:\nIndex ${cursorIndex} of ${promptPartial.length} (before: "${promptPartial.slice(0, cursorIndex)}" | after: "${promptPartial.slice(cursorIndex)}")\n`
    : "";

  return `You are the ${agent.id} agent inside Commander, a prompt-improvement engine.\n\nTASK:\n${agent.instruction}\n\nUSER PROMPT:\n${promptPartial}\n${cursorBlock}\nCONTEXT:\n${cleanContext}\n\nRULES:\n- Keep the user's intent intact.\n- Do not fabricate facts, requirements, tools, or constraints.\n- Be concise and useful.\n- Return exactly one suggestion.\n- Return ONLY valid JSON in this shape: {"text":"...","score":0.0}\n- score must be between 0 and 1.\n`;
}

export function buildMockSuggestion(agent, promptPartial, context = "") {
  const cleanPrompt = String(promptPartial || "").trim();
  const cleanContext = String(context || "").trim();
  const contextNote = cleanContext ? ` Context: ${cleanContext}.` : "";

  const templates = {
    finisher: {
      text: `[mock:finisher] ${cleanPrompt} — include clear requirements, scope, and an actionable result.${contextNote}`,
      score: 0.86
    },
    expander: {
      text: `[mock:expander] ${cleanPrompt}. Specify target audience, key constraints, edge cases, and expected deliverables.${contextNote}`,
      score: 0.82
    },
    clarifier: {
      text: `[mock:clarifier] Before starting "${cleanPrompt}", what is the main constraint (budget, stack, audience, or deadline)?`,
      score: 0.78
    },
    critic: {
      text: `[mock:critic] Potential ambiguity in "${cleanPrompt}": define success criteria and what should be excluded to avoid generic output.`,
      score: 0.75
    },
    formatter: {
      text: `[mock:formatter] Return the answer for "${cleanPrompt}" as a concise summary, followed by a bulleted checklist and a ready-to-use example.`,
      score: 0.73
    },
    stepper: {
      text: `[mock:stepper] Break "${cleanPrompt}" into 4 steps: 1) clarify goals, 2) outline structure, 3) draft core solution, 4) verify edge cases.`,
      score: 0.70
    },
    persona: {
      text: `[mock:persona] Act as a senior specialist reviewing "${cleanPrompt}" and prioritize practical trade-offs over boilerplate.${contextNote}`,
      score: 0.66
    }
  };

  return templates[agent.id] || {
    text: `[mock:${agent.id}] Improve this prompt: ${cleanPrompt}`,
    score: 0.5
  };
}

