/**
 * Tiny OpenAI-compatible chat client with a provider fallback chain.
 *
 * (GitHub Models was retired on 2026-07-30; its endpoint now answers 200 "OK" without running a model.)
 * Every provider below exposes /chat/completions with the same request shape and has a free tier.
 * Providers whose key is not set are skipped. Requests are paced per provider; a per-minute 429 moves
 * the provider to the back of the queue (the next one answers right away), a daily-quota 429 or repeated
 * 429s drop it for the rest of the run, and so do 401/403 (bad key, plan ended) and three failures in a
 * row (timeouts, 5xx), so a dead provider costs one log line instead of one per repo.
 * Order matters: earlier providers gave better classifications in testing (2026-10-28). Command Code's
 * free Beam led from 2026-11-03 until its free tier ended (403, early December 2026); Command Code now
 * runs only when COMMAND_CODE_MODEL names one of its models. The repo variable is set to Glyph Cluster
 * (stealth/glyph-cluster:free) after a 2026-12-02 run of the discovery prompt on 25 listed + 25 rejected
 * repos: of those it answered (42/50, the rest upstream 429s) it rejected 84 % of the rejected ones and
 * added 87 % of the listed, in 4.3 s; Nemotron answered all but rejected only 72 % (7 false adds), in
 * 10.7 s; Flint was as selective but took 31 s and timed out on 14.
 * With no keys at all, `chatJSON` returns null and callers fall back to heuristics.
 */
import type { z } from "zod";

/**
 * `minGapMs` paces requests to stay under the free tier's per-minute limit; `extra` is merged into the
 * request body (e.g. JSON mode where the model supports it).
 */
type Provider = { name: string; url: string; model: string; key: string | undefined; minGapMs: number; extra?: Record<string, unknown> };

function providers(): Provider[] {
  const env = process.env;
  const list: Provider[] = [
    {
      name: "commandcode",
      minGapMs: 500,
      url: "https://api.commandcode.ai/provider/v1/chat/completions",
      // The free Beam tier ended in December 2026, so there is no default model: set COMMAND_CODE_MODEL to
      // use it. Glyph Cluster (free, 1000 requests a day) doesn't take JSON mode; paid models draw on credits.
      model: env.COMMAND_CODE_MODEL ?? "",
      key: env.COMMAND_CODE_MODEL ? env.COMMAND_CODE_API_KEY : undefined,
      extra: env.COMMAND_CODE_MODEL?.startsWith("reflection/") ? { response_format: { type: "json_object" } } : undefined,
    },
    {
      name: "gemini",
      minGapMs: 4500,
      url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      model: env.GEMINI_MODEL ?? "gemini-3.5-flash",
      key: env.GEMINI_API_KEY,
    },
    {
      name: "groq",
      minGapMs: 2500,
      url: "https://api.groq.com/openai/v1/chat/completions",
      model: env.GROQ_MODEL ?? "openai/gpt-oss-120b",
      key: env.GROQ_API_KEY,
    },
    {
      name: "nvidia",
      minGapMs: 1500,
      url: "https://integrate.api.nvidia.com/v1/chat/completions",
      model: env.NVIDIA_MODEL ?? "nvidia/nemotron-3.5-lightning-30b-a3b",
      key: env.NVIDIA_API_KEY,
    },
    {
      name: "openrouter",
      minGapMs: 3500,
      url: "https://openrouter.ai/api/v1/chat/completions",
      // "openrouter/free" routes to whichever free model is up; slower (~10 s) but resilient.
      model: env.OPENROUTER_MODEL ?? "openrouter/free",
      key: env.OPENROUTER_API_KEY,
    },
    {
      name: "mistral",
      minGapMs: 1500,
      url: "https://api.mistral.ai/v1/chat/completions",
      // Free "Experiment" keys hit 429 on small/medium quickly; ministral answers reliably.
      model: env.MISTRAL_MODEL ?? "ministral-14b-latest",
      key: env.MISTRAL_API_KEY,
    },
    {
      name: "cloudflare",
      minGapMs: 1000,
      url: `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/v1/chat/completions`,
      model: env.CLOUDFLARE_MODEL ?? "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      key: env.CLOUDFLARE_ACCOUNT_ID ? env.CLOUDFLARE_AI_TOKEN : undefined,
    },
  ];
  const only = env.LLM_PROVIDERS?.split(",").map((s) => s.trim());
  return list.filter((p) => p.key && (!only || only.includes(p.name)));
}

export function llmAvailable(): boolean {
  return providers().length > 0;
}

/** Providers that ran out of quota (or kept failing) are skipped for the rest of the run. */
const exhausted = new Set<string>();
/** Failures in a row per provider (timeouts, 5xx, bad replies); a success resets it. */
const strikes = new Map<string, number>();
const MAX_STRIKES = 3;
const lastCall = new Map<string, number>();
/** Provider names in the order they are asked; a rate-limited one moves to the back until it has cooled down. */
const queue: string[] = [];
const coolUntil = new Map<string, number>();

function queued(): Provider[] {
  const list = providers();
  for (const p of list) if (!queue.includes(p.name)) queue.push(p.name);
  return queue.map((n) => list.find((p) => p.name === n)).filter((p): p is Provider => Boolean(p));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Seconds to wait from a 429: Retry-After header, Gemini's retryDelay, or "try again in 12.3s" text. */
function retryAfter(res: Response, body: string): number | null {
  const header = Number(res.headers.get("retry-after"));
  if (header > 0) return header;
  const m = body.match(/retryDelay"?\s*:\s*"([\d.]+)s"/) ?? body.match(/(?:try again|retry) in ([\d.]+)\s*s/i);
  return m ? Number(m[1]) : null;
}

const isDailyQuota = (body: string) => /per ?day|daily|PerDay|quota exceeded for.*day/i.test(body);

/** Pull the first JSON object out of a reply, tolerating ```json fences and chatter around it. */
function extractJSON(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in reply");
  return JSON.parse(text.slice(start, end + 1));
}

export async function chatJSON<T>(
  system: string,
  user: string,
  schema: z.ZodType<T>,
): Promise<{ data: T; provider: string } | null> {
  const failed = new Set<string>();
  const limited = new Map<string, number>(); // per-minute 429s in this call
  for (;;) {
    const p = queued().find((q) => !exhausted.has(q.name) && !failed.has(q.name));
    if (!p) return null;
    const wait = Math.max((lastCall.get(p.name) ?? 0) + p.minGapMs, coolUntil.get(p.name) ?? 0) - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall.set(p.name, Date.now());
    try {
      const res = await fetch(p.url, {
        method: "POST",
        headers: { authorization: `Bearer ${p.key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: p.model,
          temperature: 0,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          ...p.extra,
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (res.status === 429) {
        const text = await res.text();
        const secs = retryAfter(res, text);
        const hits = (limited.get(p.name) ?? 0) + 1;
        limited.set(p.name, hits);
        if (isDailyQuota(text) || (secs ?? 20) > 90 || hits === 3) {
          exhausted.add(p.name);
          console.warn(`  [llm] ${p.name}: quota exhausted, skipping for this run`);
          continue;
        }
        // Don't sit out the limit: the next provider answers now, this one waits at the back.
        coolUntil.set(p.name, Date.now() + (secs ?? 20) * 1000 + 500);
        queue.splice(queue.indexOf(p.name), 1);
        queue.push(p.name);
        console.warn(`  [llm] ${p.name}: rate limited for ${Math.ceil(secs ?? 20)} s, moved to the back of the queue`);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        // Bad key or a plan that ended: it won't answer later in this run either.
        exhausted.add(p.name);
        console.warn(`  [llm] ${p.name}: HTTP ${res.status}, skipping for this run: ${(await res.text()).trim().slice(0, 160)}`);
        continue;
      }
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`); // overloaded: try the next provider
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      // Some gateways pass raw control characters through inside strings, which JSON.parse rejects.
      const raw = (await res.text()).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ");
      const body = JSON.parse(raw) as { choices?: { message?: { content?: string } }[] };
      const parsed = schema.safeParse(extractJSON(body.choices?.[0]?.message?.content ?? ""));
      if (!parsed.success) throw new Error(`reply failed validation: ${parsed.error.issues[0]?.message}`);
      strikes.delete(p.name);
      return { data: parsed.data, provider: `${p.name}/${p.model}` };
    } catch (err) {
      failed.add(p.name);
      const n = (strikes.get(p.name) ?? 0) + 1;
      strikes.set(p.name, n);
      if (n >= MAX_STRIKES) {
        exhausted.add(p.name);
        console.warn(`  [llm] ${p.name}: ${(err as Error).message} (${n} failures in a row, skipping for this run)`);
      } else console.warn(`  [llm] ${p.name}: ${(err as Error).message}`);
    }
  }
}
/**
 * Ask Gemini with Google Search grounding and return the answer text. Grounding may need a billed
 * Google AI project (free keys get 429 RESOURCE_EXHAUSTED); in that case the source just yields nothing.
 * Used only to surface candidate URLs; everything it returns is re-verified against GitHub.
 */
export async function groundedSearch(prompt: string): Promise<string | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const model = process.env.GEMINI_SEARCH_MODEL ?? process.env.GEMINI_MODEL ?? "gemini-3.5-flash";
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }] }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    console.warn(`  [search] gemini: HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return null;
  }
  const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  return body.candidates?.[0]?.content?.parts?.map((x) => x.text ?? "").join("\n") ?? null;
}
