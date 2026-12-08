"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/*
 * Voice mode for Nora.
 * Listening: the browser's own speech recognition (Chrome, Edge, Safari on Mac, iPad and iPhone).
 * Speaking: /api/nora/tts, which streams a neural voice from the agent; the browser's own voice
 * (speechSynthesis) fills in if that fails.
 *
 * What makes it hold up over a whole conversation, not just one question:
 *  - unlock() runs inside the member's first tap on the page (opening the chat), never the mic tap.
 *    iPad and iPhone Safari only let a page play sound it started from a tap, so one audio element
 *    is "blessed" there and reused for every sentence. Doing it on the mic tap would start audio at
 *    the same moment as the mic, and iOS then ends recognition within a second.
 *  - Recognition runs in continuous mode: iOS Safari otherwise gives up after a short pause. The
 *    silence timer below decides when the member has finished.
 *  - Listening ends after a short silence even if the browser never marks a result final (iOS
 *    Safari often doesn't, and then never ends on its own).
 *  - A listen that hears nothing (silence, "no-speech") quietly starts again, a few times.
 *  - When the browser refuses to listen without a fresh tap (iOS between turns), or after a long
 *    silence, the state becomes "paused" and the mic asks for a tap instead of going dead.
 *  - Errors are reported in plain words (mic blocked, no voice service in this browser).
 */

type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export type VoiceState = "idle" | "listening" | "speaking" | "paused";

type Clip = { text: string; audio?: Promise<Blob | null>; abort?: AbortController };

/** How long a pause in speech ends the turn. */
const SILENCE_MS = 1300;
/** How long to wait for any speech before trying again. */
const NOTHING_MS = 8000;
/** Empty listens in a row before pausing (about half a minute of silence). */
const MAX_EMPTY = 3;

// 0.05s of silence, played inside the member's tap to unlock audio on iOS.
const SILENT_WAV =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACAgICA";

const ERRORS: Record<string, string> = {
  "not-allowed": "The microphone is blocked. Allow it for this site in your browser settings, then tap the mic.",
  "service-not-allowed": "This browser doesn't allow voice input here. Try Safari or Chrome.",
  "audio-capture": "No microphone was found.",
  network: "This browser can't reach its speech service. Try Safari or Chrome.",
  "language-not-supported": "Voice input isn't available in English on this device.",
};

export function useVoice({ onInterim, onFinal }: { onInterim: (text: string) => void; onFinal: (text: string) => void }) {
  const [supported, setSupported] = useState(false);
  const [state, setState] = useState<VoiceState>("idle");
  const [notice, setNotice] = useState("");
  const rec = useRef<Recognition | null>(null);
  const queue = useRef<Clip[]>([]);
  const running = useRef(false);
  const release = useRef<(() => void) | null>(null); // ends the clip that is playing now
  const waiters = useRef<(() => void)[]>([]);
  const cb = useRef({ onInterim, onFinal });
  cb.current = { onInterim, onFinal };
  const player = useRef<HTMLAudioElement | null>(null); // one element plays every sentence
  const heard = useRef(false); // recognition has worked at least once in this page
  const empty = useRef(0); // empty listens in a row
  const synthUnlocked = useRef(false);
  const [debug, setDebug] = useState(""); // last recognition outcome, shown with ?voicedebug
  const timers = useRef<number[]>([]);

  useEffect(() => setSupported(!!recognitionCtor()), []);

  const clearTimers = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };

  const getPlayer = () => {
    if (!player.current) {
      const el = new Audio();
      el.setAttribute("playsinline", "");
      el.preload = "auto";
      player.current = el;
    }
    return player.current;
  };

  /** Call inside the member's tap: lets later sentences play on iPad and iPhone. */
  const unlock = useCallback(() => {
    const el = getPlayer();
    if (!el.dataset.unlocked) {
      el.src = SILENT_WAV;
      el.play().then(() => (el.dataset.unlocked = "1")).catch(() => {});
    }
    try {
      // the fallback voice needs the same blessing
      if (!synthUnlocked.current && window.speechSynthesis && !window.speechSynthesis.speaking) {
        synthUnlocked.current = true;
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(""));
      }
    } catch {}
  }, []);

  // Each sentence is fetched whole as soon as it is queued next.
  const prep = (c: Clip | undefined) => {
    if (!c || c.audio) return;
    c.abort = new AbortController();
    c.audio = fetch(`/api/nora/tts?text=${encodeURIComponent(c.text)}`, { signal: c.abort.signal })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => (b && b.size > 0 ? b : null))
      .catch(() => null);
  };

  /** The browser's own voice, when the neural one couldn't be fetched or played. */
  const speakFallback = (text: string, c: Clip) =>
    new Promise<void>((done) => {
      const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
      if (!synth || c.abort?.signal.aborted) return done();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "en-US";
      u.onend = u.onerror = () => done();
      release.current = () => {
        synth.cancel();
        done();
      };
      synth.speak(u);
    });

  const run = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    while (queue.current.length) {
      const c = queue.current[0];
      prep(c);
      prep(queue.current[1]); // stay one sentence ahead
      setState("speaking");
      const blob = await c.audio;
      if (queue.current[0] !== c) continue; // cut off while loading
      let played = false;
      if (blob) {
        const url = URL.createObjectURL(blob);
        const el = getPlayer();
        el.src = url;
        played = await new Promise<boolean>((done) => {
          release.current = () => done(true);
          el.onended = () => done(true);
          el.onerror = () => done(false);
          el.play().catch(() => done(false));
        });
        URL.revokeObjectURL(url);
      }
      if (!played && queue.current[0] === c) await speakFallback(c.text, c);
      release.current = null;
      if (queue.current[0] === c) queue.current.shift();
    }
    running.current = false;
    setState((s) => (s === "speaking" ? "idle" : s));
    waiters.current.splice(0).forEach((f) => f());
  }, []);

  const stopListening = useCallback(() => {
    clearTimers();
    const r = rec.current;
    rec.current = null;
    r?.abort();
    setState((s) => (s === "listening" || s === "paused" ? "idle" : s));
  }, []);

  const stopSpeaking = useCallback(() => {
    for (const c of queue.current) c.abort?.abort();
    queue.current = [];
    // leave the tap's silent unlock clip alone so iOS keeps the element blessed
    if (player.current && player.current.src !== SILENT_WAV) player.current.pause();
    try {
      window.speechSynthesis?.cancel();
    } catch {}
    release.current?.();
  }, []);

  /**
   * Listen for one thing said. `fromTap`: called inside the member's tap (resets the silence count).
   * Ends after a short silence and hands the words to onFinal; hearing nothing, it tries again.
   */
  const listen = useCallback(
    (fromTap = false) => {
      const Ctor = recognitionCtor();
      if (!Ctor) return;
      if (fromTap) empty.current = 0; // no audio here: see unlock()
      stopSpeaking();
      clearTimers();
      const old = rec.current;
      rec.current = null;
      old?.abort();
      setNotice("");

      const r = new Ctor();
      r.lang = "en-US";
      r.interimResults = true;
      r.continuous = true; // iOS ends a non-continuous listen after a short pause
      let final = "";
      let interim = "";
      let error = "";
      let ended = false;
      const began = Date.now();

      const later = (ms: number, fn: () => void) => timers.current.push(window.setTimeout(fn, ms));

      const finish = () => {
        if (ended) return;
        ended = true;
        clearTimers();
        if (rec.current !== r) return; // replaced or stopped
        rec.current = null;
        const said = (final + " " + interim).replace(/\s+/g, " ").trim();
        setDebug(`${fromTap ? "tap" : "auto"} · ${Date.now() - began}ms · ${error || "no error"} · ${said ? "heard" : "nothing"}`);
        if (said) {
          heard.current = true;
          empty.current = 0;
          setState("idle");
          cb.current.onFinal(said);
          return;
        }
        // "not-allowed" on a restart Nora made by herself means "needs a tap" (iOS), not a blocked mic
        if (error && ERRORS[error] && !(error === "not-allowed" && (heard.current || !fromTap))) {
          setNotice(ERRORS[error]);
          setState("paused");
          return;
        }
        // Refused without a fresh tap (iOS between turns), or silence for too long: wait for a tap.
        if (error === "not-allowed" || ++empty.current >= MAX_EMPTY) {
          setState("paused");
          return;
        }
        // heard nothing: listen again
        setState("listening");
        later(250, () => {
          if (!rec.current) listenRef.current(false);
        });
      };

      // stop() makes the browser hand over what it has; if it never says it ended, finish anyway
      const wrapUp = () => {
        try {
          r.stop();
        } catch {}
        later(1200, () => {
          try {
            r.abort();
          } catch {}
          finish();
        });
      };

      r.onresult = (e) => {
        let live = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          if (res.isFinal) final += res[0].transcript;
          else live += res[0].transcript;
        }
        interim = live;
        cb.current.onInterim((final + " " + interim).replace(/\s+/g, " ").trim());
        clearTimers();
        later(SILENCE_MS, wrapUp);
      };
      r.onerror = (e) => {
        error = e.error;
      };
      r.onend = finish;

      rec.current = r;
      setState("listening");
      later(NOTHING_MS, wrapUp);
      try {
        r.start();
      } catch {
        error = "not-allowed";
        finish();
      }
    },
    [stopSpeaking],
  );
  const listenRef = useRef(listen);
  listenRef.current = listen;

  /** Queue one sentence; it plays after the ones before it. */
  const say = useCallback(
    (text: string) => {
      const t = text.trim();
      if (!t) return;
      queue.current.push({ text: t });
      if (queue.current.length <= 2) prep(queue.current[queue.current.length - 1]);
      run();
    },
    [run],
  );

  /** Resolves once everything queued has been spoken (or cut off). */
  const finished = useCallback(
    () => (running.current || queue.current.length ? new Promise<void>((r) => waiters.current.push(r)) : Promise.resolve()),
    [],
  );

  const stopAll = useCallback(() => {
    stopListening();
    stopSpeaking();
    setNotice("");
    setState("idle");
  }, [stopListening, stopSpeaking]);

  useEffect(() => stopAll, [stopAll]);

  return { supported, state, notice, debug, listen, stopListening, say, stopSpeaking, finished, stopAll, unlock };
}

/**
 * Cuts streamed text into speakable sentences. Feed it deltas with push(); it hands back
 * each sentence as soon as it ends (". ", "! ", "? "), and flush() returns the remainder.
 */
export function sentenceSplitter() {
  let buf = "";
  return {
    push(delta: string): string[] {
      buf += delta;
      const out: string[] = [];
      // a sentence ends at . ! ? (optionally followed by a quote) and then whitespace; "3.5 g" never matches
      let m: RegExpMatchArray | null;
      while ((m = buf.match(/^([\s\S]*?[.!?…]["”’)]?)\s+/))) {
        out.push(m[1]);
        buf = buf.slice(m[0].length);
      }
      return out;
    },
    flush(): string {
      const rest = buf;
      buf = "";
      return rest;
    },
  };
}
