// One sentence of Nora's reply as MP3, streamed so the <audio> element starts on the first bytes.
// Nora's voice is the agent's Microsoft voice (edge-tts, en-IE Emily). NORA_TTS=openai switches to
// OpenAI's voice and NORA_TTS=deepgram to Deepgram Flux (both faster to start, but a different
// voice); either falls back to Emily if it fails.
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
  if (!key || (process.env.NORA_TTS ?? "").toLowerCase() !== "openai") return null;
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

// Deepgram's conversational Flux voices (v2). Speed 1 = natural pace; expressivity 0..1.
const DG_VOICE = process.env.NORA_DEEPGRAM_VOICE || "flux-sienna-en";
const DG_SPEED = process.env.NORA_DEEPGRAM_SPEED || "1";
const DG_EXPRESSIVITY = process.env.NORA_DEEPGRAM_EXPRESSIVITY || "0";

async function deepgram(text: string, signal: AbortSignal) {
  const key = process.env.DEEPGRAM_API_KEY;
  if (!key || (process.env.NORA_TTS ?? "").toLowerCase() !== "deepgram") return null;
  const qs = new URLSearchParams({ model: DG_VOICE, speed: DG_SPEED, expressivity: DG_EXPRESSIVITY });
  // give up if it hasn't started answering in 8s (the audio itself streams for as long as it takes)
  const slow = new AbortController();
  const timer = setTimeout(() => slow.abort(), 8000);
  try {
    const r = await fetch(`https://api.deepgram.com/v2/speak?${qs}`, {
      method: "POST",
      headers: { Authorization: `Token ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.any([signal, slow.signal]),
    });
    clearTimeout(timer);
    if (!r.ok || !r.body) {
      console.error("deepgram tts failed", r.status, (await r.text().catch(() => "")).slice(0, 200));
      return null;
    }
    return new Response(r.body, { headers: audioHeaders });
  } catch {
    clearTimeout(timer);
    return null;
  }
}

// GET (?text=...) so an <audio> element can stream it.
export async function GET(req: Request) {
  const text = (new URL(req.url).searchParams.get("text") ?? "").slice(0, 800).trim();
  if (!text) return new Response(null, { status: 204 });

  const fast = (await deepgram(text, req.signal)) ?? (await openai(text, req.signal));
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
