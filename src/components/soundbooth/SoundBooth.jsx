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
  const [transitionTriggerId, setTransitionTriggerId] = useState(0);
  const [assistantQuestion, setAssistantQuestion] = useState("");
  const [activeQuestion, setActiveQuestion] = useState("");
  const [commentaryFontSize, setCommentaryFontSize] = useState(15);
  const [commentaryState, setCommentaryState] = useState({
    text: "Cueing up liner notes and track context...",
    source: "MusicBrainz",
    personaLabel: "The Curator",
    loading: false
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

  const lastVolumeRef = useRef(volume > 0 ? volume : 0.8);
  const preDuckVolumeRef = useRef(null);
  const prevTrackIdRef = useRef("");
  const endTriggeredForTrackRef = useRef("");
  const pendingAutoSpeakRef = useRef(false);

  useEffect(() => {
    const onConfigChanged = () => setConfigEpoch((prev) => prev + 1);
    window.addEventListener("gapviz:dj-config-changed", onConfigChanged);
    return () => window.removeEventListener("gapviz:dj-config-changed", onConfigChanged);
  }, []);

  useEffect(() => {
    const unsubscribe = voiceService.subscribe((speaking) => {
      setIsDjSpeaking(speaking);
    });
    return () => {
      unsubscribe();
      voiceService.stop();
    };
  }, []);

  useEffect(() => {
    if (volume > 0 && preDuckVolumeRef.current === null) {
      lastVolumeRef.current = volume;
    }
  }, [volume]);

  const trackIdentity = currentTrack?.trackKey || currentTrack?.id || currentTrack?.title || "";

  // Detect song change & cue commentary for the new song
  useEffect(() => {
    if (!trackIdentity) return;
    if (prevTrackIdRef.current && prevTrackIdRef.current !== trackIdentity) {
      setActiveQuestion("");
      setAssistantQuestion("");
      endTriggeredForTrackRef.current = "";
      pendingAutoSpeakRef.current = true;
      setTransitionTriggerId((n) => n + 1);
    }
    prevTrackIdRef.current = trackIdentity;
  }, [trackIdentity]);

  // Detect song finishing / reaching outro window and trigger commentary
  useEffect(() => {
    if (!trackIdentity || !durationMs || durationMs <= 1000) return;
    const remainingMs = durationMs - positionMs;
    const nearEnd = positionMs > 2000 && remainingMs <= 1200;
    const endedWhilePaused = !isPlaying && positionMs > 2000 && remainingMs <= 2000;

    if ((nearEnd || endedWhilePaused) && endTriggeredForTrackRef.current !== trackIdentity) {
      endTriggeredForTrackRef.current = trackIdentity;
      pendingAutoSpeakRef.current = true;
      setTransitionTriggerId((n) => n + 1);
    }
  }, [trackIdentity, positionMs, durationMs, isPlaying]);

  useEffect(() => {
    if (!isOpen || !currentTrack) return undefined;

    const controller = new AbortController();
    const resolvedPersona = resolvePersonaForTrack(currentTrack);

    setCommentaryState((prev) => ({
      ...prev,
      personaLabel: resolvedPersona.label,
      loading: true
    }));

    fetchTrackCommentary(currentTrack, {
      persona: resolvedPersona.id,
      question: activeQuestion,
      forceRefresh: transitionTriggerId > 0,
      signal: controller.signal
    })
      .then((result) => {
        setCommentaryState({
          text: result.text,
          source: result.source || "MusicBrainz",
          personaLabel: resolvedPersona.label,
          loading: false
        });
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        const albumNote =
          currentTrack.album && currentTrack.album !== "Master Vault"
            ? ` from ${currentTrack.album}`
            : "";
        setCommentaryState({
          text: `Spinning '${currentTrack.title}' by ${currentTrack.artist}${albumNote}.`,
          source: "MusicBrainz",
          personaLabel: resolvedPersona.label,
          loading: false
        });
      });

    return () => controller.abort();
  }, [isOpen, currentTrack, activeQuestion, configEpoch, transitionTriggerId]);

  const speakWithDucking = useCallback(
    async (textToSpeak) => {
      if (!textToSpeak) return;
      const djCfg = getSavedDjConfig();
      const dipPercent = typeof djCfg.duckingLevel === "number" ? djCfg.duckingLevel : 30;
      const savedVol = volume > 0 ? volume : lastVolumeRef.current || 0.8;

      if (isPlaying) {
        preDuckVolumeRef.current = savedVol;
        const duckedVol = Math.max(0.05, Math.min(savedVol, savedVol * (dipPercent / 100)));
        await setVolume(duckedVol);
      }

      await voiceService.speakCommentary(textToSpeak);

      if (preDuckVolumeRef.current !== null) {
        const restoreVol = preDuckVolumeRef.current;
        preDuckVolumeRef.current = null;
        await setVolume(restoreVol);
      }
    },
    [volume, isPlaying, setVolume]
  );

  // Auto-speak when a song finishes or transitions and Auto-DJ is ON
  useEffect(() => {
    if (!autoSpeakEnabled || commentaryState.loading || !commentaryState.text) return;
    if (!pendingAutoSpeakRef.current) return;
    pendingAutoSpeakRef.current = false;

    if (isOpen) {
      speakWithDucking(commentaryState.text);
    } else {
      voiceService.speakCommentary(commentaryState.text);
    }
  }, [autoSpeakEnabled, commentaryState.loading, commentaryState.text, isOpen, speakWithDucking]);

  const handleToggleSpeak = useCallback(async () => {
    if (isDjSpeaking) {
      voiceService.stop();
      if (preDuckVolumeRef.current !== null) {
        const restoreVol = preDuckVolumeRef.current;
        preDuckVolumeRef.current = null;
        await setVolume(restoreVol);
      }
      return;
    }
    if (!commentaryState.text) return;
    await speakWithDucking(commentaryState.text);
  }, [isDjSpeaking, commentaryState.text, speakWithDucking, setVolume]);

  const handleToggleAutoSpeak = () => {
    setAutoSpeakEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("gapviz_auto_speak_v1", String(next));
      } catch {
        // Ignore storage errors
      }
      if (next && commentaryState.text && !commentaryState.loading) {
        speakWithDucking(commentaryState.text);
      } else if (!next) {
        voiceService.stop();
      }
      return next;
    });
  };

  if (!isOpen) return null;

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
    if (nextVol > 0) {
      lastVolumeRef.current = nextVol;
    }
    setVolume(nextVol);
  };

  const handleToggleMute = () => {
    if (volume > 0) {
      lastVolumeRef.current = volume;
      setVolume(0);
    } else {
      const restoreVol = lastVolumeRef.current > 0 ? lastVolumeRef.current : 0.8;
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
        <button type="button" className="soundbooth-sub-control-btn" onClick={playPrevious} title="Previous Track">
          <i className="fa-solid fa-backward-step"></i>
        </button>
        <button type="button" className="soundbooth-main-play-btn" onClick={togglePlay} title={isPlaying ? "Pause" : "Play"}>
          <i className={`fa-solid ${isPlaying ? "fa-pause" : "fa-play"}`}></i>
        </button>
        <button type="button" className="soundbooth-sub-control-btn" onClick={playNext} title="Next Track">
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
              disabled={commentaryState.loading || !commentaryState.text}
              style={{
                background: isDjSpeaking ? "#ff1a1a" : "rgba(255, 26, 26, 0.14)",
                border: "1px solid #ff1a1a",
                color: "#ffffff",
                padding: "4px 10px",
                borderRadius: "999px",
                fontSize: "11px",
                fontWeight: 700,
                cursor: commentaryState.loading || !commentaryState.text ? "not-allowed" : "pointer"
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
              title="Automatically read commentary when a song ends or a new track loads"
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

        <div className="commentary-attribution-wrapper">
          <span className="commentary-attribution-pill">
            {commentaryState.loading ? "Looking up notes..." : commentaryState.source}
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
                    onClick={() => {
                      selectQueueIndex(idx);
                      setIsQueueOpen(false);
                    }}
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