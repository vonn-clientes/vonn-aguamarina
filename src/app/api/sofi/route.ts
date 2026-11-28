import { NextResponse } from "next/server";
import { insertRow } from "@/lib/db";
import { aiChat } from "@/lib/ai";
import { fallbackReply, fold, getPublicSite, systemPrompt, type ChatMsg } from "@/lib/sofi";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// Límite sencillo por IP (en memoria): alcanza para frenar abusos básicos.
const hits = new Map<string, number[]>();
function limited(ip: string) {
  const now = Date.now();
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) {
    // Limpia solo las IP sin actividad reciente (no borra a todos de golpe).
    for (const [k, v] of hits) if (!v.some((t) => now - t < 10 * 60_000)) hits.delete(k);
  }
  return arr.length > 30;
}

let lastErr = "";
type Provider = { base: string; key: string; model: string };
// Hasta tres proveedores/modelos de IA gratuitos compatibles con el formato OpenAI (Groq, Google Gemini, OpenRouter, etc.).
function providers(): Provider[] {
  const out: Provider[] = [];
  for (const s of ["", "_2", "_3"]) {
    const key = process.env[`SOFI_API_KEY${s}`];
    const base = process.env[`SOFI_BASE_URL${s}`];
    const model = process.env[`SOFI_MODEL${s}`];
    if (key && base && model) out.push({ base: base.replace(/\/$/, ""), key, model });
  }
  return out;
}

async function ask(p: Provider, system: string, messages: ChatMsg[]): Promise<string | null> {
  try {
    const res = await fetch(`${p.base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${p.key}` },
      body: JSON.stringify({ model: p.model, temperature: 0.5, max_tokens: 900, ...(p.model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}), messages: [{ role: "system", content: system }, ...messages] }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) { lastErr = `${p.model}:${res.status}`; return null; }
    const j = await res.json();
    const t = j?.choices?.[0]?.message?.content;
    if (!(typeof t === "string" && t.trim())) lastErr = `${p.model}:vacio`;
    return typeof t === "string" && t.trim() ? t.trim() : null;
  } catch (e) {
    lastErr = `${p.model}:${e instanceof Error ? e.name : "err"}`;
    return null;
  }
}

function asksAboutVonn(t: string): boolean {
  const q = fold(t);
  return /\bvonn\b|quien (hizo|creo|armo|desarrollo|diseno|programo|hace) (esta|la|el|este)|quien (esta )?(detras|hizo)|(hacer|armar|crear|tener|necesito|quiero|quisiera|diseñar|disenar|desarrollar)[^.?!]{0,25}(pagina|sitio|web|tienda online|sistema de turnos|app)\b|desarrollador|programador|agencia web|diseno web|pagina web para mi/.test(q);
}

// Solo se aceptan pedidos que vienen desde la propia página (evita que otros sitios usen a Sofi).
function sameOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    const host = new URL(origin).host;
    return host === new URL(req.url).host || host === "aguamarina.vonn.com.ar" || host.endsWith(".vercel.app") || host.endsWith(".workers.dev") || host.startsWith("localhost");
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "anon";
  if (limited(ip)) return NextResponse.json({ reply: "Uf, me escribiste muchísimo 😅 Probá en unos minutos o escribile directo a Ingrid por WhatsApp.", mentioned: [] });

  let body: { messages?: ChatMsg[]; name?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "bad" }, { status: 400 }); }
  const messages = (body.messages ?? [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }));
  if (!messages.length || messages[messages.length - 1].role !== "user") return NextResponse.json({ error: "bad" }, { status: 400 });
  const name = (body.name ?? "").replace(/[^\p{L}\p{N} .'-]/gu, "").trim().slice(0, 30) || null;

  const lastText = messages[messages.length - 1].content;
  if (asksAboutVonn(lastText)) {
    return NextResponse.json({
      reply: "Esta página la hizo VONN, un estudio de software de Concepción del Uruguay que crea webs, sistemas de turnos y asistentes como yo para comercios y profesionales 💙 Si querés una página o un sistema para tu negocio, acá te dejo su ficha.",
      mentioned: [],
      card: "vonn",
      via: "rule",
    });
  }

  const site = await getPublicSite();
  if (!site) return NextResponse.json({ reply: "Ahora no puedo consultar el catálogo. Escribile a Ingrid por WhatsApp 💙", mentioned: [] });

  const system = systemPrompt(site, name);
  let text: string | null = null;
  // 1) IA de Cloudflare (los datos no salen de la cuenta). 2) Proveedores externos, si hay.
  const viaCf = await aiChat([{ role: "system", content: system }, ...messages], { temperature: 0.5, maxTokens: 900, timeoutMs: 12_000 });
  if (viaCf?.content && viaCf.content.trim()) text = viaCf.content.trim();
  if (!text) for (const p of providers()) { text = await ask(p, system, messages); if (text) break; }

  // Opinión dejada por chat: se guarda OCULTA para que Ingrid la apruebe desde el panel.
  let savedReview = false;
  if (text) {
    const rm = text.match(/\[\[\s*resena\s*:\s*([^|\]]*)\|\s*([1-5])\s*\|\s*([^|\]]+)(?:\|\s*([^\]]*))?\]\]/i);
    if (rm) {
      // Si no hay tratamiento claro ("general"), la opinión se guarda en el primer tratamiento y se muestra como opinión del gabinete.
      const picked = [...site.services, ...site.products].find((i) => fold(i.name) === fold(rm[1].trim())) ?? null;
      const comment = rm[3].trim().slice(0, 600);
      const author = (rm[4] ?? "").replace(/[^\p{L}\p{N} .'-]/gu, "").trim().slice(0, 40) || name || "Clienta";
      if (comment.length >= 5) {
        const base = { tenant_id: site.tenant.id, author, rating: Number(rm[2]), comment, visible: false };
        let ok = false;
        try {
          await insertRow("reviews", { ...base, item_id: picked?.id ?? null });
          ok = true;
        } catch {
          const fallback = site.services[0] ?? site.products[0];
          // Si la base todavía exige un tratamiento, usa el primero del catálogo.
          if (!picked && fallback) {
            try { await insertRow("reviews", { ...base, item_id: fallback.id }); ok = true; } catch {}
          }
        }
        savedReview = ok;
      }
    }
  }

  const names = [...site.services, ...site.products].map((i) => i.name).concat(site.promos.map((p) => p.title));
  let reply: string, mentioned: string[];
  if (text) {
    const m = text.match(/\[\[\s*interes\s*:\s*([^\]]*)\]\]/i);
    reply = text.replace(/\[\[[^\]]*\]\]/g, "").replace(/[*_#`]+/g, "").trim();
    const tagged = m ? m[1].split(";").map((s) => s.trim()).filter(Boolean) : [];
    mentioned = names.filter((n) => tagged.some((t) => fold(t) === fold(n)));
  } else {
    ({ reply, mentioned } = fallbackReply(site, messages[messages.length - 1].content, name));
  }
  return NextResponse.json({ reply, mentioned, via: text ? "ai" : "fallback", ...(savedReview ? { review: true } : {}) });
}

