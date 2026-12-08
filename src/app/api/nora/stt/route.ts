// Speech to text for voice mode in browsers without built-in speech recognition (Chrome, Firefox
// and Edge on iPad and iPhone, Firefox on desktop). The page records what the member said and
// posts the audio here; OpenAI transcribes it. The key stays on the server (OPENAI_API_KEY).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 3_000_000; // ~30s of compressed speech; Vercel's request limit is 4.5 MB
const MODEL = process.env.NORA_STT_MODEL || "gpt-4o-mini-transcribe";
// Shop words the transcriber should spell the way the catalog does.
const PROMPT = "A customer talking to Nora, a cannabis shop concierge: flower, pre-rolls, vapes, edibles, gummies, concentrates, topicals, indica, sativa, hybrid, THC, CBD, CBN, Copperstate.";

const LIMIT = 40; // clips per visitor per window
const WINDOW_MS = 10 * 60_000;
const seen = new Map<string, number[]>();

function allowed(ip: string) {
  const now = Date.now();
  const recent = (seen.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= LIMIT) return false;
  seen.set(ip, [...recent, now]);
  return true;
}

const EXT: Record<string, string> = { "audio/mp4": "mp4", "audio/x-m4a": "m4a", "audio/aac": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav", "audio/mpeg": "mp3" };

export async function POST(req: Request) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return Response.json({ message: "Voice transcription isn't set up (OPENAI_API_KEY)." }, { status: 503 });

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "local";
  if (!allowed(ip)) return Response.json({ message: "Too much voice input from here. Try again in a few minutes." }, { status: 429 });

  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("audio/")) return Response.json({ message: "Expected audio." }, { status: 415 });
  const audio = await req.arrayBuffer();
  if (audio.byteLength < 500) return Response.json({ text: "" });
  if (audio.byteLength > MAX_BYTES) return Response.json({ message: "That was too long. Try a shorter message." }, { status: 413 });

  const form = new FormData();
  form.append("file", new Blob([audio], { type }), `speech.${EXT[type] ?? "webm"}`);
  form.append("model", MODEL);
  form.append("language", "en");
  form.append("prompt", PROMPT);
  form.append("response_format", "json");

  try {
    const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) {
      console.error("stt failed", r.status, (await r.text().catch(() => "")).slice(0, 300));
      return Response.json({ message: "Couldn't make out the audio. Try again." }, { status: 502 });
    }
    const body = (await r.json()) as { text?: string };
    return Response.json({ text: (body.text ?? "").trim() }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ message: "Couldn't make out the audio. Try again." }, { status: 502 });
  }
}
