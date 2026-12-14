// SoundBooth.jsx

import React, { useState, useEffect, useRef, useCallback } from "react";
import { usePlayer } from "../../context/PlayerContext";
import { fetchTrackCommentary, resolvePersonaForTrack } from "../../services/commentaryService";
import { voiceService, getSavedDjConfig } from "../../services/voiceService";
import "./SoundBooth.css";

const formatTime = (ms) => {
  if (!ms || ms < 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}:${secs}`;
};

const TIMING_MODES = ["End of Track", "Beginning of Track", "Bridge (Both Outro & Intro)"];

// ---------------------------------------------------------------------------
// Radio-style bridge timing
//
//   T-30s   build outro (+ intro for the next track) in the background
//   T-7.5s  music starts fading out (smooth curve, anchored to the track's real position)
//   T-2.5s  music is silent -> DJ hold: Spotify is really paused, auto-advance is blocked
//   T-0     DJ outro                      (skipped in "Beginning of Track" mode)
//           ...natural breath...
//           DJ intro for the next track   (skipped in "End of Track" mode)
//   last words of the DJ: next track starts silently, rises to a low "bed" level
//   DJ stops: next track rises to full user volume within ~1s
// ---------------------------------------------------------------------------
const PREP_WINDOW_MS = 30000; // Final 30s build window before track end
const FADE_OUT_MS = 5000; // Music fades out over 5 seconds...
// ...ending here. PlayerContext auto-advances ~1.5s before the end, so we must take the hold
// (setDjHoldPlayback) BEFORE that. The song's last ~2.5s are dropped (already silent after the fade).
const HOLD_AT_REMAINING_MS = 2500;
const OUTRO_DUCK_WINDOW_MS = FADE_OUT_MS + HOLD_AT_REMAINING_MS; // fade starts this long before the end
const END_HOLD_MS = HOLD_AT_REMAINING_MS;
const SEEK_BACK_TOLERANCE_MS = 1500; // If the user scrubs back during the fade, cancel the bridge
const OUTRO_START_DELAY_MS = 120; // Tiny beat between track stopping and the DJ speaking
const INTRO_ONLY_BEAT_MS = 350; // Slightly longer beat when the DJ only does an intro
const BETWEEN_SEGMENTS_PAUSE_MS = 700; // The DJ's natural breath between outro and intro
const PRE_ROLL_MS = 1400; // Start the next track this long before the DJ's last word
const PRE_ROLL_BED_RAMP_MS = 900; // Next track rises 0 -> bed level under the DJ's last words
const POST_SPEECH_FADE_IN_MS = 1000; // Bed level -> full volume, finishing ~1s after the DJ stops
const SEGMENT_TEXT_WAIT_MS = 8000; // Max time to wait for commentary text once the music has stopped
const FADE_STEP_MS = 200; // Volume update rate during the 5s fade-out
const RAMP_STEP_MS = 100; // Volume update rate during fade-ins
const PREROLL_POLL_MS = 80;
const MIN_SPEECH_ELAPSED_FOR_ESTIMATE_MS = 1200;
const DEFAULT_WORDS_PER_SEC = 2.6; // Self-calibrates from real speech timing
const WPS_STORAGE_KEY = "gapviz_dj_wps_v1";
const SKIP_DISMISS_STORAGE_KEY = "gapviz_hide_skip_warning_v1";

const BRIDGE_PHASE_LABELS = {
  fading: "Fading out",
  outro: "DJ outro",
  intro: "DJ intro",
  handoff: "Next track in"
};

function normalizeTimingMode(rawTiming) {
  if (!rawTiming) return "Bridge (Both Outro & Intro)";
  if (rawTiming === "Bridge (End & Beginning)") return "Bridge (Both Outro & Intro)";
  return rawTiming;
}

function resolveEffectiveTiming(rawTiming, trackKey) {
  const normalized = normalizeTimingMode(rawTiming);
  if (TIMING_MODES.includes(normalized)) return normalized;
  if (normalized === "Random") {
    const hash = String(trackKey || "0")
      .split("")
      .reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    return TIMING_MODES[hash % TIMING_MODES.length];
  }
  return "Bridge (Both Outro & Intro)";
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const countWords = (text) => String(text || "").trim().split(/\s+/).filter(Boolean).length;
const trackIdOf = (t) => t?.trackKey || t?.id || t?.title || "";

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

// Level the next track sits at underneath the DJ's last words (uses the Control Room "ducking" setting)
function computeBedLevel(base) {
  if (!(base > 0)) return 0;
  const cfg = getSavedDjConfig();
  const rawDip = typeof cfg.duckingLevel === "number" ? cfg.duckingLevel : 25;
  const ratio = rawDip > 0 && rawDip <= 1 ? rawDip : Math.max(0.08, Math.min(0.45, rawDip / 100));
  return Math.max(0.04, Math.min(base * 0.45, base * ratio));
}

function findNextTrack(queueMeta, currentTrack) {
  const tracks = Array.isArray(queueMeta?.tracks) ? queueMeta.tracks : [];
  if (!tracks.length) return null;

  const currentIdx = tracks.findIndex(
    (t) =>
      t.status === "current" ||
      (currentTrack &&
        ((t.trackKey && currentTrack.trackKey && t.trackKey === currentTrack.trackKey) ||
          (t.title && currentTrack.title && t.title.toLowerCase() === currentTrack.title.toLowerCase())))
  );

  if (currentIdx >= 0 && currentIdx + 1 < tracks.length) {
    return tracks[currentIdx + 1];
  }
  return tracks.find((t) => t.status === "upcoming") || null;
}

// Where the playing track is right now, extrapolated between the player's position updates
function remainingFromClock(clock) {
  if (!clock || !clock.durMs) return Infinity;
  const pos = clock.playing ? clock.posMs + (performance.now() - clock.at) : clock.posMs;
  return clock.durMs - Math.min(clock.durMs, pos);
}

// ==== BRIDGE ENGINE START (DJ starts right as fade-out begins) ==============
function createBridgeEngine(io) {
  let run = null;
  const live = (r) => run === r && !r.aborted;
  const willPlay = (r) => r.trackChanged || r.plan.hasNext;

  const setVol = async (r, v) => {
    r.vol = clamp(v, 0, 1);
    try {
      await io.setVolume(r.vol);
    } catch {
      // ignore player volume errors
    }
  };

  const rampTo = async (r, to, ms) => {
    const id = ++r.rampId;
    const from = r.vol;
    const t0 = io.now();
    for (;;) {
      await io.sleep(RAMP_STEP_MS);
      if (!live(r) || r.rampId !== id) return false;
      const t = clamp((io.now() - t0) / ms, 0, 1);
      await setVol(r, from + (to - from) * t);
      if (t >= 1) return true;
    }
  };

  // Fades the outgoing track while allowing DJ speech to start immediately
  const fadeOutUntilEnd = async (r) => {
    const span = Math.max(500, OUTRO_DUCK_WINDOW_MS - END_HOLD_MS);
    for (;;) {
      if (!live(r)) return "aborted";
      if (r.trackChanged) {
        if (!r.held) {
          r.paused = true;
          r.pausedAt = io.now();
          r.held = true;
          await io.hold();
        }
        return "ok";
      }
      const rem = io.getRemainingMs();
      if (rem > OUTRO_DUCK_WINDOW_MS + SEEK_BACK_TOLERANCE_MS) return "cancelled";
      if (rem <= END_HOLD_MS) break;
      if (r.base > 0) {
        const t = clamp(1 - (rem - END_HOLD_MS) / span, 0, 1);
        const gain = (1 - t) * (1 - t);
        await setVol(r, r.base * gain);
      }
      await io.sleep(FADE_STEP_MS);
    }
    if (!live(r)) return "aborted";
    await setVol(r, 0);
    if (!live(r)) return "aborted";
    if (!r.held) {
      r.paused = true;
      r.pausedAt = io.now();
      r.held = true;
      await io.hold();
    }
    return "ok";
  };

  const advance = async (r) => {
    if (r.advanced || !live(r)) return;
    r.advanced = true;
    if (r.trackChanged) {
      await io.restartCurrent();
      if (live(r)) await io.release();
    } else if (r.plan.hasNext) {
      await io.advance(r.plan);
    }
  };

  const preRoll = (r, withBed = false) => {
    if (r.preroll) return r.preroll;
    r.preroll = (async () => {
      if (!willPlay(r) || !live(r)) return;
      await setVol(r, 0);
      if (!live(r)) return;
      await advance(r);
      if (live(r) && withBed && !r.speechDone) {
        rampTo(r, r.bed, PRE_ROLL_BED_RAMP_MS).catch(() => {});
      }
    })();
    return r.preroll;
  };

  const handoff = async (r) => {
    io.onPhase("handoff");
    if (!willPlay(r)) {
      await setVol(r, io.getUserVolume());
      return;
    }
    await preRoll(r, false);
    if (!live(r)) return;
    await rampTo(r, io.getUserVolume(), POST_SPEECH_FADE_IN_MS);
    if (live(r)) await setVol(r, io.getUserVolume());
  };

  const speakSegment = async (r, text, isLast, fadeTask) => {
    r.speechDone = false;
    const skipped = new Promise((resolve) => {
      r.skipSegment = () => {
        io.stopSpeech();
        resolve();
      };
    });

    const speech = Promise.race([
      Promise.resolve()
        .then(() => io.speak(text))
        .catch(() => {}),
      skipped
    ]).then(() => {
      r.speechDone = true;
    });

    if (isLast && willPlay(r)) {
      (async () => {
        while (live(r) && !r.speechDone) {
          await io.sleep(PREROLL_POLL_MS);
          if (!live(r) || r.speechDone) return;
          if (fadeTask) await fadeTask;
          const est = io.estimateRemainingSpeechMs();
          if (est !== null && est <= PRE_ROLL_MS) {
            await preRoll(r, true);
            return;
          }
        }
      })().catch(() => {});
    }

    await speech;
    r.skipSegment = null;
    if (fadeTask) await fadeTask;
    if (r.preroll) await r.preroll;
  };

  const execute = async (r) => {
    let outcome = "done";
    let fadeTask = null;
    try {
      io.onPhase("fading");
      // Start fading the outgoing track immediately, without blocking DJ outro start
      fadeTask = fadeOutUntilEnd(r);

      const segments = [];
      if (r.plan.outro) segments.push({ kind: "outro", get: r.plan.outro });
      if (r.plan.intro) segments.push({ kind: "intro", get: r.plan.intro });

      for (let i = 0; i < segments.length; i++) {
        if (!live(r)) return;
        const seg = segments[i];

        // If this is an intro segment and the outgoing track hasn't reached hold yet,
        // wait for the fade/hold so the DJ doesn't introduce the next song before the current one ends
        if (seg.kind === "intro" && fadeTask) {
          const fadeResult = await fadeTask;
          fadeTask = null;
          if (!live(r)) return;
          if (fadeResult === "cancelled") {
            outcome = "cancelled";
            await setVol(r, io.getUserVolume());
            return;
          }
        }

        io.onPhase(seg.kind);
        const beat =
          seg.kind === "outro"
            ? 0 // Start right as fade-out begins—no silence gap
            : r.spoke
            ? BETWEEN_SEGMENTS_PAUSE_MS
            : INTRO_ONLY_BEAT_MS;

        const [res] = await Promise.all([
          withTimeout(seg.get(), SEGMENT_TEXT_WAIT_MS),
          io.sleep(beat)
        ]);
        if (!live(r)) return;
        if (!res || !res.text) continue;

        io.onSegment(seg.kind, res, r.plan);
        if (seg.kind === "intro") r.spokeIntro = true;

        const activeFade = seg.kind === "outro" ? fadeTask : null;
        if (seg.kind === "outro") fadeTask = null;
        await speakSegment(r, res.text, i === segments.length - 1, activeFade);
        r.spoke = true;
      }

      if (fadeTask) {
        const fadeResult = await fadeTask;
        fadeTask = null;
        if (!live(r)) return;
        if (fadeResult === "cancelled") {
          outcome = "cancelled";
          await setVol(r, io.getUserVolume());
          return;
        }
      }

      if (!live(r)) return;
      await handoff(r);
    } catch (err) {
      console.warn("[SoundBooth] bridge error", err);
      outcome = "error";
      if (live(r)) {
        await setVol(r, io.getUserVolume());
        if (r.paused && !r.advanced) io.release();
      }
    } finally {
      if (run === r) {
        run = null;
        io.onFinished({ outcome, plan: r.plan, spokeIntro: r.spokeIntro });
      }
    }
  };

  return {
    start(plan) {
      if (run) return false;
      const base = io.getUserVolume();
      const r = {
        plan,
        base,
        vol: base,
        bed: io.getBedLevel(),
        aborted: false,
        rampId: 0,
        paused: false,
        pausedAt: 0,
        held: false,
        advanced: false,
        trackChanged: false,
        spoke: false,
        spokeIntro: false,
        speechDone: true,
        preroll: null,
        skipSegment: null
      };
      run = r;
      execute(r);
      return true;
    },
    abort({ restoreVolume = true, resume = false } = {}) {
      const r = run;
      if (!r) return false;
      r.aborted = true;
      run = null;
      if (r.skipSegment) r.skipSegment();
      io.stopSpeech();
      if (restoreVolume) Promise.resolve(io.setVolume(io.getUserVolume())).catch(() => {});
      if (resume && r.paused && !r.advanced) io.release();
      io.onFinished({ outcome: "aborted", plan: r.plan, spokeIntro: r.spokeIntro });
      return true;
    },
    notifyTrackChanged() {
      if (run && !run.advanced) run.trackChanged = true;
    },
    skipSegment() {
      if (run && run.skipSegment) run.skipSegment();
    },
    getState() {
      return run
        ? { active: true, paused: run.paused, advanced: run.advanced, pausedAt: run.pausedAt }
        : { active: false, paused: false, advanced: false, pausedAt: 0 };
    }
  };
}
// ==== BRIDGE ENGINE END ======================================================

function CanvasTeleprompter({ text, fontSize, lineHeightRatio = 1.5 }) {
  const canvasRef = useRef(null);
  const containerRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext("2d");
    const containerWidth = container.clientWidth || 300;
    const dpr = window.devicePixelRatio || 1;

    const words = String(text || "").split(" ");
    let lines = [];
    let currentLine = "";

    ctx.font = `${fontSize}px Arial, sans-serif`;

    for (let i = 0; i < words.length; i++) {
      const testLine = currentLine ? `${currentLine} ${words[i]}` : words[i];
      const metrics = ctx.measureText(testLine);
      if (metrics.width > containerWidth - 10 && i > 0) {
        lines.push(currentLine);
        currentLine = words[i];
      } else {
        currentLine = testLine;
      }
    }
    lines.push(currentLine);

    const calculatedLineHeight = fontSize * lineHeightRatio;
    const canvasHeight = Math.max(lines.length * calculatedLineHeight + 10, 60);

    canvas.width = containerWidth * dpr;
    canvas.height = canvasHeight * dpr;
    canvas.style.width = `${containerWidth}px`;
    canvas.style.height = `${canvasHeight}px`;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, containerWidth, canvasHeight);

    ctx.font = `${fontSize}px Arial, sans-serif`;
    ctx.fillStyle = "#d4d4d4";
    ctx.textBaseline = "top";

    lines.forEach((line, index) => {
      ctx.fillText(line, 0, index * calculatedLineHeight);
    });
  }, [text, fontSize, lineHeightRatio]);

  return (
    <div ref={containerRef} className="canvas-teleprompter-container">
      <canvas ref={canvasRef} className="soundbooth-canvas-text" />
    </div>
  );
}

export default function SoundBooth({ isOpen, onClose, onOpenControlRoom }) {
  const {
    currentTrack,
    isPlaying,
    isDjHolding,
    setDjHoldPlayback,
    positionMs,
    durationMs,
    volume,
    setVolume,
    seekToMs,
    isShuffled,
    repeatMode,
    toggleShuffle,
    cycleRepeatMode,
    togglePlay,
    playNext,
    playPrevious,
    selectQueueIndex,
    queueMeta
  } = usePlayer();

  const [configEpoch, setConfigEpoch] = useState(0);
  const [cueKey, setCueKey] = useState("");
  const [commentaryReadyForCue, setCommentaryReadyForCue] = useState(false);
  const [skipSilenceActive, setSkipSilenceActive] = useState(false);
  const [hideSkipWarning, setHideSkipWarning] = useState(() => {
    try {
      return localStorage.getItem(SKIP_DISMISS_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [assistantQuestion, setAssistantQuestion] = useState("");
  const [activeQuestion, setActiveQuestion] = useState("");
  const [commentaryFontSize, setCommentaryFontSize] = useState(15);
  const [commentaryState, setCommentaryState] = useState({
    text: "Standby — commentary will build in the final 30 seconds of the track.",
    source: "SoundBooth",
    personaLabel: "The Curator",
    loading: false,
    isRealCommentary: false,
    cueKey: ""
  });
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubMs, setScrubMs] = useState(0);
  const [isDjSpeaking, setIsDjSpeaking] = useState(false);
  const [bridgePhase, setBridgePhase] = useState("idle");
  const [autoSpeakEnabled, setAutoSpeakEnabled] = useState(() => {
    try {
      return localStorage.getItem("gapviz_auto_speak_v1") === "true";
    } catch {
      return false;
    }
  });

  const trackIdentity = trackIdOf(currentTrack);
  const effectiveDur = durationMs > 0 ? durationMs : currentTrack?.durationMs || 0;

  // Always-fresh snapshot for the timers / engine callbacks (they live longer than a render)
  const L = useRef({});
  L.current = {
    currentTrack,
    trackIdentity,
    isPlaying,
    isDjHolding,
    isShuffled,
    volume,
    setVolume,
    setDjHoldPlayback,
    playNext,
    selectQueueIndex,
    seekToMs,
    repeatMode,
    queueMeta,
    autoSpeakEnabled,
    skipSilenceActive
  };

  const userVolumeRef = useRef(volume); // what the listener actually wants (can be 0 = muted)
  const savedUserVolumeRef = useRef(volume > 0 ? volume : 0.8); // last non-zero volume, for unmute
  const manualDuckRef = useRef(false);
  const bridgeActiveRef = useRef(false);
  const bridgeSettleUntilRef = useRef(0);
  const holdIntroDisplayRef = useRef(false);
  const clockRef = useRef({ trackId: "", posMs: 0, at: 0, playing: false, durMs: 0 });
  const prevTrackSnapshotRef = useRef({ trackId: "", remainingMs: Infinity });
  const prevTrackIdRef = useRef("");
  const prepTriggeredForTrackRef = useRef("");
  const bridgeTriggeredForTrackRef = useRef("");
  const sessionGenerationRef = useRef(0);
  const segmentCacheRef = useRef(new Map());
  const fetchControllersRef = useRef(new Set());
  const speechClockRef = useRef(null);
  const wpsRef = useRef(null);
  if (wpsRef.current === null) {
    let v = DEFAULT_WORDS_PER_SEC;
    try {
      const stored = parseFloat(localStorage.getItem(WPS_STORAGE_KEY));
      if (stored >= 1.2 && stored <= 4.5) v = stored;
    } catch {
      // ignore
    }
    wpsRef.current = v;
  }

  const stopSpeech = useCallback(() => {
    if (speechClockRef.current) speechClockRef.current.interrupted = true;
    voiceService.stop();
  }, []);

  const abortAllFetches = useCallback(() => {
    fetchControllersRef.current.forEach((c) => c.abort());
    fetchControllersRef.current.clear();
    segmentCacheRef.current.clear();
  }, []);

  // Fetch (once, cached) the outro for `track`, or the intro for the incoming `track`
  const loadSegment = useCallback((kind, track, nextTrack, persona) => {
    const key = `${trackIdOf(track)}:${kind}`;
    const cache = segmentCacheRef.current;
    if (cache.has(key)) return cache.get(key);

    const controller = new AbortController();
    fetchControllersRef.current.add(controller);
    const playlistName = L.current.queueMeta?.name;

    const p = fetchTrackCommentary(track, {
      persona: persona.id,
      question: "",
      slotPhase: kind,
      nextTrack,
      playlistName,
      signal: controller.signal
    })
      .then((result) => {
        let text = result.text;
        if (kind === "intro" && track?.title) {
          const lead = track.artist
            ? `Up next on ${playlistName || "the station"}: "${track.title}" by ${track.artist}. `
            : `Up next: "${track.title}". `;
          if (!String(text || "").toLowerCase().includes(track.title.toLowerCase())) {
            text = `${lead}${text || ""}`;
          }
        }
        return { text, source: result.source || "MusicBrainz" };
      })
      .catch((err) => {
        if (err?.name === "AbortError") return null;
        const albumNote = track?.album && track.album !== "Master Vault" ? ` from ${track.album}` : "";
        const text =
          kind === "intro"
            ? `Coming up next: "${track?.title}"${track?.artist ? ` by ${track.artist}` : ""}.`
            : `"${track?.title}" by ${track?.artist}${albumNote}.`;
        return { text, source: "MusicBrainz" };
      })
      .finally(() => {
        fetchControllersRef.current.delete(controller);
      });

    cache.set(key, p);
    return p;
  }, []);

  const findNextUpcomingTrack = useCallback(
    () => findNextTrack(queueMeta, currentTrack),
    [queueMeta, currentTrack]
  );

  // Which track follows? Decided once per outgoing track so the intro and the real next track always match
  const nextPickRef = useRef({ forTrackId: "", index: -1 });
  const pickNext = (s) => {
    const tracks = Array.isArray(s.queueMeta?.tracks) ? s.queueMeta.tracks : [];
    if (!tracks.length) return { nextTrack: null, nextIndex: -1 };
    const curIdx = tracks.findIndex(
      (t) =>
        t.status === "current" ||
        (t.trackKey && s.currentTrack?.trackKey && t.trackKey === s.currentTrack.trackKey)
    );
    let idx = -1;
    if (s.isShuffled && tracks.length > 1) {
      const saved = nextPickRef.current;
      if (saved.forTrackId === s.trackIdentity && saved.index >= 0 && saved.index < tracks.length) {
        idx = saved.index;
      } else {
        const candidates = tracks.map((_, i) => i).filter((i) => i !== curIdx);
        idx = candidates[Math.floor(Math.random() * candidates.length)];
        nextPickRef.current = { forTrackId: s.trackIdentity, index: idx };
      }
    } else if (curIdx >= 0 && curIdx + 1 < tracks.length) {
      idx = curIdx + 1;
    } else if (s.repeatMode === "context" && tracks.length > 1) {
      idx = 0; // end of playlist, repeat-all: wraps to the top
    }
    return { nextTrack: idx >= 0 ? tracks[idx] : null, nextIndex: idx };
  };

  // What kind of bridge applies to the track that is playing right now
  const buildPlan = useCallback(() => {
    const s = L.current;
    if (!s.currentTrack || s.repeatMode === "track") return null; // repeat-one: no bridge
    const mode = resolveEffectiveTiming(getSavedDjConfig().commentaryTiming, s.trackIdentity);
    const { nextTrack, nextIndex } = pickNext(s);
    const wantsOutro = mode !== "Beginning of Track";
    const wantsIntro = mode !== "End of Track" && !!nextTrack;
    if (!wantsOutro && !wantsIntro) return null;

    const outgoing = s.currentTrack;
    const persona = resolvePersonaForTrack(outgoing); // same DJ voice for the whole bridge
    return {
      trackId: s.trackIdentity,
      nextTrack,
      nextIndex,
      hasNext: !!nextTrack || s.repeatMode !== "off",
      personaLabel: persona.label,
      outro: wantsOutro ? () => loadSegment("outro", outgoing, nextTrack, persona) : null,
      intro: wantsIntro ? () => loadSegment("intro", nextTrack, null, persona) : null
    };
  }, [loadSegment]);

  const engineRef = useRef(null);
  if (!engineRef.current) {
    engineRef.current = createBridgeEngine({
      now: () => performance.now(),
      sleep: sleepMs,
      getUserVolume: () => userVolumeRef.current,
      getBedLevel: () => computeBedLevel(userVolumeRef.current),
      setVolume: (v) => L.current.setVolume(v),
      hold: () => L.current.setDjHoldPlayback(true),
      release: () => L.current.setDjHoldPlayback(false),
      advance: (plan) =>
        plan.nextIndex >= 0 ? L.current.selectQueueIndex(plan.nextIndex) : L.current.playNext(),
      restartCurrent: () => L.current.seekToMs(0),
      getRemainingMs: () => remainingFromClock(clockRef.current),
      speak: (text) => {
        speechClockRef.current = { words: countWords(text), startedAt: null, interrupted: false };
        return voiceService.speakCommentary(text);
      },
      stopSpeech: () => stopSpeech(),
      estimateRemainingSpeechMs: () => {
        const c = speechClockRef.current;
        if (!c || c.startedAt == null) return null;
        const elapsed = performance.now() - c.startedAt;
        if (elapsed < MIN_SPEECH_ELAPSED_FOR_ESTIMATE_MS) return null;
        return (c.words / wpsRef.current) * 1000 - elapsed;
      },
      onPhase: (phase) => setBridgePhase(phase),
      onSegment: (kind, res, plan) => {
        setCommentaryState({
          text: res.text,
          source: res.source || "SoundBooth",
          personaLabel: plan.personaLabel,
          loading: false,
          isRealCommentary: true,
          cueKey: `${plan.trackId}:${kind}`
        });
      },
      onFinished: ({ outcome, spokeIntro }) => {
        bridgeActiveRef.current = false;
        bridgeSettleUntilRef.current = performance.now() + 400;
        segmentCacheRef.current.clear();
        setBridgePhase("idle");
        if (outcome === "aborted") return;
        if (outcome === "cancelled") {
          bridgeTriggeredForTrackRef.current = ""; // user scrubbed back: allow a fresh bridge later
          return;
        }
        holdIntroDisplayRef.current = !!spokeIntro; // keep showing the intro as the new track's "story"
        setCommentaryReadyForCue(false);
        setCueKey("");
        setSkipSilenceActive(false);
      }
    });
  }

  const startBridge = useCallback(() => {
    const plan = buildPlan();
    const s = L.current;
    bridgeTriggeredForTrackRef.current = s.trackIdentity;
    if (!plan) return;
    bridgeActiveRef.current = true;
    if (!engineRef.current.start(plan)) bridgeActiveRef.current = false;
  }, [buildPlan]);

  const restoreManualDuck = useCallback(async () => {
    if (!manualDuckRef.current) return;
    const s = L.current;
    const from = clamp(computeBedLevel(userVolumeRef.current), 0, 1);
    const to = userVolumeRef.current;
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      await sleepMs(100);
      if (!manualDuckRef.current) return;
      try {
        await s.setVolume(from + ((to - from) * i) / steps);
      } catch {
        // ignore
      }
    }
    manualDuckRef.current = false;
  }, []);

  const dumpCommentaryAndSilence = useCallback(
    (showSkipNotice = true) => {
      sessionGenerationRef.current += 1;
      engineRef.current.abort({ restoreVolume: true, resume: false });
      abortAllFetches();
      stopSpeech();
      if (manualDuckRef.current) {
        manualDuckRef.current = false;
        Promise.resolve(L.current.setVolume(userVolumeRef.current)).catch(() => {});
      }
      holdIntroDisplayRef.current = false;
      setCommentaryReadyForCue(false);
      setCueKey("");
      if (showSkipNotice) {
        setSkipSilenceActive(true);
      }
    },
    [abortAllFetches, stopSpeech]
  );

  useEffect(() => {
    const onConfigChanged = () => setConfigEpoch((prev) => prev + 1);
    window.addEventListener("gapviz:dj-config-changed", onConfigChanged);
    return () => window.removeEventListener("gapviz:dj-config-changed", onConfigChanged);
  }, []);

  // Voice events: speaking state, real speech start time, and words-per-second calibration
  useEffect(() => {
    const unsubscribe = voiceService.subscribe((speaking) => {
      setIsDjSpeaking(speaking);
      const clock = speechClockRef.current;
      const now = performance.now();
      if (speaking) {
        if (clock && clock.startedAt == null) clock.startedAt = now;
      } else if (clock && clock.startedAt != null) {
        const secs = (now - clock.startedAt) / 1000;
        if (!clock.interrupted && secs > 2 && clock.words >= 8) {
          wpsRef.current = clamp(wpsRef.current * 0.6 + (clock.words / secs) * 0.4, 1.2, 4.5);
          try {
            localStorage.setItem(WPS_STORAGE_KEY, String(wpsRef.current));
          } catch {
            // ignore
          }
        }
        speechClockRef.current = null;
      }
    });
    return () => {
      unsubscribe();
      engineRef.current.abort({ restoreVolume: true });
      abortAllFetches();
      voiceService.stop();
    };
  }, [abortAllFetches]);

  // Track what the listener's volume really is (ignore the engine's own fades)
  useEffect(() => {
    if (bridgeActiveRef.current || manualDuckRef.current) return;
    if (performance.now() < bridgeSettleUntilRef.current) return;
    userVolumeRef.current = volume;
    if (volume > 0) savedUserVolumeRef.current = volume;
  }, [volume]);

  // Playback clock: lets us extrapolate the position between the player's (coarse) updates
  useEffect(() => {
    const old = clockRef.current;
    if (old.trackId && old.trackId !== trackIdentity) {
      const oldPos = old.playing ? old.posMs + (performance.now() - old.at) : old.posMs;
      prevTrackSnapshotRef.current = {
        trackId: old.trackId,
        remainingMs: old.durMs ? old.durMs - Math.min(old.durMs, oldPos) : Infinity
      };
    }
    clockRef.current = {
      trackId: trackIdentity,
      posMs: positionMs,
      at: performance.now(),
      playing: isPlaying,
      durMs: effectiveDur
    };
  }, [trackIdentity, positionMs, isPlaying, effectiveDur]);

  // Track change: either our own hand-off, a natural roll-over, or a skip
  useEffect(() => {
    if (!trackIdentity) return;
    if (prevTrackIdRef.current && prevTrackIdRef.current !== trackIdentity) {
      engineRef.current.notifyTrackChanged();
      setActiveQuestion("");
      setAssistantQuestion("");
      prepTriggeredForTrackRef.current = "";
      bridgeTriggeredForTrackRef.current = "";

      if (!bridgeActiveRef.current) {
        const finishedNaturally = prevTrackSnapshotRef.current.remainingMs <= 6500;
        if (!finishedNaturally) {
          dumpCommentaryAndSilence(true);
        } else {
          setSkipSilenceActive(false);
          setCommentaryReadyForCue(false);
          setCueKey("");
        }
      }
    }
    prevTrackIdRef.current = trackIdentity;
  }, [trackIdentity, dumpCommentaryAndSilence]);

  // 1. Final 30s before the track finishes: build commentary in the background
  useEffect(() => {
    if (!trackIdentity || !effectiveDur || effectiveDur <= PREP_WINDOW_MS) return;
    const remainingMs = effectiveDur - positionMs;
    const inFinalThirtySeconds = positionMs > 1000 && remainingMs > 0 && remainingMs <= PREP_WINDOW_MS;

    if (inFinalThirtySeconds && prepTriggeredForTrackRef.current !== trackIdentity) {
      prepTriggeredForTrackRef.current = trackIdentity;
      holdIntroDisplayRef.current = false;
      setSkipSilenceActive(false);
      setCueKey(`${trackIdentity}:outro`);
      setCommentaryReadyForCue(true);

      // Pre-fetch outro AND the next track's intro now, so there is no dead air later
      if (autoSpeakEnabled && !bridgeActiveRef.current) {
        const plan = buildPlan();
        if (plan) {
          if (plan.outro) plan.outro();
          if (plan.intro) plan.intro();
        }
      }
    }
  }, [trackIdentity, positionMs, effectiveDur, autoSpeakEnabled, buildPlan]);

  // 2. Bridge trigger: a fast timer (the player's position only updates a few times a second)
  useEffect(() => {
    if (!isOpen) return undefined;
    const id = setInterval(() => {
      const s = L.current;
      const engine = engineRef.current;
      const st = engine.getState();

      if (st.active) {
        // The hold got released by someone else (listener pressed play / skipped): they want the music back
        if (st.paused && !st.advanced && !s.isDjHolding && performance.now() - st.pausedAt > 1500) {
          engine.abort({ restoreVolume: true, resume: false });
        }
        return;
      }

      if (!s.autoSpeakEnabled || s.skipSilenceActive || !s.trackIdentity || !s.isPlaying) return;
      if (bridgeTriggeredForTrackRef.current === s.trackIdentity) return;
      if (prepTriggeredForTrackRef.current !== s.trackIdentity) return;

      const rem = remainingFromClock(clockRef.current);
      if (rem > END_HOLD_MS && rem <= OUTRO_DUCK_WINDOW_MS) {
        startBridge();
      }
    }, 120);
    return () => clearInterval(id);
  }, [isOpen, startBridge]);

  // Display: outro commentary for the current track, or the answer to a question
  useEffect(() => {
    if (!isOpen || !currentTrack) return undefined;
    if (bridgeActiveRef.current) return undefined; // the bridge controls the card while it runs

    const resolvedPersona = resolvePersonaForTrack(currentTrack);

    if (skipSilenceActive && !activeQuestion) {
      setCommentaryState({
        text: hideSkipWarning
          ? "Commentary paused after track skip — will build in the final 30 seconds."
          : "Skipped track — no commentary available right now; staying silent and rebuilding commentary in the last 30 seconds of this track.",
        source: "Skip Guard",
        personaLabel: resolvedPersona.label,
        loading: false,
        isRealCommentary: false,
        cueKey: ""
      });
      return undefined;
    }

    if ((!commentaryReadyForCue || !cueKey) && !activeQuestion) {
      if (holdIntroDisplayRef.current) return undefined; // keep the intro that just introduced this track
      setCommentaryState({
        text: "Standby — commentary will start building in the final 30 seconds of this track.",
        source: "SoundBooth",
        personaLabel: resolvedPersona.label,
        loading: false,
        isRealCommentary: false,
        cueKey: ""
      });
      return undefined;
    }

    let cancelled = false;
    const controller = new AbortController();
    const genAtStart = sessionGenerationRef.current;
    const currentCueSnapshot = cueKey;
    const upcomingTrack = findNextUpcomingTrack();

    setCommentaryState((prev) => ({
      ...prev,
      personaLabel: resolvedPersona.label,
      loading: true,
      isRealCommentary: false
    }));

    let promise;
    if (activeQuestion) {
      promise = fetchTrackCommentary(currentTrack, {
        persona: resolvedPersona.id,
        question: activeQuestion,
        slotPhase: "outro",
        nextTrack: upcomingTrack,
        playlistName: queueMeta?.name,
        signal: controller.signal
      })
        .then((result) => ({ text: result.text, source: result.source || "MusicBrainz" }))
        .catch((err) => {
          if (err?.name === "AbortError") return null;
          const albumNote =
            currentTrack.album && currentTrack.album !== "Master Vault" ? ` from ${currentTrack.album}` : "";
          return { text: `"${currentTrack.title}" by ${currentTrack.artist}${albumNote}.`, source: "MusicBrainz" };
        });
    } else {
      promise = loadSegment("outro", currentTrack, upcomingTrack, resolvedPersona);
    }

    promise.then((res) => {
      if (cancelled || !res || genAtStart !== sessionGenerationRef.current) return;
      setCommentaryState({
        text: res.text,
        source: res.source,
        personaLabel: resolvedPersona.label,
        loading: false,
        isRealCommentary: true,
        cueKey: currentCueSnapshot
      });
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    isOpen,
    currentTrack,
    activeQuestion,
    configEpoch,
    cueKey,
    commentaryReadyForCue,
    skipSilenceActive,
    hideSkipWarning,
    findNextUpcomingTrack,
    loadSegment,
    queueMeta?.name
  ]);

  // Manual "Speak Commentary": DJ talks over the playing track (music ducks, then comes back up)
  const manualSpeak = useCallback(
    async (text) => {
      const s = L.current;
      manualDuckRef.current = true;
      try {
        await s.setVolume(computeBedLevel(userVolumeRef.current));
        await voiceService.speakCommentary(text);
      } catch {
        // ignore speech errors
      } finally {
        await restoreManualDuck();
      }
    },
    [restoreManualDuck]
  );

  const handleToggleSpeak = useCallback(async () => {
    if (engineRef.current.getState().active) {
      engineRef.current.skipSegment(); // during a bridge: skip the DJ, carry on to the music
      return;
    }
    if (isDjSpeaking) {
      stopSpeech();
      await restoreManualDuck();
      return;
    }
    if (!commentaryState.text || !commentaryState.isRealCommentary) return;
    await manualSpeak(commentaryState.text);
  }, [
    isDjSpeaking,
    commentaryState.text,
    commentaryState.isRealCommentary,
    manualSpeak,
    restoreManualDuck,
    stopSpeech
  ]);

  const handleToggleAutoSpeak = () => {
    const next = !autoSpeakEnabled;
    setAutoSpeakEnabled(next);
    try {
      localStorage.setItem("gapviz_auto_speak_v1", String(next));
    } catch {
      // Ignore storage errors
    }
    if (!next) {
      engineRef.current.abort({ restoreVolume: true, resume: true });
      stopSpeech();
    }
  };

  const handleDismissSkipWarning = () => {
    setHideSkipWarning(true);
    try {
      localStorage.setItem(SKIP_DISMISS_STORAGE_KEY, "true");
    } catch {
      // Ignore storage errors
    }
  };

  const handleSkipNext = () => {
    dumpCommentaryAndSilence(true);
    playNext();
  };

  const handleSkipPrevious = () => {
    dumpCommentaryAndSilence(true);
    playPrevious();
  };

  const handleSelectQueueTrack = (idx) => {
    dumpCommentaryAndSilence(true);
    selectQueueIndex(idx);
    setIsQueueOpen(false);
  };

  if (!isOpen) return null;

  const djCfg = getSavedDjConfig();
  const effectiveTiming = resolveEffectiveTiming(djCfg.commentaryTiming, trackIdentity);

  const increaseText = () => {
    setCommentaryFontSize((prev) => Math.min(prev + 2, 22));
  };

  const decreaseText = () => {
    setCommentaryFontSize((prev) => Math.max(prev - 2, 13));
  };

  const handleContextMenu = (e) => {
    e.preventDefault();
  };

  const handleAskSubmit = (e) => {
    e.preventDefault();
    const trimmed = assistantQuestion.trim();
    if (!trimmed) return;
    setSkipSilenceActive(false);
    setActiveQuestion(trimmed);
  };

  const handleResetToStory = () => {
    setActiveQuestion("");
    setAssistantQuestion("");
  };

  const effectiveDuration = durationMs > 0 ? durationMs : 257000;
  const activePositionMs = isScrubbing ? scrubMs : positionMs;
  const progressPercent = Math.min(100, Math.max(0, (activePositionMs / effectiveDuration) * 100));

  const handleScrubChange = (e) => {
    setIsScrubbing(true);
    setScrubMs(Number(e.target.value));
  };

  const commitScrub = (e) => {
    const nextVal = Number(e.target.value);
    setIsScrubbing(false);
    seekToMs(nextVal);
  };

  const handleVolumeChange = (e) => {
    const nextVol = Number(e.target.value) / 100;
    userVolumeRef.current = nextVol;
    if (nextVol > 0) savedUserVolumeRef.current = nextVol;
    setVolume(nextVol);
  };

  const handleToggleMute = () => {
    if (volume > 0) {
      savedUserVolumeRef.current = volume;
      userVolumeRef.current = 0;
      setVolume(0);
    } else {
      const restoreVol = savedUserVolumeRef.current > 0 ? savedUserVolumeRef.current : 0.8;
      userVolumeRef.current = restoreVol;
      setVolume(restoreVol);
    }
  };

  const volumePercent = Math.round(volume * 100);
  const repeatTitle =
    repeatMode === "track"
      ? "Repeat: Current Track"
      : repeatMode === "context"
      ? "Repeat: Queue / Playlist"
      : "Repeat: Off";

  const rawRemainingMs = effectiveDur > 0 ? Math.max(0, effectiveDur - positionMs) : 0;
  const isInFinalThirtyWindow =
    !isScrubbing &&
    effectiveDur > PREP_WINDOW_MS &&
    positionMs > 1000 &&
    rawRemainingMs > 0 &&
    rawRemainingMs <= PREP_WINDOW_MS &&
    (commentaryState.loading || !commentaryState.isRealCommentary);
  const thirtySecCountdown = Math.min(30, Math.max(0, Math.ceil(rawRemainingMs / 1000)));

  return (
    <div className="soundbooth-overlay">
      <header className="soundbooth-header">
        <button className="soundbooth-icon-btn" onClick={onClose} title="Minimize Player">
          <i className="fa-solid fa-chevron-down"></i>
        </button>

        <span className="soundbooth-header-title">SoundBooth Player</span>

        <button className="soundbooth-icon-btn red-border" onClick={onOpenControlRoom} title="DJ Control Room">
          <i className="fa-solid fa-sliders"></i>
        </button>
      </header>

      <div className="soundbooth-playlist-bar" onClick={() => setIsQueueOpen(true)}>
        <div className="playlist-bar-left">
          <span className="playlist-icon">🎵</span>
          <div className="playlist-info-text">
            <span className="playlist-label">PLAYLIST</span>
            <span className="playlist-name">{queueMeta.name}</span>
          </div>
        </div>
        <div className="playlist-bar-right">
          <div className="platform-badges">
            {queueMeta.platforms.map((p, idx) => (
              <span key={idx} title={p.name}>{p.icon}</span>
            ))}
          </div>
          <button type="button" className="queue-toggle-btn">
            Track List <i className="fa-solid fa-chevron-down"></i>
          </button>
        </div>
      </div>

      <div className="soundbooth-content">
        <img
          src={currentTrack.artworkUrl}
          alt="Album Art"
          className="soundbooth-art"
        />
        <h2 className="soundbooth-song-title">{currentTrack.title}</h2>
        <p className="soundbooth-artist">{currentTrack.artist}</p>
        <p className="soundbooth-album">Album: {currentTrack.album}</p>
      </div>

      <div className="soundbooth-progress-container">
        <div className="soundbooth-progress-bar">
          <div
            className="soundbooth-progress-fill"
            style={{ width: `${progressPercent}%` }}
          ></div>
          <input
            type="range"
            min={0}
            max={effectiveDuration}
            value={Math.min(effectiveDuration, Math.max(0, activePositionMs))}
            onChange={handleScrubChange}
            onMouseUp={commitScrub}
            onTouchEnd={commitScrub}
            onKeyUp={commitScrub}
            aria-label="Seek track position"
            className="soundbooth-scrubber-input"
          />
        </div>
        <div className="soundbooth-time-row">
          <span>{formatTime(activePositionMs)}</span>
          <span>{durationMs > 0 ? formatTime(durationMs) : currentTrack.duration || "4:17"}</span>
        </div>
      </div>

      <div className="soundbooth-playback-controls">
        <button
          type="button"
          className={`soundbooth-sub-control-btn ${isShuffled ? "active" : ""}`}
          onClick={toggleShuffle}
          title={isShuffled ? "Shuffle: On" : "Shuffle: Off"}
          aria-pressed={isShuffled}
          style={
            isShuffled
              ? {
                  borderColor: "#ff1a1a",
                  color: "#ff1a1a",
                  backgroundColor: "rgba(255, 26, 26, 0.14)"
                }
              : undefined
          }
        >
          <i className="fa-solid fa-shuffle"></i>
        </button>
        <button type="button" className="soundbooth-sub-control-btn" onClick={handleSkipPrevious} title="Previous Track">
          <i className="fa-solid fa-backward-step"></i>
        </button>
        <button type="button" className="soundbooth-main-play-btn" onClick={togglePlay} title={isPlaying ? "Pause" : "Play"}>
          <i className={`fa-solid ${isPlaying ? "fa-pause" : "fa-play"}`}></i>
        </button>
        <button type="button" className="soundbooth-sub-control-btn" onClick={handleSkipNext} title="Next Track">
          <i className="fa-solid fa-forward-step"></i>
        </button>
        <button
          type="button"
          className={`soundbooth-sub-control-btn ${repeatMode !== "off" ? "active" : ""}`}
          onClick={cycleRepeatMode}
          title={repeatTitle}
          aria-pressed={repeatMode !== "off"}
          style={
            repeatMode !== "off"
              ? {
                  borderColor: "#ff1a1a",
                  color: "#ff1a1a",
                  backgroundColor: "rgba(255, 26, 26, 0.14)",
                  position: "relative"
                }
              : { position: "relative" }
          }
        >
          <i className="fa-solid fa-repeat"></i>
          {repeatMode === "track" && (
            <span
              style={{
                position: "absolute",
                top: "3px",
                right: "5px",
                fontSize: "9px",
                fontWeight: 700,
                lineHeight: 1,
                color: "#ff1a1a"
              }}
            >
              1
            </span>
          )}
        </button>
      </div>

      <div className="soundbooth-volume-box">
        <button
          type="button"
          onClick={handleToggleMute}
          title={volume > 0 ? "Mute" : "Unmute"}
          className="soundbooth-volume-btn"
        >
          <i
            className={`fa-solid ${
              volumePercent === 0
                ? "fa-volume-xmark"
                : volumePercent < 50
                ? "fa-volume-low"
                : "fa-volume-high"
            }`}
          ></i>
        </button>
        <div className="soundbooth-volume-slider-wrap">
          <div className="soundbooth-volume-track">
            <div
              className="soundbooth-volume-fill"
              style={{ width: `${volumePercent}%` }}
            ></div>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={volumePercent}
            onChange={handleVolumeChange}
            aria-label="Volume"
            className="soundbooth-volume-input"
          />
        </div>
        <span className="soundbooth-volume-value">{volumePercent}%</span>
      </div>

      <div
        className="soundbooth-commentary-card user-select-none"
        onContextMenu={handleContextMenu}
      >
        <div className="soundbooth-commentary-header">
          <span className="soundbooth-story-label">
            <i className="fa-solid fa-comment-dots"></i>{" "}
            {activeQuestion ? "DJ Reply" : "Story Behind The Song"}
          </span>
          <div className="commentary-controls-right" style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={handleToggleSpeak}
              disabled={commentaryState.loading || !commentaryState.text || !commentaryState.isRealCommentary}
              style={{
                background: isDjSpeaking ? "#ff1a1a" : "rgba(255, 26, 26, 0.14)",
                border: "1px solid #ff1a1a",
                color: "#ffffff",
                padding: "4px 10px",
                borderRadius: "999px",
                fontSize: "11px",
                fontWeight: 700,
                cursor:
                  commentaryState.loading || !commentaryState.text || !commentaryState.isRealCommentary
                    ? "not-allowed"
                    : "pointer"
              }}
            >
              <i className={`fa-solid ${isDjSpeaking ? "fa-stop" : "fa-volume-high"}`}></i>{" "}
              {isDjSpeaking ? "Stop Voice" : "Speak Commentary"}
            </button>

            <button
              type="button"
              onClick={handleToggleAutoSpeak}
              style={{
                background: autoSpeakEnabled ? "rgba(255, 26, 26, 0.22)" : "rgba(255,255,255,0.06)",
                border: autoSpeakEnabled ? "1px solid #ff1a1a" : "1px solid rgba(255,255,255,0.2)",
                color: autoSpeakEnabled ? "#ffffff" : "#a1a1aa",
                padding: "4px 9px",
                borderRadius: "999px",
                fontSize: "11px",
                fontWeight: 600,
                cursor: "pointer"
              }}
              title={`Timing: ${effectiveTiming} • 30s pre-end prep`}
            >
              <i className="fa-solid fa-radio"></i> Auto-DJ: {autoSpeakEnabled ? "ON" : "OFF"}
            </button>

            <span className="soundbooth-host-tag">{commentaryState.personaLabel}</span>
            {activeQuestion && (
              <button
                type="button"
                onClick={handleResetToStory}
                title="Back to track story"
                className="font-size-btn"
              >
                Story
              </button>
            )}
            <div className="font-size-buttons">
              <button type="button" onClick={decreaseText} title="Decrease text size" className="font-size-btn">A-</button>
              <button type="button" onClick={increaseText} title="Increase text size" className="font-size-btn">A+</button>
            </div>
          </div>
        </div>

        <CanvasTeleprompter text={commentaryState.text} fontSize={commentaryFontSize} />

        {skipSilenceActive && !hideSkipWarning && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              marginTop: "8px",
              padding: "6px 10px",
              borderRadius: "6px",
              backgroundColor: "rgba(255, 26, 26, 0.12)",
              border: "1px solid rgba(255, 26, 26, 0.35)",
              fontSize: "11px",
              color: "#e4e4e7"
            }}
          >
            <span>Skipped track: commentary dumped and silent until the last 30s of this track.</span>
            <button
              type="button"
              onClick={handleDismissSkipWarning}
              style={{
                background: "transparent",
                border: "1px solid rgba(255,255,255,0.25)",
                color: "#ffffff",
                borderRadius: "4px",
                padding: "2px 7px",
                fontSize: "10px",
                cursor: "pointer",
                whiteSpace: "nowrap"
              }}
            >
              Don't show again
            </button>
          </div>
        )}

        <form
          onSubmit={handleAskSubmit}
          style={{ display: "flex", gap: "6px", marginTop: "10px" }}
        >
          <input
            type="text"
            value={assistantQuestion}
            onChange={(e) => setAssistantQuestion(e.target.value)}
            placeholder="Ask about this track or artist..."
            aria-label="Ask about this track or artist"
            style={{
              flex: 1,
              padding: "7px 10px",
              borderRadius: "6px",
              border: "1px solid rgba(255,255,255,0.16)",
              backgroundColor: "rgba(0,0,0,0.35)",
              color: "#ffffff",
              fontSize: "13px"
            }}
          />
          <button
            type="submit"
            style={{
              padding: "7px 12px",
              borderRadius: "6px",
              border: "1px solid #ff1a1a",
              backgroundColor: "rgba(255, 26, 26, 0.2)",
              color: "#ffffff",
              fontSize: "12px",
              cursor: "pointer"
            }}
          >
            Ask DJ
          </button>
        </form>

        <div
          className="commentary-attribution-wrapper"
          style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}
        >
          {bridgePhase !== "idle" && (
            <span className="commentary-attribution-pill">On air: {BRIDGE_PHASE_LABELS[bridgePhase]}</span>
          )}
          {isInFinalThirtyWindow && (
            <span className="commentary-attribution-pill">
              Building commentary ({thirtySecCountdown}s)
            </span>
          )}
          <span className="commentary-attribution-pill">
            {commentaryState.source || "SoundBooth"}
          </span>
        </div>
      </div>

      <button type="button" className="soundbooth-control-room-btn" onClick={onOpenControlRoom}>
        <i className="fa-solid fa-sliders"></i>
        <span>🎛️ OPEN DJ CONTROL ROOM</span>
      </button>

      {isQueueOpen && (
        <div className="soundbooth-queue-overlay">
          <div className="soundbooth-queue-drawer">
            <div className="queue-drawer-header">
              <div className="queue-drawer-title-group">
                <h3>{queueMeta.name}</h3>
                <span className="queue-subtitle">
                  {queueMeta.platforms.map((p) => p.icon).join(" ")} Connected Playlist • {queueMeta.tracks.length} Tracks
                </span>
              </div>
              <button type="button" className="queue-close-btn" onClick={() => setIsQueueOpen(false)} title="Close Queue">
                <i className="fa-solid fa-xmark"></i>
              </button>
            </div>

            <div className="queue-tracks-list">
              {queueMeta.tracks.map((track, idx) => {
                let statusClass = "";
                if (track.status === "played") statusClass = "track-played";
                if (track.status === "current") statusClass = "track-current";
                if (track.status === "upcoming") statusClass = "track-upcoming";

                return (
                  <div
                    key={track.id}
                    className={`queue-track-item ${statusClass}`}
                    onClick={() => handleSelectQueueTrack(idx)}
                  >
                    <span className="track-number">
                      {track.status === "current" ? "▶" : String(idx + 1).padStart(2, "0")}
                    </span>
                    <div className="queue-track-meta">
                      <span className="queue-track-title">{track.title}</span>
                      <span className="queue-track-artist">{track.artist}</span>
                    </div>
                    <span className="queue-track-status-badge">
                      {track.status === "played" && "Played"}
                      {track.status === "current" && (
                        <span className="now-playing-badge-inner">
                          <span className={`equalizer-bars ${isPlaying ? "is-animating" : ""}`} aria-hidden="true">
                            <span className="eq-bar eq-bar-1"></span>
                            <span className="eq-bar eq-bar-2"></span>
                            <span className="eq-bar eq-bar-3"></span>
                          </span>
                          <span>Now Playing</span>
                        </span>
                      )}
                      {track.status === "upcoming" && "Up Next"}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}