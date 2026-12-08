// One sentence of Nora's reply as MP3, streamed so the <audio> element starts on the first bytes.
// OpenAI's voice when OPENAI_API_KEY is set: about 1 second to first audio. Otherwise (or if it
// fails) the agent's free Microsoft voice (edge-tts), which often takes 5–10 seconds from Vercel.
// NORA_TTS=edge forces the free voice.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { agentFetch } from "@/lib/agent/upstream";

const VOICE = process.env.NORA_OPENAI_VOICE || "coral";
const MODEL = process.env.NORA_TTS_MODEL || "gpt-4o-mini-tts";
const STYLE =
  "Warm, relaxed and friendly, like a knowledgeable concierge chatting with a guest. Natural conversational pace, a little brisk, never salesy.";

const audioHeaders = { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" };

async function openai(text: string, signal: AbortSignal) {
  const key = process.env.OPENAI_API_KEY;
  if (!key || (process.env.NORA_TTS ?? "").toLowerCase() === "edge") return null;
  try {
    const r = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, voice: VOICE, input: text, instructions: STYLE, response_format: "mp3" }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!r.ok || !r.body) {
      console.error("openai tts failed", r.status, (await r.text().catch(() => "")).slice(0, 200));
      return null;
    }
    return new Response(r.body, { headers: audioHeaders });
  } catch {
    return null;
  }
}

// GET (?text=...) so an <audio> element can stream it.
export async function GET(req: Request) {
  const text = (new URL(req.url).searchParams.get("text") ?? "").slice(0, 800).trim();
  if (!text) return new Response(null, { status: 204 });

  const fast = await openai(text, req.signal);
  if (fast) return fast;

  try {
    const upstream = await agentFetch(`/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: req.signal,
    });
    return new Response(upstream.body, { status: upstream.status, headers: audioHeaders });
  } catch {
    return Response.json({ message: "The concierge service isn't running. Start it with npm run agent, or check NORA_AGENT_URL." }, { status: 502 });
  }
}
