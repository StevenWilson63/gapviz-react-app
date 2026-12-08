// src/components/soundbooth/SoundBooth.jsx

import React, { useState, useEffect, useRef, useCallback } from "react";
import { usePlayer } from "../../context/PlayerContext";
import {
  fetchTrackCommentary,
  getActiveDjPersona,
  prefetchTrackBothSlots
} from "../../services/commentaryService";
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
const PREP_WINDOW_MS = 30000; // Final 30s build window before track end
const OUTRO_DUCK_WINDOW_MS = 5000; // ~5s before track ends: duck music and start outro speech
const BETWEEN_SEGMENTS_PAUSE_MS = 750; // Audible breath between outro and intro
const POST_SPEECH_FADE_IN_MS = 1000; // Fade into full volume within ~1s after intro speech finishes
const SKIP_DISMISS_STORAGE_KEY = "gapviz_hide_skip_warning_v1";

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
  const [slotPhase, setSlotPhase] = useState("outro");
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
  const [autoSpeakEnabled, setAutoSpeakEnabled] = useState(() => {
    try {
      return localStorage.getItem("gapviz_auto_speak_v1") === "true";
    } catch {
      return false;
    }
  });

  const savedUserVolumeRef = useRef(volume > 0 ? volume : 0.8);
  const isDuckingRef = useRef(false);
  const isFadingInRef = useRef(false);
  const fadeIntervalRef = useRef(null);
  const waitingForBridgeIntroTrackRef = useRef(false);
  const introHoldActiveRef = useRef(false);
  const outroSpeakingRef = useRef(false);
  const outroSpeechPromiseRef = useRef(Promise.resolve());
  const introSpeechPromiseRef = useRef(Promise.resolve());
  const prevTrackIdRef = useRef("");
  const lastPlaybackStateRef = useRef({ trackId: "", posMs: 0, durMs: 0 });
  const prepTriggeredForTrackRef = useRef("");
  const prefetchedNextTrackRef = useRef("");
  const outroTriggeredForTrackRef = useRef("");
  const spokenOutrosRef = useRef(new Set());
  const spokenIntrosRef = useRef(new Set());
  const sessionGenerationRef = useRef(0);
  const transitionTimerRef = useRef(null);

  const clearTransitionTimer = useCallback(() => {
    if (transitionTimerRef.current) {
      clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
  }, []);

  const stopFadeInterval = useCallback(() => {
    if (fadeIntervalRef.current) {
      clearInterval(fadeIntervalRef.current);
      fadeIntervalRef.current = null;
    }
    isFadingInRef.current = false;
  }, []);

  const getDuckedLevel = useCallback(() => {
    const cfg = getSavedDjConfig();
    const base = savedUserVolumeRef.current > 0 ? savedUserVolumeRef.current : 0.8;
    const rawDip = typeof cfg.duckingLevel === "number" ? cfg.duckingLevel : 25;
    const ratio = rawDip > 0 && rawDip <= 1 ? rawDip : Math.max(0.08, Math.min(0.45, rawDip / 100));
    return Math.max(0.04, Math.min(base * 0.45, base * ratio));
  }, []);

  const duckAudioNow = useCallback(async () => {
    stopFadeInterval();
    if (!isDuckingRef.current) {
      savedUserVolumeRef.current = volume > 0 ? volume : savedUserVolumeRef.current || 0.8;
      isDuckingRef.current = true;
    }
    await setVolume(getDuckedLevel());
  }, [volume, getDuckedLevel, setVolume, stopFadeInterval]);

  const restoreAudioNow = useCallback(
    async (force = false) => {
      if (!force && (isFadingInRef.current || outroSpeakingRef.current || introHoldActiveRef.current)) {
        return;
      }
      stopFadeInterval();
      introHoldActiveRef.current = false;
      waitingForBridgeIntroTrackRef.current = false;
      if (isDuckingRef.current) {
        isDuckingRef.current = false;
        await setVolume(savedUserVolumeRef.current || 0.8);
      }
    },
    [setVolume, stopFadeInterval]
  );

  const fadeIntoFullVolumeAfterSpeech = useCallback(
    async (genAtStart, durationMsToFade = POST_SPEECH_FADE_IN_MS) => {
      if (genAtStart !== sessionGenerationRef.current) return;

      stopFadeInterval();
      isFadingInRef.current = true;
      introHoldActiveRef.current = false;
      waitingForBridgeIntroTrackRef.current = false;

      const targetVol = savedUserVolumeRef.current || 0.8;
      const startVol = getDuckedLevel();
      isDuckingRef.current = true;
      await setVolume(startVol);
      await setDjHoldPlayback(false);

      const steps = 8;
      const stepMs = Math.max(80, Math.round(durationMsToFade / steps));
      let step = 0;

      fadeIntervalRef.current = setInterval(async () => {
        if (genAtStart !== sessionGenerationRef.current) {
          stopFadeInterval();
          return;
        }
        step += 1;
        const pct = Math.min(1, step / steps);
        const nextVol = startVol + (targetVol - startVol) * pct;
        await setVolume(Number(nextVol.toFixed(3)));

        if (step >= steps) {
          stopFadeInterval();
          isDuckingRef.current = false;
          await setVolume(targetVol);
        }
      }, stepMs);
    },
    [getDuckedLevel, setVolume, setDjHoldPlayback, stopFadeInterval]
  );

  const dumpCommentaryAndSilence = useCallback(
    async (showSkipNotice = true) => {
      clearTransitionTimer();
      sessionGenerationRef.current += 1;
      outroSpeakingRef.current = false;
      const wasHeld = introHoldActiveRef.current;
      introHoldActiveRef.current = false;
      waitingForBridgeIntroTrackRef.current = false;
      voiceService.stop();
      if (wasHeld) {
        await setDjHoldPlayback(false);
      }
      await restoreAudioNow(true);
      setCommentaryReadyForCue(false);
      setCueKey("");

      if (showSkipNotice) {
        setSkipSilenceActive(true);
      }
    },
    [clearTransitionTimer, restoreAudioNow, setDjHoldPlayback]
  );

  useEffect(() => {
    const onConfigChanged = () => setConfigEpoch((prev) => prev + 1);
    window.addEventListener("gapviz:dj-config-changed", onConfigChanged);
    return () => window.removeEventListener("gapviz:dj-config-changed", onConfigChanged);
  }, []);

  useEffect(() => {
    const unsubscribe = voiceService.subscribe((speaking) => {
      setIsDjSpeaking(speaking);
      if (
        !speaking &&
        !outroSpeakingRef.current &&
        !introHoldActiveRef.current &&
        !waitingForBridgeIntroTrackRef.current &&
        !isFadingInRef.current
      ) {
        restoreAudioNow(false);
      }
    });
    return () => {
      unsubscribe();
      clearTransitionTimer();
      stopFadeInterval();
      voiceService.stop();
    };
  }, [clearTransitionTimer, restoreAudioNow, stopFadeInterval]);

  useEffect(() => {
    if (volume > 0 && !isDuckingRef.current && !isFadingInRef.current) {
      savedUserVolumeRef.current = volume;
    }
  }, [volume]);

  const trackIdentity = currentTrack?.trackKey || currentTrack?.id || currentTrack?.title || "";
  const effectiveDur = durationMs > 0 ? durationMs : currentTrack?.durationMs || 0;

  useEffect(() => {
    if (!trackIdentity) return;
    lastPlaybackStateRef.current = {
      trackId: trackIdentity,
      posMs: positionMs,
      durMs: effectiveDur
    };
  }, [trackIdentity, positionMs, effectiveDur]);

  // Wait for any active outro speech to finish before revealing and speaking the incoming track's intro
  useEffect(() => {
    if (!trackIdentity) return;
    if (prevTrackIdRef.current && prevTrackIdRef.current !== trackIdentity) {
      clearTransitionTimer();
      const prev = lastPlaybackStateRef.current;
      const hadOutroTriggeredOnPrev = outroTriggeredForTrackRef.current === prevTrackIdRef.current;
      const finishedNaturally =
        hadOutroTriggeredOnPrev ||
        (prev.durMs > 2000 && prev.posMs > 2000 && prev.durMs - prev.posMs <= 6500);

      setActiveQuestion("");
      setAssistantQuestion("");
      prepTriggeredForTrackRef.current = "";
      prefetchedNextTrackRef.current = "";
      outroTriggeredForTrackRef.current = "";

      const mode = resolveEffectiveTiming(getSavedDjConfig().commentaryTiming, trackIdentity);
      const shouldDeliverIntro =
        finishedNaturally &&
        (waitingForBridgeIntroTrackRef.current ||
          mode === "Bridge (Both Outro & Intro)" ||
          mode === "Beginning of Track");

      if (shouldDeliverIntro) {
        waitingForBridgeIntroTrackRef.current = false;
        introHoldActiveRef.current = true;
        setDjHoldPlayback(true);
        setSkipSilenceActive(false);

        const activateIntroAfterOutroFinishes = async () => {
          // Allow in-flight outro speech to finish naturally; cap wait at 15s for safety
          await Promise.race([
            outroSpeechPromiseRef.current.catch(() => {}),
            sleepMs(15000)
          ]);
          if (prevTrackIdRef.current !== trackIdentity) return;
          setSlotPhase("intro");
          setCueKey(`${trackIdentity}:intro`);
          setCommentaryReadyForCue(true);
        };

        if (outroSpeakingRef.current) {
          activateIntroAfterOutroFinishes();
        } else {
          setSlotPhase("intro");
          setCueKey(`${trackIdentity}:intro`);
          setCommentaryReadyForCue(true);
        }
      } else if (!finishedNaturally && !introHoldActiveRef.current) {
        dumpCommentaryAndSilence(true);
      } else {
        setSkipSilenceActive(false);
        if (!introHoldActiveRef.current) {
          setCommentaryReadyForCue(false);
        }
      }
    }
    prevTrackIdRef.current = trackIdentity;
  }, [trackIdentity, clearTransitionTimer, dumpCommentaryAndSilence, setDjHoldPlayback]);

  // 1. Final 30s before track finishes: warm both intro & outro for current track and next upcoming track
  useEffect(() => {
    if (!trackIdentity || !effectiveDur || effectiveDur <= PREP_WINDOW_MS) return;
    const remainingMs = effectiveDur - positionMs;
    const inFinalThirtySeconds = positionMs > 1000 && remainingMs > 0 && remainingMs <= PREP_WINDOW_MS;

    if (inFinalThirtySeconds && prepTriggeredForTrackRef.current !== trackIdentity) {
      prepTriggeredForTrackRef.current = trackIdentity;
      setSkipSilenceActive(false);
      if (!outroSpeakingRef.current && slotPhase !== "intro") {
        setSlotPhase("outro");
        setCueKey(`${trackIdentity}:outro`);
      }
      setCommentaryReadyForCue(true);

      const persona = getActiveDjPersona();
      prefetchTrackBothSlots(currentTrack, {
        persona: persona.id,
        playlistName: queueMeta?.name
      });

      const tracks = Array.isArray(queueMeta?.tracks) ? queueMeta.tracks : [];
      const currentIdx = tracks.findIndex(
        (t) =>
          t.status === "current" ||
          (t.trackKey && currentTrack?.trackKey && t.trackKey === currentTrack.trackKey)
      );
      const upcomingTrack =
        currentIdx >= 0 && currentIdx + 1 < tracks.length
          ? tracks[currentIdx + 1]
          : tracks.find((t) => t.status === "upcoming") || null;

      const upcomingKey = upcomingTrack?.trackKey || upcomingTrack?.id || upcomingTrack?.title || "";
      if (upcomingTrack && upcomingKey && prefetchedNextTrackRef.current !== upcomingKey) {
        prefetchedNextTrackRef.current = upcomingKey;
        prefetchTrackBothSlots(upcomingTrack, {
          persona: persona.id,
          playlistName: queueMeta?.name
        });
      }
    }
  }, [trackIdentity, positionMs, effectiveDur, currentTrack, queueMeta, slotPhase]);

  // 2. ~5s before end of track: duck music immediately and cue outro speech
  useEffect(() => {
    if (!trackIdentity || !effectiveDur || effectiveDur <= OUTRO_DUCK_WINDOW_MS) return;
    if (!autoSpeakEnabled || skipSilenceActive || !commentaryReadyForCue) return;

    const remainingMs = effectiveDur - positionMs;
    const inFiveSecondWindow =
      isPlaying && positionMs > 1000 && remainingMs > 0 && remainingMs <= OUTRO_DUCK_WINDOW_MS;

    if (inFiveSecondWindow && outroTriggeredForTrackRef.current !== trackIdentity) {
      outroTriggeredForTrackRef.current = trackIdentity;
      const mode = resolveEffectiveTiming(getSavedDjConfig().commentaryTiming, trackIdentity);
      waitingForBridgeIntroTrackRef.current = mode === "Bridge (Both Outro & Intro)";

      duckAudioNow();
      setSlotPhase("outro");
      setCueKey(`${trackIdentity}:outro`);
    }
  }, [
    trackIdentity,
    effectiveDur,
    positionMs,
    isPlaying,
    autoSpeakEnabled,
    skipSilenceActive,
    commentaryReadyForCue,
    duckAudioNow
  ]);

  // Fetch commentary for active cue / question — never overwrite outro text while outro is still speaking
  useEffect(() => {
    if (!isOpen || !currentTrack) return undefined;

    const resolvedPersona = getActiveDjPersona();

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
      setCommentaryState((prev) => {
        if (outroSpeakingRef.current && prev.isRealCommentary) {
          return prev;
        }
        return {
          text: "Standby — commentary will start building in the final 30 seconds of this track.",
          source: "SoundBooth",
          personaLabel: resolvedPersona.label,
          loading: false,
          isRealCommentary: false,
          cueKey: ""
        };
      });
      return undefined;
    }

    if (outroSpeakingRef.current && slotPhase === "intro" && !activeQuestion) {
      return undefined;
    }

    const controller = new AbortController();
    const genAtStart = sessionGenerationRef.current;
    const currentCueSnapshot = cueKey;

    setCommentaryState((prev) => ({
      ...prev,
      personaLabel: resolvedPersona.label,
      loading: true,
      isRealCommentary: false,
      cueKey: currentCueSnapshot
    }));

    fetchTrackCommentary(currentTrack, {
      persona: resolvedPersona.id,
      question: activeQuestion,
      slotPhase,
      playlistName: queueMeta?.name,
      signal: controller.signal
    })
      .then((result) => {
        if (genAtStart !== sessionGenerationRef.current) return;
        let text = result.text;
        if (!activeQuestion && slotPhase === "intro" && currentTrack?.title) {
          const introPrefix = currentTrack.artist
            ? `Coming in with "${currentTrack.title}" by ${currentTrack.artist}. `
            : `Coming in with "${currentTrack.title}". `;
          if (!text.toLowerCase().includes(String(currentTrack.title).toLowerCase())) {
            text = `${introPrefix}${text}`;
          }
        }
        setCommentaryState({
          text,
          source: result.source || "MusicBrainz",
          personaLabel: resolvedPersona.label,
          loading: false,
          isRealCommentary: true,
          cueKey: currentCueSnapshot
        });
      })
      .catch((err) => {
        if (err?.name === "AbortError" || genAtStart !== sessionGenerationRef.current) return;
        const albumNote =
          currentTrack.album && currentTrack.album !== "Master Vault"
            ? ` from ${currentTrack.album}`
            : "";
        const fallbackLine =
          slotPhase === "intro"
            ? `Coming in with "${currentTrack.title}" by ${currentTrack.artist}${albumNote}.`
            : `"${currentTrack.title}" by ${currentTrack.artist}${albumNote}.`;
        setCommentaryState({
          text: fallbackLine,
          source: "MusicBrainz",
          personaLabel: resolvedPersona.label,
          loading: false,
          isRealCommentary: true,
          cueKey: currentCueSnapshot
        });
      });

    return () => controller.abort();
  }, [
    isOpen,
    currentTrack,
    activeQuestion,
    configEpoch,
    slotPhase,
    cueKey,
    commentaryReadyForCue,
    skipSilenceActive,
    hideSkipWarning,
    queueMeta?.name
  ]);

  const speakCommentarySegment = useCallback(
    async (textToSpeak, { isIntro = false, pauseBeforeStartMs = 0, expectedCueKey = "" } = {}) => {
      if (!textToSpeak) return;
      const genAtStart = sessionGenerationRef.current;

      if (!isIntro) {
        outroSpeakingRef.current = true;
      } else {
        introHoldActiveRef.current = true;
        await setDjHoldPlayback(true);
      }

      const runSegment = async () => {
        if (!isIntro) {
          // Outro runs immediately without interrupting or being aborted by incoming track events
          await duckAudioNow();
          try {
            if (expectedCueKey) {
              setCommentaryState((prev) =>
                prev.cueKey === expectedCueKey ? { ...prev, text: textToSpeak } : prev
              );
            }
            await voiceService.speakCommentary(textToSpeak);
          } finally {
            outroSpeakingRef.current = false;
            if (!introHoldActiveRef.current && !waitingForBridgeIntroTrackRef.current) {
              await restoreAudioNow(false);
            }
          }
          return;
        }

        // Intro waits for any outro speech to finish first, then speaks the exact intro text in the box
        await outroSpeechPromiseRef.current.catch(() => {});
        if (genAtStart !== sessionGenerationRef.current) {
          introHoldActiveRef.current = false;
          await setDjHoldPlayback(false);
          return;
        }

        if (pauseBeforeStartMs > 0) {
          await sleepMs(pauseBeforeStartMs);
          if (genAtStart !== sessionGenerationRef.current) {
            introHoldActiveRef.current = false;
            await setDjHoldPlayback(false);
            return;
          }
        }

        await duckAudioNow();
        introHoldActiveRef.current = true;
        await setDjHoldPlayback(true);

        try {
          if (expectedCueKey && genAtStart === sessionGenerationRef.current) {
            setCommentaryState((prev) =>
              prev.cueKey === expectedCueKey ? { ...prev, text: textToSpeak } : prev
            );
          }
          await voiceService.speakCommentary(textToSpeak);
        } finally {
          if (genAtStart === sessionGenerationRef.current) {
            await fadeIntoFullVolumeAfterSpeech(genAtStart, POST_SPEECH_FADE_IN_MS);
          }
        }
      };

      if (!isIntro) {
        outroSpeechPromiseRef.current = runSegment();
        return outroSpeechPromiseRef.current;
      }

      introSpeechPromiseRef.current = runSegment();
      return introSpeechPromiseRef.current;
    },
    [duckAudioNow, fadeIntoFullVolumeAfterSpeech, restoreAudioNow, setDjHoldPlayback]
  );

  // Speak outro at ~5s remaining
  useEffect(() => {
    if (
      !autoSpeakEnabled ||
      skipSilenceActive ||
      commentaryState.loading ||
      !commentaryState.isRealCommentary ||
      !commentaryState.text ||
      slotPhase !== "outro" ||
      outroTriggeredForTrackRef.current !== trackIdentity
    ) {
      return;
    }

    const outroKey = `${trackIdentity}:outro`;
    if (spokenOutrosRef.current.has(outroKey)) return;

    spokenOutrosRef.current.add(outroKey);
    speakCommentarySegment(commentaryState.text, {
      isIntro: false,
      pauseBeforeStartMs: 0,
      expectedCueKey: commentaryState.cueKey
    });
  }, [
    autoSpeakEnabled,
    skipSilenceActive,
    commentaryState.loading,
    commentaryState.isRealCommentary,
    commentaryState.text,
    commentaryState.cueKey,
    slotPhase,
    trackIdentity,
    speakCommentarySegment
  ]);

  // Speak intro only after intro commentary is active and outro speech has finished
  useEffect(() => {
    if (
      !autoSpeakEnabled ||
      skipSilenceActive ||
      commentaryState.loading ||
      !commentaryState.isRealCommentary ||
      !commentaryState.text ||
      slotPhase !== "intro" ||
      !trackIdentity ||
      commentaryState.cueKey !== `${trackIdentity}:intro`
    ) {
      return;
    }

    const introKey = `${trackIdentity}:intro`;
    if (spokenIntrosRef.current.has(introKey)) return;

    spokenIntrosRef.current.add(introKey);
    speakCommentarySegment(commentaryState.text, {
      isIntro: true,
      pauseBeforeStartMs: BETWEEN_SEGMENTS_PAUSE_MS,
      expectedCueKey: commentaryState.cueKey
    });
  }, [
    autoSpeakEnabled,
    skipSilenceActive,
    commentaryState.loading,
    commentaryState.isRealCommentary,
    commentaryState.text,
    commentaryState.cueKey,
    slotPhase,
    trackIdentity,
    speakCommentarySegment
  ]);

  const handleToggleSpeak = useCallback(async () => {
    if (isDjSpeaking) {
      voiceService.stop();
      await restoreAudioNow(true);
      await setDjHoldPlayback(false);
      return;
    }
    if (!commentaryState.text || !commentaryState.isRealCommentary) return;
    await speakCommentarySegment(commentaryState.text, {
      isIntro: slotPhase === "intro",
      pauseBeforeStartMs: 0,
      expectedCueKey: commentaryState.cueKey
    });
  }, [
    isDjSpeaking,
    commentaryState.text,
    commentaryState.isRealCommentary,
    commentaryState.cueKey,
    restoreAudioNow,
    setDjHoldPlayback,
    speakCommentarySegment,
    slotPhase
  ]);

  const handleToggleAutoSpeak = () => {
    setAutoSpeakEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("gapviz_auto_speak_v1", String(next));
      } catch {
        // Ignore storage errors
      }
      if (!next) {
        waitingForBridgeIntroTrackRef.current = false;
        voiceService.stop();
        restoreAudioNow(true);
        setDjHoldPlayback(false);
      }
      return next;
    });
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
    if (nextVol > 0 && !isDuckingRef.current && !isFadingInRef.current) {
      savedUserVolumeRef.current = nextVol;
    }
    setVolume(nextVol);
  };

  const handleToggleMute = () => {
    if (volume > 0) {
      if (!isDuckingRef.current && !isFadingInRef.current) savedUserVolumeRef.current = volume;
      setVolume(0);
    } else {
      const restoreVol = savedUserVolumeRef.current > 0 ? savedUserVolumeRef.current : 0.8;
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
            <span className="playlist-name">{queueMeta?.name || "Queue"}</span>
          </div>
        </div>
        <div className="playlist-bar-right">
          <div className="platform-badges">
            {(queueMeta?.platforms || []).map((p, idx) => (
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
          src={currentTrack?.artworkUrl}
          alt="Album Art"
          className="soundbooth-art"
        />
        <h2 className="soundbooth-song-title">{currentTrack?.title || "Unknown Track"}</h2>
        <p className="soundbooth-artist">{currentTrack?.artist || "Unknown Artist"}</p>
        <p className="soundbooth-album">Album: {currentTrack?.album || "Master Vault"}</p>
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
          <span>{durationMs > 0 ? formatTime(durationMs) : currentTrack?.duration || "4:17"}</span>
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
                <h3>{queueMeta?.name || "Queue"}</h3>
                <span className="queue-subtitle">
                  {(queueMeta?.platforms || []).map((p) => p.icon).join(" ")} Connected Playlist • {(queueMeta?.tracks || []).length} Tracks
                </span>
              </div>
              <button type="button" className="queue-close-btn" onClick={() => setIsQueueOpen(false)} title="Close Queue">
                <i className="fa-solid fa-xmark"></i>
              </button>
            </div>

            <div className="queue-tracks-list">
              {(queueMeta?.tracks || []).map((track, idx) => {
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