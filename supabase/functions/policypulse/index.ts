// PolicyPulse: an agent that pre-tests HR policy drafts on a synthetic workforce panel.
// Runtime: Supabase Edge Functions (Deno). LLM: Google Gemini API.
// Each request runs one agent step. The web client orchestrates the loop and shows the trace.

const MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-lite-latest"];
const KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type Json = Record<string, unknown>;

async function gemini(prompt: string, schema: Json, temperature = 0.7): Promise<{ data: any; model: string; ms: number }> {
  const t0 = Date.now();
  let lastErr = "";
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let r: Response;
      try {
        r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature, responseMimeType: "application/json", responseSchema: schema },
          }),
          signal: AbortSignal.timeout(40000),
        },
      );
      } catch (_e) {
        lastErr = `${model} timeout`;
        continue;
      }
      if (r.ok) {
        const j = await r.json();
        const text = j?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
        try {
          return { data: JSON.parse(text), model, ms: Date.now() - t0 };
        } catch {
          lastErr = "unparseable model output";
        }
      } else {
        lastErr = `${model} HTTP ${r.status}: ${(await r.text()).slice(0, 240)}`;
        if (r.status === 429 || r.status >= 500) await new Promise((s) => setTimeout(s, 1500 * (attempt + 1)));
      }
    }
  }
  throw new Error(lastErr);
}

// ---------- deterministic panel sampling (code, not the LLM) ----------
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
function pick<T>(r: () => number, weighted: Array<[T, number]>): T {
  const total = weighted.reduce((a, [, w]) => a + w, 0);
  let x = r() * total;
  for (const [v, w] of weighted) { if ((x -= w) <= 0) return v; }
  return weighted[weighted.length - 1][0];
}
function samplePanel(mix: any, n: number, seed: number) {
  const r = rng(seed);
  const roles: Array<[string, number]> = Object.entries(mix.roles ?? { "Engineer": 40, "Sales": 25, "Operations": 20, "People manager": 15 }) as any;
  const tenure: Array<[string, number]> = [["<1 year", 15], ["1-3 years", 35], ["3-7 years", 30], ["7+ years", 20]];
  const care: Array<[string, number]> = [["primary caregiver", mix.caregiverPct ?? 30], ["no caregiving duty", 100 - (mix.caregiverPct ?? 30)]];
  const commute: Array<[string, number]> = [["commute under 30 min", 40], ["commute 30-60 min", 40], ["commute over 60 min", mix.longCommutePct ?? 20]];
  const work: Array<[string, number]> = [["mostly remote today", mix.remotePct ?? 45], ["hybrid today", 35], ["mostly on-site today", 20]];
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ id: `P${String(i + 1).padStart(2, "0")}`, role: pick(r, roles), tenure: pick(r, tenure), caregiving: pick(r, care), commute: pick(r, commute), workMode: pick(r, work) });
  }
  return out;
}

// ---------- agent steps ----------
async function extract(policy: string) {
  const schema = {
    type: "object",
    properties: {
      title: { type: "string" },
      intent: { type: "string" },
      clauses: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, kind: { type: "string", enum: ["obligation", "benefit", "exception", "enforcement", "timeline", "other"] } }, required: ["id", "text", "kind"] } },
    },
    required: ["title", "intent", "clauses"],
  };
  const prompt = `You are a policy analyst. Split this HR policy draft into atomic clauses (C1, C2, ...). Keep each clause's meaning; do not invent content. State the policy's intent in one sentence.\n\nPOLICY DRAFT:\n${policy}`;
  return await gemini(prompt, schema, 0.2);
}

async function enrich(panel: any[], context: string) {
  const schema = { type: "object", properties: { personas: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, backstory: { type: "string" } }, required: ["id", "name", "backstory"] } } }, required: ["personas"] };
  const prompt = `Write a short first-person backstory (3 sentences) for each synthetic employee below, consistent with every attribute given. Mention daily routine, what they value at work, and one constraint. Use gender-neutral invented first names. Never use real people or companies.\nOrganization context: ${context}\nEmployees:\n${JSON.stringify(panel)}`;
  return await gemini(prompt, schema, 0.9);
}

const REACTION_SCHEMA = {
  type: "object",
  properties: {
    reactions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          sentiment: { type: "integer", minimum: -2, maximum: 2 },
          intent: { type: "string", enum: ["comply", "voice", "quiet_withdrawal", "exit"] },
          concernClauses: { type: "array", items: { type: "string" } },
          quote: { type: "string" },
          wouldChangeMind: { type: "string" },
        },
        required: ["id", "sentiment", "intent", "concernClauses", "quote", "wouldChangeMind"],
      },
    },
  },
  required: ["reactions"],
};

async function simulate(clauses: any[], personas: any[]) {
  const prompt = `Role-play each employee below reading the HR policy. React as that person would, from their backstory and attributes, not as an HR expert. Sentiment: -2 strongly negative to 2 strongly positive. Intent: comply, voice (raise concerns), quiet_withdrawal, or exit (start job search). concernClauses: ids of clauses that drive a negative reaction (empty if none). quote: one sentence in their own voice. wouldChangeMind: the single change that would most improve their reaction.\n\nPOLICY CLAUSES:\n${clauses.map((c) => `${c.id}: ${c.text}`).join("\n")}\n\nEMPLOYEES:\n${personas.map((p) => `${p.id} | ${p.role}, ${p.tenure}, ${p.caregiving}, ${p.commute}, ${p.workMode} | ${p.backstory ?? ""}`).join("\n")}`;
  return await gemini(prompt, REACTION_SCHEMA, 0.8);
}

async function revise(policyIntent: string, clauses: any[], targets: any[], evidence: any[]) {
  const schema = { type: "object", properties: { revisions: { type: "array", items: { type: "object", properties: { id: { type: "string" }, newText: { type: "string" }, rationale: { type: "string" }, keepsIntent: { type: "boolean" } }, required: ["id", "newText", "rationale", "keepsIntent"] } } }, required: ["revisions"] };
  const prompt = `You are an HR policy designer. Revise ONLY the target clauses so that the flagged groups' main concerns are addressed while the policy intent stays intact. Prefer concrete, enforceable wording (criteria, exceptions with a process, timelines). Do not remove the policy's core obligation.\nPolicy intent: ${policyIntent}\nAll clauses:\n${clauses.map((c) => `${c.id}: ${c.text}`).join("\n")}\nTarget clauses and why they were flagged:\n${JSON.stringify(targets)}\nRepresentative employee feedback:\n${JSON.stringify(evidence)}`;
  return await gemini(prompt, schema, 0.4);
}

// Independent check: does each revision keep the policy's core obligation? A separate prompt judges, so the reviser cannot grade itself.
async function guard(policyIntent: string, revisions: any[]) {
  const schema = { type: "object", properties: { verdicts: { type: "array", items: { type: "object", properties: { id: { type: "string" }, keepsIntent: { type: "boolean" }, reason: { type: "string" } }, required: ["id", "keepsIntent", "reason"] } } }, required: ["verdicts"] };
  const prompt = `You audit HR policy edits. For each revised clause, decide whether the policy's core intent still holds (the main obligation still exists and is enforceable). A softer schedule or a fair exception process keeps intent; deleting the obligation, making it optional for everyone, or adding loopholes without criteria breaks it. Answer strictly.\nPolicy intent: ${policyIntent}\nRevisions:\n${JSON.stringify(revisions)}`;
  return await gemini(prompt, schema, 0.1);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response(JSON.stringify({ service: "PolicyPulse agent API", steps: ["extract", "panel", "simulate", "revise", "guard"], ready: KEY.length > 0 }), { headers: { ...CORS, "Content-Type": "application/json" } });
  try {
    const body = await req.json();
    let result: unknown;
    switch (body.step) {
      case "extract":
        result = await extract(String(body.policy ?? "").slice(0, 6000));
        break;
      case "panel": {
        const n = Math.min(Math.max(Number(body.size ?? 24), 6), 36);
        const base = samplePanel(body.mix ?? {}, n, Number(body.seed ?? 7));
        const e = await enrich(base, String(body.context ?? "a mid-sized knowledge-work organization"));
        const byId = new Map(e.data.personas.map((p: any) => [p.id, p]));
        result = { data: base.map((p) => ({ ...p, ...(byId.get(p.id) ?? {}) })), model: e.model, ms: e.ms };
        break;
      }
      case "simulate":
        result = await simulate(body.clauses ?? [], (body.personas ?? []).slice(0, 8));
        break;
      case "revise":
        result = await revise(String(body.intent ?? ""), body.clauses ?? [], body.targets ?? [], (body.evidence ?? []).slice(0, 12));
        break;
      case "guard":
        result = await guard(String(body.intent ?? ""), body.revisions ?? []);
        break;
      default:
        return new Response(JSON.stringify({ error: "unknown step" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify(result), { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message ?? e) }), { status: 502, headers: { ...CORS, "Content-Type": "application/json" } });
  }
});
