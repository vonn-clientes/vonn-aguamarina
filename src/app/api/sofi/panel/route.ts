import { NextResponse } from "next/server";
import { getMembership } from "@/lib/auth";
import { query } from "@/lib/db";
import { aiChat, aiDisponible } from "@/lib/ai";
import { isWrite, panelPrompt, runTool, TOOLS, type PendingAction } from "@/lib/sofi-panel";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Msg = { role: string; content?: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[]; tool_call_id?: string };

export async function POST(req: Request) {
  const m = await getMembership();
  if (!m) return NextResponse.json({ error: "auth" }, { status: 401 });

  let body: { messages?: { role: string; content: string }[] };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "bad" }, { status: 400 }); }
  const history = (body.messages ?? [])
    .filter((x) => (x.role === "user" || x.role === "assistant") && typeof x.content === "string")
    .slice(-16)
    .map((x) => ({ role: x.role, content: x.content.slice(0, 2500) }));
  if (!history.length || history[history.length - 1].role !== "user") return NextResponse.json({ error: "bad" }, { status: 400 });

  const cat = await query<{ name: string; price: number | null; duration_minutes: number | null }>(
    "select name, price, duration_minutes from catalog_items where tenant_id = $1 and active = true order by sort_order limit 80",
    [m.tenant.id],
  );
  const catalog = cat.map((x) => `- ${x.name}${x.price ? ` · $${x.price}` : ""}${x.duration_minutes ? ` · ${x.duration_minutes} min` : ""}`).join("\n") || "(sin cargar)";
  const msgs: Msg[] = [{ role: "system", content: panelPrompt(m.tenant.business_name || "Aguamarina", catalog) }, ...history];

  const ctx = { tenantId: m.tenant.id };
  const pending: PendingAction[] = [];
  // En el panel se usa SOLO la IA de Cloudflare: acá viajan datos de clientas (nombres, teléfonos, turnos, caja)
  // y no deben ir a proveedores externos gratuitos.
  if (!aiDisponible()) return NextResponse.json({ reply: "Todavía no tengo mi cerebro conectado 😅", pending: [] });

  for (let step = 0; step < 5; step++) {
    let out: Msg | null = null;
    out = await aiChat(msgs, { temperature: 0.3, maxTokens: 1600, tools: TOOLS as unknown[], timeoutMs: 40_000, effort: "medium" });
    if (!out) return NextResponse.json({ reply: "Uy, no pude pensar ahora mismo. Probá de nuevo en un ratito 💙", pending });
    const calls = out.tool_calls ?? [];
    if (!calls.length) {
      const reply = (out.content ?? "").replace(/[*#`]+/g, "").trim();
      return NextResponse.json({ reply: reply || (pending.length ? "Lo dejé preparado, revisalo abajo y confirmalo 👇" : "Listo 💙"), pending });
    }
    msgs.push({ role: "assistant", content: out.content ?? "", tool_calls: calls });
    for (const tc of calls) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
      let result: unknown;
      try {
        const r = await runTool(tc.function.name, args, ctx);
        result = r.result;
        if (r.pending && isWrite(tc.function.name)) pending.push(r.pending);
      } catch (e) {
        result = { error: e instanceof Error ? e.message : "error" };
      }
      msgs.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 6000) });
    }
  }
  return NextResponse.json({ reply: pending.length ? "Lo dejé preparado, revisalo abajo y confirmalo 👇" : "Me enredé un poco, ¿me lo pedís de otra forma?", pending });
}
