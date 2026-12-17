# Failure Log

> Purpose: Record verified engineering failures, their reproduction evidence, and closure status. Do not add speculative defects. Update this file when a failure is reproduced, fixed, and re-verified.

## Open failures

### CMD-FL-001 — Provider-failure test consumes the response body before cloning
- **Severity:** Medium
- **Status:** Open
- **Detected:** 2026-12-16
- **Workflow:** Commander Checks — [run #49862866597](https://github.com/Gitcoder12/Commander/actions/runs/49862866597)
- **Branch / commit:** `feat/commander-api-hardening` / `e0eff385fb93936aa78e855e4ae7d7bf1e1b8823`
- **Failing job / step:** `node` / `Run unit tests`
- **Failing test:** `provider failures are explicit and never return an empty success`
- **Observed error:** `TypeError: Response.clone: Body has already been consumed.`
- **Location:** `tests/server.test.js:110` (test declared at line 98)
- **Result:** 9 tests passed, 1 failed.
- **Likely cause:** The test or request path reads the Fetch Response body before calling `clone()`; Fetch response bodies are one-shot unless cloned before consumption.
- **Next action:** Inspect the test around lines 98–110 and the provider error response path. Clone before the first body read, or assert on a single parsed body value rather than cloning after consumption. Keep production error handling explicit.
- **Verification required:** Re-run the focused test and full Commander Checks workflow; verify all 10 tests pass.

## Closure record
| ID | Fixed by | Fix commit / PR | Verification run | Closed date |
|---|---|---|---|---|
| CMD-FL-001 | — | — | — | — |
