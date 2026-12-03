/**
 * Minimal Anthropic Messages client for "Ask Receipted". Bring your own key (ANTHROPIC_API_KEY, server side only).
 * The report's facts and the question are sent to Anthropic; nothing else, and the key never reaches the browser.
 * Plain fetch keeps the project free of dependencies (the feature is optional and off without a key).
 *
 * Request shape for current models: no sampling parameters (temperature is rejected), thinking stays on by default,
 * and effort "low" keeps a short gated answer cheap. max_tokens leaves room for thinking before the short JSON reply.
 * A safety decline falls back to another model server side; if every model declines, the reply is empty and the
 * answer gate withholds it.
 */
export const DEFAULT_MODEL = "claude-opus-5-5";

export function createAnthropicClient({ key, model = DEFAULT_MODEL, fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  if (!key) throw new Error("ANTHROPIC_API_KEY is missing");
  return {
    async complete({ system, messages }) {
      const r = await fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "server-side-fallback-2026-07-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({ model, max_tokens: 4000, output_config: { effort: "low" }, fallbacks: "default", system, messages }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Model request failed (${r.status}): ${body?.error?.message ?? "no details"}`);
      if (body.stop_reason === "refusal") return "";
      return (body.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
    },
  };
}
