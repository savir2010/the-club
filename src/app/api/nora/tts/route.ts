// One sentence of Nora's reply as MP3, streamed so the <audio> element starts on the first bytes.
// Nora's voice is Deepgram's Flux "Sienna" (v2), and only that: no other voice fills in. If
// Deepgram fails twice the sentence is skipped (its words still show in the chat).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Speed 1 = natural pace; expressivity 0..1.
const VOICE = process.env.NORA_DEEPGRAM_VOICE || "flux-sienna-en";
const SPEED = process.env.NORA_DEEPGRAM_SPEED || "1";
const EXPRESSIVITY = process.env.NORA_DEEPGRAM_EXPRESSIVITY || "0";

const audioHeaders = { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" };

async function speak(text: string, key: string, signal: AbortSignal) {
  const qs = new URLSearchParams({ model: VOICE, speed: SPEED, expressivity: EXPRESSIVITY });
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
    if (r.ok && r.body) return { res: r, retry: false };
    console.error("deepgram tts failed", r.status, (await r.text().catch(() => "")).slice(0, 200));
    return { res: null, retry: r.status === 429 || r.status >= 500 };
  } catch (e) {
    clearTimeout(timer);
    if (!signal.aborted) console.error("deepgram tts error", (e as Error).message);
    return { res: null, retry: !signal.aborted };
  }
}

// GET (?text=...) so an <audio> element can stream it.
export async function GET(req: Request) {
  const text = (new URL(req.url).searchParams.get("text") ?? "").slice(0, 800).trim();
  if (!text) return new Response(null, { status: 204 });
  const key = process.env.DEEPGRAM_API_KEY;
  if (!key) return Response.json({ message: "Nora's voice isn't set up (DEEPGRAM_API_KEY)." }, { status: 503 });

  const first = await speak(text, key, req.signal);
  let res = first.res;
  if (!res && first.retry) {
    await new Promise((r) => setTimeout(r, 300));
    ({ res } = await speak(text, key, req.signal));
  }
  if (!res) return Response.json({ message: "Nora's voice is unavailable right now." }, { status: 502 });
  return new Response(res.body, { headers: audioHeaders });
}
