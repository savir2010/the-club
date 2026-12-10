"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/*
 * Voice mode for Nora.
 * Listening: the browser's own speech recognition where it works (Chrome, Edge, Safari on Mac, iPad
 * and iPhone). Elsewhere (Chrome, Firefox and Edge on iPad and iPhone, Firefox on desktop) the page
 * records what was said and /api/nora/stt transcribes it (Deepgram, or OpenAI).
 * Speaking: /api/nora/tts (Deepgram, or the agent's Emily voice); the browser's own voice
 * (speechSynthesis) fills in if that fails. The first sentence streams so she starts talking on the
 * first bytes; the ones after it are fetched ahead while she speaks.
 * Interrupting: while she talks, the mic listens for the member (barge-in, see watchBargeIn). Only
 * sustained, speech-shaped sound clearly above her own echo cuts her off; a cough or her own voice
 * leaking back from the speakers shouldn't. Not on iPad/iPhone: opening the mic during playback
 * there turns the speaker down and stops Safari's recognizer, so a tap on the mic still does it.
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

/** iPad/iPhone browsers other than Safari (Chrome, Firefox, Edge…): Apple keeps speech recognition to Safari. */
function iosOtherBrowser() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return ios && /CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua);
}

/** The browser's own recognizer, where it actually works. */
const nativeOk = () => !!recognitionCtor() && !iosOtherBrowser();
/** Recording plus server transcription, for everywhere else. */
const canRecord = () =>
  typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof window !== "undefined" && typeof window.MediaRecorder !== "undefined";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const NO_VOICE = "Voice isn't available in this browser. Try Safari or Chrome; typing works here.";
const RECORD_TYPES = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
/** Longest single message when recording. */
const MAX_CLIP_MS = 30_000;

type Mic = { stream: MediaStream; ctx: AudioContext; analyser: AnalyserNode };

export type VoiceState = "idle" | "listening" | "speaking" | "paused";

/** What say() hands back: when the sentence starts playing (with roughly how long it lasts, 0 if
 * it was cut off before it played) and when it is over. Lets the chat type the words in time with her voice. */
export type Spoken = { started: Promise<number>; ended: Promise<void> };

type Clip = {
  text: string;
  audio?: Promise<Blob | null>;
  abort?: AbortController;
  start: (ms: number) => void;
  end: () => void;
} & Spoken;

function clip(text: string): Clip {
  let start!: (ms: number) => void;
  let end!: () => void;
  const started = new Promise<number>((r) => (start = r));
  const ended = new Promise<void>((r) => (end = r));
  return { text, started, ended, start, end: () => (start(0), end()) };
}

const ttsUrl = (text: string) => `/api/nora/tts?text=${encodeURIComponent(text)}`;
/** About how long a sentence takes to say, when the audio can't tell us (streamed or fallback voice). */
const estimateMs = (text: string) => Math.max(600, text.length * 55);

/** Barge-in: how long the member must keep talking over Nora before she stops. */
const BARGE_MS = 380;
/** ...at least this loud (RMS of the echo-cancelled mic)... */
const BARGE_MIN_RMS = 0.025;
/** ...and this many times louder than what the mic hears of Nora herself. */
const BARGE_OVER_ECHO = 3;
/** Share of the sound that must sit in the speech band (250–3500 Hz): rules out thumps and hiss. */
const BARGE_SPEECH_SHARE = 0.55;
/** Ignore the mic this long after each sentence starts, while echo cancellation catches up. */
const BARGE_GUARD_MS = 250;

const isIOS = () => {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
};

/** How long a pause in speech ends the turn. */
const SILENCE_MS = 900;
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

  // recording mode: the mic stays open for the whole voice session (no tap needed between turns)
  const mic = useRef<Mic | null>(null);
  const recording = useRef<{ end: (how: "keep" | "empty" | "cancel") => void } | null>(null);
  const cutCount = useRef(0); // goes up every time she is cut off
  const voiceSession = useRef(false); // listening has started and stopAll hasn't ended it
  const barge = useRef<number | null>(null); // the barge-in watcher's timer
  const clipStartedAt = useRef(0);

  useEffect(() => setSupported(nativeOk() || canRecord()), []);

  /** Tapping the mic where voice can't work: say why instead of doing nothing. */
  const explain = useCallback(() => setNotice(NO_VOICE), []);

  const closeMic = () => {
    mic.current?.stream.getTracks().forEach((t) => t.stop());
    mic.current?.ctx.close().catch(() => {});
    mic.current = null;
  };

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
      u.onstart = () => c.start(estimateMs(text));
      u.onend = u.onerror = () => done();
      release.current = () => {
        synth.cancel();
        done();
      };
      synth.speak(u);
    });

  /** The mic, opened with echo cancellation (shared with recording mode). Needs an earlier tap. */
  const openMic = async (): Promise<Mic> => {
    if (mic.current && mic.current.stream.active && mic.current.ctx.state !== "closed") return mic.current;
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = mic.current?.ctx && mic.current.ctx.state !== "closed" ? mic.current.ctx : new AC();
    ctx.resume().catch(() => {});
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    mic.current = { stream, ctx, analyser };
    return mic.current;
  };

  const stopBargeIn = () => {
    if (barge.current != null) window.clearInterval(barge.current);
    barge.current = null;
  };

  /**
   * While Nora talks, cut her off only when it's clearly the member talking: speech-shaped sound,
   * well above the echo of her own voice, held for BARGE_MS. Then listen to what they're saying.
   */
  const watchBargeIn = () => {
    if (barge.current != null || isIOS() || !voiceSession.current || !canRecord()) return;
    barge.current = -1; // opening
    openMic().then(
      (m) => {
        if (barge.current !== -1 || !running.current) return void (barge.current === -1 && (barge.current = null));
        const wave = new Float32Array(m.analyser.fftSize);
        const freq = new Float32Array(m.analyser.frequencyBinCount);
        const hz = m.ctx.sampleRate / m.analyser.fftSize;
        const lo = Math.floor(250 / hz);
        const hi = Math.ceil(3500 / hz);
        const echo: number[] = []; // recent mic levels that weren't the member: her echo plus the room
        let loud = 0; // ms of member-like sound in a row
        let quiet = 0;
        let peak = 0;
        const debugOn = typeof location !== "undefined" && location.search.includes("voicedebug");
        let lastDebug = 0;
        barge.current = window.setInterval(() => {
          if (!running.current) return stopBargeIn();
          const now = Date.now();
          m.analyser.getFloatTimeDomainData(wave);
          let sum = 0;
          for (let i = 0; i < wave.length; i++) sum += wave[i] * wave[i];
          const rms = Math.sqrt(sum / wave.length);
          m.analyser.getFloatFrequencyData(freq);
          let all = 0;
          let band = 0;
          for (let i = 1; i < freq.length; i++) {
            const p = Math.pow(10, freq[i] / 10);
            all += p;
            if (i >= lo && i <= hi) band += p;
          }
          const share = all > 0 ? band / all : 0;
          const sorted = [...echo].sort((a, b) => a - b);
          const echoLevel = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] : 0.01;
          const bar = Math.max(BARGE_MIN_RMS, echoLevel * BARGE_OVER_ECHO);
          if (debugOn && now - lastDebug > 400) {
            lastDebug = now;
            setDebug(`barge · mic ${rms.toFixed(3)} · bar ${bar.toFixed(3)} · speech ${(share * 100) | 0}% · peak ${peak.toFixed(3)}`);
          }
          if (now - clipStartedAt.current < BARGE_GUARD_MS) return;
          if (rms > bar && share > BARGE_SPEECH_SHARE) {
            loud += 50;
            quiet = 0;
            peak = Math.max(peak, rms);
          } else {
            echo.push(rms);
            if (echo.length > 30) echo.shift(); // the last 1.5 s
            quiet += 50;
            if (quiet > 150) loud = 0; // a word's gaps are fine, a real pause starts over
          }
          if (loud >= BARGE_MS) {
            stopBargeIn();
            setDebug(`barge-in · mic ${peak.toFixed(3)} over ${bar.toFixed(3)} · speech ${(share * 100) | 0}%`);
            empty.current = 0;
            listenRef.current(false); // stops her and listens
          }
        }, 50);
      },
      () => {
        barge.current = null; // no mic: tapping still interrupts
      },
    );
  };

  const run = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    while (queue.current.length) {
      const c = queue.current[0];
      prep(queue.current[1]); // fetch the next two while this one plays
      prep(queue.current[2]);
      setState("speaking");
      // Fetched ahead and ready: play that. Otherwise stream it, so she starts on the first bytes.
      let src = "";
      let blob = false;
      if (c.audio) {
        const ready = await Promise.race([c.audio, sleep(150).then(() => undefined)]);
        if (queue.current[0] !== c) continue; // cut off while loading
        if (ready) {
          src = URL.createObjectURL(ready);
          blob = true;
        } else c.abort?.abort();
      }
      if (!src) src = ttsUrl(c.text);
      const el = getPlayer();
      el.src = src;
      const played = await new Promise<boolean>((done) => {
        let began = false;
        release.current = () => done(true);
        el.onplaying = () => {
          if (began) return;
          began = true;
          clipStartedAt.current = Date.now();
          c.start(Number.isFinite(el.duration) && el.duration > 0 ? el.duration * 1000 : estimateMs(c.text));
          watchBargeIn();
        };
        el.onended = () => done(true);
        el.onerror = () => done(began);
        el.play().catch(() => done(false));
      });
      el.onplaying = el.onended = el.onerror = null;
      if (blob) URL.revokeObjectURL(src);
      if (!played && queue.current[0] === c) await speakFallback(c.text, c);
      release.current = null;
      c.end();
      if (queue.current[0] === c) queue.current.shift();
    }
    running.current = false;
    stopBargeIn();
    setState((s) => (s === "speaking" ? "idle" : s));
    waiters.current.splice(0).forEach((f) => f());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the helpers only touch refs
  }, []);

  const stopListening = useCallback(() => {
    clearTimers();
    recording.current?.end("cancel");
    const r = rec.current;
    rec.current = null;
    r?.abort();
    setState((s) => (s === "listening" || s === "paused" ? "idle" : s));
  }, []);

  const stopSpeaking = useCallback(() => {
    if (running.current || queue.current.length) cutCount.current++;
    stopBargeIn();
    for (const c of queue.current) {
      c.abort?.abort();
      c.end();
    }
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
  /** What to do after a listen that heard nothing: try again, or wait for a tap after a long silence. */
  const nothingHeard = () => {
    if (++empty.current >= MAX_EMPTY) {
      setState("paused");
      return;
    }
    setState("listening");
    timers.current.push(window.setTimeout(() => listenRef.current(false), 250));
  };

  /** Recording mode: record until a short silence, then have the server transcribe it. */
  const listenRecorded = useCallback(
    (fromTap: boolean) => {
      if (fromTap) empty.current = 0;
      stopSpeaking();
      clearTimers();
      recording.current?.end("cancel");
      setNotice("");
      setState("listening");
      const began = Date.now();

      // The audio context must be created and resumed inside the tap on iOS.
      let ctx = mic.current?.ctx;
      if (!ctx || ctx.state === "closed") {
        const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        ctx = new AC();
      }
      ctx.resume().catch(() => {});
      const audioCtx = ctx;

      let cancelled = false;
      recording.current = { end: () => (cancelled = true) }; // until the mic is open

      const open: Promise<Mic> =
        mic.current && mic.current.stream.active
          ? Promise.resolve(mic.current)
          : navigator.mediaDevices
              .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
              .then((stream) => {
                const analyser = audioCtx.createAnalyser();
                analyser.fftSize = 1024;
                audioCtx.createMediaStreamSource(stream).connect(analyser);
                mic.current = { stream, ctx: audioCtx, analyser };
                return mic.current;
              });

      open.then(
        (m) => {
          if (cancelled) return;
          const type = RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
          const recorder = new MediaRecorder(m.stream, type ? { mimeType: type } : undefined);
          const chunks: Blob[] = [];
          recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

          const buf = new Float32Array(m.analyser.fftSize);
          let floor = 0.004; // room noise, learned in the first moments
          let spoke = false;
          let lastLoud = 0;
          const started = Date.now();
          let finished = false;

          const end = (how: "keep" | "empty" | "cancel") => {
            if (finished) return;
            finished = true;
            window.clearInterval(tick);
            if (recording.current?.end === end) recording.current = null;
            recorder.onstop = async () => {
              setDebug(`record · ${Date.now() - began}ms · ${how} · ${recorder.mimeType || type || "?"}`);
              if (how === "cancel") return;
              if (how === "empty") return nothingHeard();
              cb.current.onInterim("…");
              const blob = new Blob(chunks, { type: (recorder.mimeType || type || "audio/webm").split(";")[0] });
              try {
                const r = await fetch("/api/nora/stt", { method: "POST", headers: { "Content-Type": blob.type }, body: blob });
                const body = (await r.json().catch(() => ({}))) as { text?: string; message?: string };
                if (!r.ok) {
                  cb.current.onInterim("");
                  setNotice(body.message ?? "Couldn't make out the audio. Try again.");
                  setState("paused");
                  return;
                }
                const said = (body.text ?? "").trim();
                cb.current.onInterim("");
                if (!said) return nothingHeard();
                heard.current = true;
                empty.current = 0;
                setState("idle");
                cb.current.onFinal(said);
              } catch {
                cb.current.onInterim("");
                setNotice("Couldn't reach the voice service. Check the connection and tap the mic.");
                setState("paused");
              }
            };
            try {
              recorder.stop();
            } catch {
              recorder.onstop?.(new Event("stop"));
            }
          };

          const tick = window.setInterval(() => {
            m.analyser.getFloatTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
            const rms = Math.sqrt(sum / buf.length);
            const now = Date.now();
            if (rms > Math.max(0.015, floor * 3)) {
              if (!spoke) cb.current.onInterim("Listening…");
              spoke = true;
              lastLoud = now;
            } else if (!spoke) {
              floor = floor * 0.9 + rms * 0.1;
            }
            if (spoke && now - lastLoud > SILENCE_MS) end("keep");
            else if (!spoke && now - started > NOTHING_MS) end("empty");
            else if (now - started > MAX_CLIP_MS) end("keep");
          }, 50);

          recording.current = { end };
          recorder.start(250);
        },
        (e: Error) => {
          if (cancelled) return;
          recording.current = null;
          setDebug(`record · open failed · ${e.name}`);
          setNotice(e.name === "NotAllowedError" ? ERRORS["not-allowed"] : ERRORS["audio-capture"]);
          setState("paused");
        },
      );
    },
    [stopSpeaking],
  );

  const listenNative = useCallback(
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

  /** Listen for one thing said, with whichever way this browser supports. */
  const listen = useCallback(
    (fromTap = false) => {
      voiceSession.current = true;
      if (nativeOk()) listenNative(fromTap);
      else if (canRecord()) listenRecorded(fromTap);
    },
    [listenNative, listenRecorded],
  );
  const listenRef = useRef(listen);
  listenRef.current = listen;

  /** Queue one sentence; it plays after the ones before it. */
  const say = useCallback(
    (text: string): Spoken => {
      const c = clip(text.trim());
      if (!c.text) {
        c.end();
        return c;
      }
      queue.current.push(c);
      // the first one streams when it plays; fetch the next two ahead while it does
      const n = queue.current.length;
      if (n >= 2 && n <= 3) prep(c);
      run();
      return c;
    },
    [run],
  );

  /** Resolves once everything queued has been spoken (or cut off). */
  const finished = useCallback(
    () => (running.current || queue.current.length ? new Promise<void>((r) => waiters.current.push(r)) : Promise.resolve()),
    [],
  );

  const stopAll = useCallback(() => {
    voiceSession.current = false;
    stopListening();
    stopSpeaking();
    closeMic(); // voice mode is over: let go of the microphone
    setNotice("");
    setState("idle");
  }, [stopListening, stopSpeaking]);

  useEffect(() => stopAll, [stopAll]);

  /** Times she has been cut off so far: compare before and after to tell whether a reply was interrupted. */
  const cuts = useCallback(() => cutCount.current, []);
  /** Listening right now (the browser's recognizer or a recording)? */
  const isListening = useCallback(() => !!rec.current || !!recording.current, []);
  /** Talking (or about to, with sentences queued) right now? Read from refs, so it's never a render behind. */
  const isSpeaking = useCallback(() => running.current || queue.current.length > 0, []);

  return { supported, state, notice, debug, explain, listen, stopListening, say, stopSpeaking, finished, stopAll, unlock, cuts, isListening, isSpeaking };
}

/**
 * Cuts streamed text into speakable sentences. Feed it deltas with push(); it hands back
 * each sentence as soon as it ends (". ", "! ", "? "), and flush() returns the remainder.
 */
export function sentenceSplitter({ keepSpace = false } = {}) {
  let buf = "";
  return {
    push(delta: string): string[] {
      buf += delta;
      const out: string[] = [];
      // a sentence ends at . ! ? (optionally followed by a quote) and then whitespace; "3.5 g" never matches
      let m: RegExpMatchArray | null;
      while ((m = buf.match(/^([\s\S]*?[.!?…]["”’)]?)\s+/))) {
        out.push(keepSpace ? m[0] : m[1]); // keepSpace: with the spacing after it, to show as written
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
