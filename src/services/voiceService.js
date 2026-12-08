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

const resolveRateFromConfig = (baseRate, speakingSpeed) => {
  if (speakingSpeed === "Slow") return Math.max(0.75, baseRate - 0.14);
  if (speakingSpeed === "Fast") return Math.min(1.35, baseRate + 0.16);
  return baseRate;
};

// Strip bracketed segments like (...) or [...] for spoken output while leaving teleprompter text intact
const sanitizeSpokenText = (rawText) => {
  return String(rawText || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/^["“]|["”]$/g, "")
    .replace(/\s+([.,!?;:])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
};

class VoiceService {
  constructor() {
    this.audioEl = null;
    this.activeObjectUrl = null;
    this.isSpeaking = false;
    this.listeners = new Set();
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
    const spokenText = sanitizeSpokenText(text);
    if (!spokenText) return false;

    this.stop();

    const cfg = getSavedDjConfig();
    const personaKey = String(options.persona || cfg.personaSlug || "curator")
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const voiceConfig = PERSONA_VOICE_MAP[personaKey] || PERSONA_VOICE_MAP.curator;
    const finalRate = options.speed || resolveRateFromConfig(voiceConfig.rate, cfg.speakingSpeed);

    if (KOKORO_TTS_URL) {
      try {
        this.setSpeaking(true);
        const res = await fetch(KOKORO_TTS_URL, {
          method: "POST",
          signal: options.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: spokenText,
            voice: options.voice || voiceConfig.kokoroVoice,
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

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      return await new Promise((resolve) => {
        try {
          const utterance = new SpeechSynthesisUtterance(spokenText);
          utterance.rate = finalRate;
          utterance.pitch = voiceConfig.pitch;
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