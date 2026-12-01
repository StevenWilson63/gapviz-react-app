// src/services/voiceService.js

const KOKORO_TTS_URL =
  typeof import.meta !== "undefined" && import.meta.env?.VITE_KOKORO_TTS_URL
    ? String(import.meta.env.VITE_KOKORO_TTS_URL).trim()
    : "";

const DJ_CONFIG_STORAGE_KEY = "gapviz_dj_config_v1";

const PERSONA_VOICE_MAP = {
  curator: {
    kokoroVoice: "af_bella",
    rate: 0.98,
    pitch: 1.0
  },
  cool_friend: {
    kokoroVoice: "am_adam",
    rate: 1.02,
    pitch: 1.02
  },
  rock_jock: {
    kokoroVoice: "am_michael",
    rate: 1.08,
    pitch: 1.05
  },
  late_night: {
    kokoroVoice: "af_nicole",
    rate: 0.92,
    pitch: 0.94
  }
};

export const getSavedDjConfig = () => {
  if (typeof window === "undefined" || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(DJ_CONFIG_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
};

const resolveRateAndPitch = (baseConfig, djCfg) => {
  let rate = baseConfig.rate;
  let pitch = baseConfig.pitch;

  // Tier 2: Speaking Speed
  if (djCfg.speakingSpeed === "Slow") rate -= 0.14;
  if (djCfg.speakingSpeed === "Fast") rate += 0.16;

  // Tier 2: Energy Level & Expression Dynamics
  if (djCfg.energyLevel === "Calm" || djCfg.energyLevel === "Relaxed") rate -= 0.04;
  if (djCfg.energyLevel === "High Energy" || djCfg.energyLevel === "Party Mode") {
    rate += 0.06;
    pitch += 0.05;
  }

  if (djCfg.expressionDynamics === "Mellow & Laid Back") pitch -= 0.05;
  if (djCfg.expressionDynamics === "High Octane & Dynamic") pitch += 0.06;

  // Tier 1: Gender & Voice Tone shaping for browser TTS
  if (djCfg.gender === "Female") pitch += 0.12;
  if (djCfg.gender === "Male") pitch -= 0.06;
  if (djCfg.voiceTone === "Deep") pitch -= 0.1;
  if (djCfg.voiceTone === "Bright") pitch += 0.08;

  // Tier 3: Master Compressor profile
  if (djCfg.masterCompressor === "Commercial Loud") rate += 0.03;
  if (djCfg.masterCompressor === "Warm Vinyl") pitch -= 0.03;

  return {
    rate: Math.max(0.72, Math.min(1.4, Number(rate.toFixed(2)))),
    pitch: Math.max(0.75, Math.min(1.35, Number(pitch.toFixed(2))))
  };
};

class VoiceService {
  constructor() {
    this.audioEl = null;
    this.activeObjectUrl = null;
    this.isSpeaking = false;
    this.listeners = new Set();
    this.audioCtx = null;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify() {
    this.listeners.forEach((fn) => {
      try {
        fn(this.isSpeaking);
      } catch {
        // Ignore listener errors
      }
    });
  }

  setSpeaking(val) {
    this.isSpeaking = !!val;
    this.notify();
  }

  getAudioContext() {
    if (typeof window === "undefined") return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.audioCtx) {
      this.audioCtx = new AudioCtx();
    }
    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  // Tier 3: Studio Soundboard Drops & Broadcast Acoustics Chimes
  playStudioDrop(type = "station_id") {
    const ctx = this.getAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    if (type === "airhorn") {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(554, now + 0.12);
      osc.frequency.setValueAtTime(554, now + 0.42);
      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.55);
      osc.start(now);
      osc.stop(now + 0.56);
    } else if (type === "scratch") {
      osc.type = "triangle";
      osc.frequency.setValueAtTime(180, now);
      osc.frequency.exponentialRampToValueAtTime(760, now + 0.14);
      osc.frequency.exponentialRampToValueAtTime(140, now + 0.32);
      gain.gain.setValueAtTime(0.2, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);
      osc.start(now);
      osc.stop(now + 0.36);
    } else if (type === "sweep") {
      osc.type = "sine";
      osc.frequency.setValueAtTime(160, now);
      osc.frequency.exponentialRampToValueAtTime(1400, now + 0.45);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.48);
      osc.start(now);
      osc.stop(now + 0.5);
    } else {
      // station_id chime
      osc.type = "sine";
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.14);
      osc.frequency.setValueAtTime(783.99, now + 0.28);
      gain.gain.setValueAtTime(0.15, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.52);
      osc.start(now);
      osc.stop(now + 0.54);
    }
  }

  stop() {
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.currentTime = 0;
      } catch {
        // Ignore audio stop errors
      }
      this.audioEl = null;
    }

    if (this.activeObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeObjectUrl);
      } catch {
        // Ignore revoke errors
      }
      this.activeObjectUrl = null;
    }

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore speechSynthesis cancel errors
      }
    }

    this.setSpeaking(false);
  }

  async speakCommentary(text, options = {}) {
    const cleanText = String(text || "").replace(/^["“]|["”]$/g, "").trim();
    if (!cleanText) return false;

    this.stop();

    const cfg = getSavedDjConfig();
    const personaKey = String(options.persona || cfg.personaSlug || "curator")
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const baseConfig = PERSONA_VOICE_MAP[personaKey] || PERSONA_VOICE_MAP.curator;
    const { rate, pitch } = resolveRateAndPitch(baseConfig, cfg);
    const finalRate = options.speed || rate;

    // Tier 3: Optional subtle booth cue if Live Broadcast Booth or Stadium Arena is active
    if (cfg.studioAcoustics === "Live Broadcast Booth" || cfg.studioAcoustics === "Stadium Arena") {
      this.playStudioDrop("station_id");
    }

    // 1. Future Kokoro TTS endpoint (active only if VITE_KOKORO_TTS_URL is set)
    if (KOKORO_TTS_URL) {
      try {
        this.setSpeaking(true);
        const res = await fetch(KOKORO_TTS_URL, {
          method: "POST",
          signal: options.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: cleanText,
            voice: options.voice || baseConfig.kokoroVoice,
            persona: personaKey,
            speed: finalRate,
            djConfig: cfg
          })
        });

        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          this.activeObjectUrl = url;

          const audio = new Audio(url);
          this.audioEl = audio;

          return await new Promise((resolve) => {
            audio.onended = () => {
              this.stop();
              resolve(true);
            };
            audio.onerror = () => {
              this.stop();
              resolve(false);
            };
            audio.play().catch(() => {
              this.stop();
              resolve(false);
            });
          });
        }
      } catch {
        if (options.signal?.aborted) {
          this.stop();
          return false;
        }
      }
    }

    // 2. Browser speechSynthesis fallback
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      return await new Promise((resolve) => {
        try {
          const utterance = new SpeechSynthesisUtterance(cleanText);
          utterance.rate = finalRate;
          utterance.pitch = pitch;
          utterance.onstart = () => this.setSpeaking(true);
          utterance.onend = () => {
            this.setSpeaking(false);
            resolve(true);
          };
          utterance.onerror = () => {
            this.setSpeaking(false);
            resolve(false);
          };
          window.speechSynthesis.speak(utterance);
        } catch {
          this.setSpeaking(false);
          resolve(false);
        }
      });
    }

    this.setSpeaking(false);
    return false;
  }
}

export const voiceService = new VoiceService();