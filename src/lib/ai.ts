import { getCloudflareContext } from "@opennextjs/cloudflare";

// IA de Cloudflare (Workers AI, binding "AI"): los datos no salen de la cuenta de Cloudflare de VONN.
// Si el binding no existe (por ejemplo en otro hosting), devuelve null y las rutas usan los proveedores externos de siempre.
export type AiMsg = {
  role: string;
  content?: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

type AiBinding = { run: (model: string, input: Record<string, unknown>) => Promise<unknown> };
const MODELOS = ["@cf/openai/gpt-oss-120b", "@cf/openai/gpt-oss-20b"];

function binding(): AiBinding | null {
  try {
    const env = getCloudflareContext().env as unknown as { AI?: AiBinding };
    return env?.AI ?? null;
  } catch {
    return null;
  }
}

export const aiDisponible = () => binding() !== null;

// Acepta las dos formas de respuesta que puede devolver Workers AI (chat completions o responses).
function normalizar(r: unknown): AiMsg | null {
  const o = r as Record<string, unknown> | null;
  if (!o) return null;
  const choices = o.choices as { message?: AiMsg }[] | undefined;
  if (choices?.[0]?.message) return choices[0].message;
  const output = o.output as Record<string, unknown>[] | undefined;
  if (Array.isArray(output)) {
    let text = "";
    const calls: NonNullable<AiMsg["tool_calls"]> = [];
    for (const it of output) {
      if (it.type === "message") {
        for (const c of (it.content as { type?: string; text?: string }[]) ?? []) if (typeof c.text === "string") text += c.text;
      } else if (it.type === "function_call") {
        calls.push({
          id: String(it.call_id ?? it.id ?? `call_${calls.length}`),
          type: "function",
          function: { name: String(it.name), arguments: typeof it.arguments === "string" ? it.arguments : JSON.stringify(it.arguments ?? {}) },
        });
      }
    }
    return { role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) };
  }
  if (typeof o.response === "string") return { role: "assistant", content: o.response };
  return null;
}

export async function aiChat(
  messages: AiMsg[],
  opts: { temperature: number; maxTokens: number; tools?: unknown[]; timeoutMs: number; effort?: "low" | "medium" | "high" },
): Promise<AiMsg | null> {
  const ai = binding();
  if (!ai) return null;
  for (const model of MODELOS) {
    try {
      const out = await Promise.race([
        ai.run(model, {
          messages,
          temperature: opts.temperature,
          max_tokens: opts.maxTokens,
          reasoning_effort: opts.effort ?? "low",
          ...(opts.tools ? { tools: opts.tools, tool_choice: "auto" } : {}),
        }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), opts.timeoutMs)),
      ]);
      const msg = normalizar(out);
      if (msg && ((typeof msg.content === "string" && msg.content.trim()) || msg.tool_calls?.length)) return msg;
    } catch {
      /* prueba el siguiente modelo */
    }
  }
  return null;
}
