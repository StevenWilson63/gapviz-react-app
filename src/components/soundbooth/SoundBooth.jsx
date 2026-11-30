// src/pages/soundbooth/SoundBooth.jsx

import React, { useState, useEffect, useCallback, useRef } from "react";
import { usePlayer } from "../../context/PlayerContext";
import { fetchTrackCommentary, getActiveDjPersona } from "../../services/commentaryService";
import { voiceService } from "../../services/voiceService";
import "./SoundBooth.css";

const formatTime = (ms) => {
  if (!ms || ms < 0) return "0:00";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
};

function CanvasTeleprompter({ text, isPlaying }) {
  const canvasRef = useRef(null);
  const scrollOffsetRef = useRef(0);

  useEffect(() => {
    scrollOffsetRef.current = 0;
  }, [text]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let animationFrameId;
    let lastTime = performance.now();

    const draw = (now) => {
      const dt = (now - lastTime) / 1000;
      lastTime = now;

      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const width = rect.width || 600;
      const height = rect.height || 130;

      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const fontSize = width < 480 ? 18 : 22;
      const lineHeight = fontSize * 1.45;
      ctx.font = `600 ${fontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";

      const paddingX = 16;
      const maxWidth = Math.max(120, width - paddingX * 2);
      const words = (text || "").split(" ");
      const lines = [];
      let currentLine = "";

      for (let i = 0; i < words.length; i++) {
        const testLine = currentLine ? `${currentLine} ${words[i]}` : words[i];
        const metrics = ctx.measureText(testLine);
        if (metrics.width > maxWidth && currentLine) {
          lines.push(currentLine);
          currentLine = words[i];
        } else {
          currentLine = testLine;
        }
      }
      if (currentLine) lines.push(currentLine);

      const totalTextHeight = lines.length * lineHeight;
      const maxScroll = Math.max(0, totalTextHeight - height + 16);

      if (isPlaying && maxScroll > 0) {
        scrollOffsetRef.current += 18 * dt;
        if (scrollOffsetRef.current > maxScroll + 24) {
          scrollOffsetRef.current = 0;
        }
      }

      const startY = maxScroll > 0 ? 10 - scrollOffsetRef.current : Math.max(10, (height - totalTextHeight) / 2);

      lines.forEach((line, idx) => {
        ctx.fillText(line, paddingX, startY + idx * lineHeight);
      });

      ctx.restore();
      animationFrameId = requestAnimationFrame(draw);
    };

    animationFrameId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(animationFrameId);
  }, [text, isPlaying]);

  return (
    <div className="teleprompter-canvas-wrap">
      <canvas ref={canvasRef} className="teleprompter-canvas" />
    </div>
  );
}

export default function SoundBooth({ onNavigate }) {
  const {
    currentTrack,
    isPlaying,
    positionMs,
    durationMs,
    volume,
    isShuffled,
    repeatMode,
    toggleShuffle,
    cycleRepeatMode,
    togglePlay,
    playNext,
    playPrevious,
    seekToMs,
    setVolume,
    selectQueueIndex,
    queueMeta,
    spotifyPlayerReady,
    playbackError
  } = usePlayer();

  const [isSeeking, setIsSeeking] = useState(false);
  const [seekPreviewMs, setSeekPreviewMs] = useState(0);
  const [isQueueOpen, setIsQueueOpen] = useState(false);

  const [commentaryText, setCommentaryText] = useState("");
  const [commentarySource, setCommentarySource] = useState("SoundBooth");
  const [isLoadingCommentary, setIsLoadingCommentary] = useState(false);

  const [isDjSpeaking, setIsDjSpeaking] = useState(false);
  const [autoSpeakEnabled, setAutoSpeakEnabled] = useState(() => {
    try {
      return localStorage.getItem("gapviz_auto_speak_v1") === "true";
    } catch {
      return false;
    }
  });
  const lastAutoSpokenKeyRef = useRef("");

  const activePersona = getActiveDjPersona();
  const displayPosMs = isSeeking ? seekPreviewMs : positionMs;
  const effectiveDurationMs = durationMs > 0 ? durationMs : 240000;
  const progressPercent = Math.min(100, Math.max(0, (displayPosMs / effectiveDurationMs) * 100));
  const volumePercent = Math.round((volume ?? 0.8) * 100);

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
    if (!currentTrack) return;
    const controller = new AbortController();
    setIsLoadingCommentary(true);

    fetchTrackCommentary(currentTrack, {
      persona: activePersona.id,
      signal: controller.signal
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setCommentaryText(res?.text || "");
        setCommentarySource(res?.source || "SoundBooth");
        setIsLoadingCommentary(false);
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        setCommentaryText(`Spinning "${currentTrack.title}" by ${currentTrack.artist}.`);
        setCommentarySource("SoundBooth");
        setIsLoadingCommentary(false);
      });

    return () => controller.abort();
  }, [currentTrack, activePersona.id]);

  const handleToggleSpeak = useCallback(async () => {
    if (isDjSpeaking) {
      voiceService.stop();
      return;
    }
    if (!commentaryText) return;

    const wasPlaying = isPlaying;
    if (wasPlaying) {
      await togglePlay();
    }

    await voiceService.speakCommentary(commentaryText, {
      persona: activePersona.id
    });

    if (wasPlaying) {
      await togglePlay();
    }
  }, [isDjSpeaking, commentaryText, isPlaying, togglePlay, activePersona.id]);

  const handleToggleAutoSpeak = () => {
    setAutoSpeakEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("gapviz_auto_speak_v1", String(next));
      } catch {
        // Ignore storage errors
      }
      if (!next) voiceService.stop();
      return next;
    });
  };

  useEffect(() => {
    if (!autoSpeakEnabled || isLoadingCommentary || !commentaryText) return;
    const speakKey = `${currentTrack?.trackKey || currentTrack?.id || ""}::${commentaryText}`;
    if (lastAutoSpokenKeyRef.current === speakKey) return;
    lastAutoSpokenKeyRef.current = speakKey;

    (async () => {
      const wasPlaying = isPlaying;
      if (wasPlaying) {
        await togglePlay();
      }
      await voiceService.speakCommentary(commentaryText, {
        persona: activePersona.id
      });
      if (wasPlaying) {
        await togglePlay();
      }
    })();
  }, [autoSpeakEnabled, isLoadingCommentary, commentaryText, currentTrack, isPlaying, togglePlay, activePersona.id]);

  const handleScrubChange = (e) => {
    const pct = Number(e.target.value);
    const nextMs = Math.round((pct / 100) * effectiveDurationMs);
    setIsSeeking(true);
    setSeekPreviewMs(nextMs);
  };

  const handleScrubCommit = (e) => {
    const pct = Number(e.target.value);
    const nextMs = Math.round((pct / 100) * effectiveDurationMs);
    setIsSeeking(false);
    seekToMs(nextMs);
  };

  const handleVolumeChange = (e) => {
    const nextVol = Number(e.target.value) / 100;
    setVolume(nextVol);
  };

  const handleSelectQueueTrack = (idx) => {
    selectQueueIndex(idx);
    setIsQueueOpen(false);
  };

  const queueTracks = queueMeta?.tracks || [];
  const activeQueueIndex = queueTracks.findIndex((t) => t.status === "current");

  const getRepeatIconClass = () => {
    if (repeatMode === "track") return "fa-solid fa-repeat";
    return "fa-solid fa-repeat";
  };

  const displayedCommentary = isLoadingCommentary
    ? `Loading ${activePersona.label} commentary for "${currentTrack?.title || "track"}"...`
    : commentaryText;

  return (
    <div className="soundbooth-screen">
      <div className="soundbooth-top-bar">
        <button
          className="soundbooth-back-btn"
          onClick={() => onNavigate && onNavigate("library")}
        >
          <i className="fa-solid fa-arrow-left"></i> Back to Library
        </button>

        <div className="soundbooth-queue-context">
          <span className="queue-context-label">PLAYING FROM</span>
          <span className="queue-context-name">{queueMeta?.name || "Library Queue"}</span>
          <div className="queue-platform-pills">
            {(queueMeta?.platforms || []).map((p, idx) => (
              <span key={idx} className="queue-platform-pill" title={p.name}>
                {p.icon} {p.name}
              </span>
            ))}
          </div>
          <span className="spotify-sdk-badge">
            {spotifyPlayerReady ? "● Spotify SDK Ready" : "○ Spotify Web / API"}
          </span>
        </div>

        <button
          className={`soundbooth-queue-toggle-btn ${isQueueOpen ? "active" : ""}`}
          onClick={() => setIsQueueOpen(!isQueueOpen)}
        >
          <i className="fa-solid fa-list-ul"></i> Queue ({queueTracks.length})
        </button>
      </div>

      {playbackError && (
        <div className="soundbooth-error-banner">
          <i className="fa-solid fa-circle-exclamation"></i> {playbackError}
        </div>
      )}

      <div className={`soundbooth-main-layout ${isQueueOpen ? "with-queue" : ""}`}>
        <div className="soundbooth-stage">
          <div className="soundbooth-artwork-frame">
            <img
              src={currentTrack?.artworkUrl || "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=400"}
              alt={currentTrack?.title || "Now Playing"}
              className="soundbooth-artwork-img"
            />
          </div>

          <div className="soundbooth-track-meta">
            <h1 className="soundbooth-track-title">{currentTrack?.title || "No Track Selected"}</h1>
            <p className="soundbooth-track-artist">{currentTrack?.artist || "Unknown Artist"}</p>
            <p className="soundbooth-track-album">{currentTrack?.album || ""}</p>
          </div>

          {/* Live AI DJ Commentary Teleprompter */}
          <div className="soundbooth-teleprompter-box">
            <div className="teleprompter-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <span className="teleprompter-badge">
                  <i className="fa-solid fa-microphone-lines"></i> {activePersona.label} • {commentarySource}
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={handleToggleSpeak}
                  disabled={isLoadingCommentary || !commentaryText}
                  style={{
                    background: isDjSpeaking ? "#ff3344" : "rgba(255, 51, 68, 0.14)",
                    border: "1px solid #ff3344",
                    color: "#fff",
                    padding: "5px 12px",
                    borderRadius: "999px",
                    fontSize: "12px",
                    fontWeight: 700,
                    cursor: isLoadingCommentary || !commentaryText ? "not-allowed" : "pointer"
                  }}
                >
                  <i className={`fa-solid ${isDjSpeaking ? "fa-stop" : "fa-volume-high"}`}></i>{" "}
                  {isDjSpeaking ? "Stop Voice" : "Speak Commentary"}
                </button>

                <button
                  type="button"
                  onClick={handleToggleAutoSpeak}
                  style={{
                    background: autoSpeakEnabled ? "rgba(255, 51, 68, 0.22)" : "rgba(255,255,255,0.06)",
                    border: autoSpeakEnabled ? "1px solid #ff3344" : "1px solid rgba(255,255,255,0.2)",
                    color: autoSpeakEnabled ? "#fff" : "#a1a1aa",
                    padding: "5px 10px",
                    borderRadius: "999px",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer"
                  }}
                  title="Automatically read commentary when a new track loads"
                >
                  <i className="fa-solid fa-radio"></i> Auto-DJ: {autoSpeakEnabled ? "ON" : "OFF"}
                </button>
              </div>
            </div>

            <CanvasTeleprompter text={displayedCommentary} isPlaying={isPlaying} />
          </div>

          {/* Scrubber Timeline */}
          <div className="soundbooth-scrubber-section">
            <span className="scrubber-time">{formatTime(displayPosMs)}</span>
            <input
              type="range"
              min="0"
              max="100"
              step="0.1"
              value={progressPercent}
              onChange={handleScrubChange}
              onMouseUp={handleScrubCommit}
              onTouchEnd={handleScrubCommit}
              onKeyUp={handleScrubCommit}
              className="soundbooth-scrubber-input"
              aria-label="Seek track position"
            />
            <span className="scrubber-time">{formatTime(effectiveDurationMs)}</span>
          </div>

          {/* Transport Controls */}
          <div className="soundbooth-transport-row">
            <button
              className={`transport-secondary-btn ${isShuffled ? "active" : ""}`}
              onClick={toggleShuffle}
              title="Shuffle"
            >
              <i className="fa-solid fa-shuffle"></i>
            </button>

            <button
              className="transport-step-btn"
              onClick={playPrevious}
              title="Previous Track"
            >
              <i className="fa-solid fa-backward-step"></i>
            </button>

            <button
              className="transport-play-btn"
              onClick={togglePlay}
              title={isPlaying ? "Pause" : "Play"}
            >
              <i className={`fa-solid ${isPlaying ? "fa-pause" : "fa-play"}`}></i>
            </button>

            <button
              className="transport-step-btn"
              onClick={playNext}
              title="Next Track"
            >
              <i className="fa-solid fa-forward-step"></i>
            </button>

            <button
              className={`transport-secondary-btn ${repeatMode !== "off" ? "active" : ""}`}
              onClick={cycleRepeatMode}
              title={`Repeat: ${repeatMode}`}
            >
              <i className={getRepeatIconClass()}></i>
              {repeatMode === "track" && <span className="repeat-one-badge">1</span>}
            </button>
          </div>

          {/* Volume Control */}
          <div className="soundbooth-volume-row">
            <i className="fa-solid fa-volume-low volume-icon"></i>
            <input
              type="range"
              min="0"
              max="100"
              value={volumePercent}
              onChange={handleVolumeChange}
              className="soundbooth-volume-input"
              aria-label="Volume"
            />
            <span className="volume-percent-label">{volumePercent}%</span>
          </div>
        </div>

        {/* Slide-Out / Side Queue Drawer */}
        {isQueueOpen && (
          <aside className="soundbooth-queue-drawer">
            <div className="queue-drawer-header">
              <h3>Up Next</h3>
              <button className="queue-close-btn" onClick={() => setIsQueueOpen(false)}>
                <i className="fa-solid fa-xmark"></i>
              </button>
            </div>
            <div className="queue-drawer-list">
              {queueTracks.length === 0 ? (
                <p className="queue-empty-msg">No tracks in current queue.</p>
              ) : (
                queueTracks.map((track, idx) => {
                  const isCurrent = idx === activeQueueIndex;
                  return (
                    <div
                      key={`${track.id || track.trackKey || idx}-${idx}`}
                      className={`queue-drawer-item ${isCurrent ? "is-current" : ""}`}
                      onClick={() => handleSelectQueueTrack(idx)}
                    >
                      <div className="queue-item-index">
                        {isCurrent ? <i className="fa-solid fa-volume-high"></i> : idx + 1}
                      </div>
                      <div className="queue-item-info">
                        <div className="queue-item-title">{track.title}</div>
                        <div className="queue-item-artist">{track.artist}</div>
                      </div>
                      {track.duration && <div className="queue-item-duration">{track.duration}</div>}
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}