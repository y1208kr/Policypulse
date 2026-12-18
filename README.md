# PolicyPulse

PolicyPulse is an AI agent that pre-tests an HR policy draft on a synthetic workforce panel before the policy reaches real employees.

Live demo: https://y1208kr.github.io/Policypulse/web/

HR teams usually learn how a policy lands only after rollout, through attrition, grievances, and quiet disengagement. A survey before rollout is slow, and a single average score can mask the groups that carry most of the cost. PolicyPulse gives a policy author a fast first read: which clauses drive resistance, which groups an average would mask, and which rewrite keeps the policy's intent while lowering the damage.

## What the agent does

| Step | Who does it | What happens |
|---|---|---|
| 1. Extract | LLM, JSON schema | The agent splits the draft into atomic clauses and states the policy intent in one sentence. |
| 2. Sample | Code, seeded | The code draws a stratified panel (role, tenure, caregiving, commute, current work mode) from the workforce mix the user enters. The same seed gives the same panel, so runs are comparable. |
| 3. Ground | LLM | The agent writes a short first-person backstory for every panel member that is consistent with the member's attributes. |
| 4. Simulate | LLM, batched and parallel | Each person reacts in their own voice: sentiment (-2 to +2), intent (comply, voice, quiet withdrawal, exit), the clauses that drive the reaction, and the one change that would win them over. |
| 5. Aggregate | Code | The code scores clause risk (concern rate weighted by severity) and compares every subgroup with the panel mean. The code flags any group that sits more than 0.6 below the mean. |
| 6. Decide | Code | The code sends the top clauses for revision only if a clause crosses a 20% concern threshold. The loop stops when the gain falls below 0.15 or after two rounds. |
| 7. Revise | LLM | The agent rewrites only the target clauses and uses the flagged groups' own feedback. |
| 8. Guard | LLM, separate prompt | An independent check rejects any edit that removes the policy's core obligation, so the agent cannot "win" by deleting the policy. |
| 9. Re-test | LLM | The agent runs the same panel on the revised policy and reports the results before and after the revision. |

The web client runs the loop and prints every decision in an agent trace, so that a reviewer can see why the agent acted, not only what it produced.

## Architecture

```
Browser (web/index.html, static)
  |  POST {step: extract | panel | simulate | revise | guard}
  v
Supabase Edge Function (supabase/functions/policypulse/index.ts, Deno)
  |  structured JSON output with a response schema per step
  v
Google Gemini API (gemini-3.5-flash-lite, falls back to gemini-3.1-flash-lite and gemini-flash-lite-latest)
```

- Each step is a stateless HTTP call, so the function stays well inside serverless time limits and every step can be retried on its own.
- Every model call uses a JSON response schema; the server rejects output that does not parse and retries with backoff and model fallback.
- Panel sampling, risk scoring, subgroup gaps, and stopping rules are plain code, not prompts, so the numbers are reproducible.

## Run it yourself

```bash
# API (Deno 2)
export GEMINI_API_KEY=your_key
deno run --allow-net --allow-env supabase/functions/policypulse/index.ts   # serves on :8000

# Web client: set API in web/index.html to http://localhost:8000, then
python3 -m http.server 8090 --directory web
```

Deploy the API with `supabase functions deploy policypulse --no-verify-jwt` and set the `GEMINI_API_KEY` secret.

## Why a synthetic panel, and where it stops

LLM-based "silicon samples" can reproduce response patterns of human subgroups when they are conditioned on rich context (Argyle et al., 2023, Political Analysis, doi:10.1017/pan.2023.2). They also distort: in a study of 1,052 U.S. adults, simulations built from demographic attributes reached 60.4% accuracy on General Social Survey items, against 69.4% for simulations grounded in interviews (Park et al., 2024, arXiv:2411.10109). Synthetic responses can also understate variance (Bisbee et al., 2024, Political Analysis, doi:10.1017/pan.2024.5).

PolicyPulse is built around those limits:

- It grounds every person in a backstory instead of a bare demographic label.
- It reports subgroup gaps and individual voices, never a single score.
- It treats every result as a list of questions to test with real employees, not as evidence that a policy is safe.

## AI tools used

- Google Gemini API powers the agent at runtime.
- AI coding assistants helped write and review parts of this code.

## License

MIT
