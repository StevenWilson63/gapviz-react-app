// src/services/commentaryService.js

const MUSICBRAINZ_USER_AGENT = "Gapviz/1.0 (contact@gapviz.app)";
const WIKIPEDIA_USER_AGENT = "Gapviz/1.0 (https://gapviz.app; contact@gapviz.app)";
const COMMENTARY_ENDPOINT =
  typeof import.meta !== "undefined" && import.meta.env?.VITE_COMMENTARY_API_URL
    ? String(import.meta.env.VITE_COMMENTARY_API_URL).trim()
    : "";

const DJ_PERSONA_STORAGE_KEY = "gapviz_dj_persona_v1";
const DJ_CONFIG_STORAGE_KEY = "gapviz_dj_config_v1";
const WORDS_PER_SEC = 2.55;
const commentaryCache = new Map();

export const DJ_PERSONAS = [
  {
    id: "curator",
    label: "The Curator",
    hostName: "The Curator",
    tagline: "Calm, intelligent liner notes"
  },
  {
    id: "cool_friend",
    label: "The Cool Friend",
    hostName: "The Cool Friend",
    tagline: "Relaxed & conversational"
  },
  {
    id: "rock_jock",
    label: "The Rock Jock",
    hostName: "The Rock Jock",
    tagline: "Punchy & high-energy"
  },
  {
    id: "late_night",
    label: "Late Night Spinner",
    hostName: "Late Night Spinner",
    tagline: "Smooth & atmospheric"
  }
];

const PERSONA_MAP = DJ_PERSONAS.reduce((acc, p) => {
  acc[p.id] = p;
  return acc;
}, {});

const LENGTH_PRESETS = {
  quick_tag: {
    id: "quick_tag",
    label: "Quick Tag",
    targetSeconds: 10,
    maxSeconds: 10,
    maxWords: Math.round(10 * WORDS_PER_SEC) // ~25 words
  },
  standard_bridge: {
    id: "standard_bridge",
    label: "Standard Bridge",
    targetSeconds: 25,
    maxSeconds: 30,
    maxWords: Math.round(28 * WORDS_PER_SEC) // ~71 words (fits 20–30s)
  },
  deep_dive: {
    id: "deep_dive",
    label: "Deep Dive Story",
    targetSeconds: 40,
    maxSeconds: 45,
    maxWords: Math.round(45 * WORDS_PER_SEC) // ~115 words (up to 45s)
  }
};

export const normalizeCommentaryLength = (rawLength, maxSecondsOverride) => {
  if (typeof maxSecondsOverride === "number" && maxSecondsOverride > 0) {
    if (maxSecondsOverride <= 12) return LENGTH_PRESETS.quick_tag;
    if (maxSecondsOverride <= 32) return LENGTH_PRESETS.standard_bridge;
    return LENGTH_PRESETS.deep_dive;
  }

  const norm = String(rawLength || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");

  if (
    norm.includes("quick") ||
    norm.includes("tag") ||
    norm === "10s" ||
    norm === "10_s" ||
    norm === "short"
  ) {
    return LENGTH_PRESETS.quick_tag;
  }

  if (
    norm.includes("deep") ||
    norm.includes("dive") ||
    norm.includes("long") ||
    norm === "45s" ||
    norm === "45_s"
  ) {
    return LENGTH_PRESETS.deep_dive;
  }

  if (
    norm.includes("standard") ||
    norm.includes("bridge") ||
    norm.includes("medium") ||
    norm === "20_30s" ||
    norm === "30s"
  ) {
    return LENGTH_PRESETS.standard_bridge;
  }

  return LENGTH_PRESETS.standard_bridge;
};

export const getActiveCommentaryLength = (explicitLength, explicitMaxSeconds) => {
  let savedConfig = null;
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      const raw = window.localStorage.getItem(DJ_CONFIG_STORAGE_KEY);
      if (raw) savedConfig = JSON.parse(raw);
    } catch {
      savedConfig = null;
    }
  }

  const candidate =
    explicitLength ||
    savedConfig?.commentaryLength ||
    savedConfig?.length ||
    savedConfig?.commentaryDuration ||
    savedConfig?.duration ||
    null;

  const secondsCandidate =
    typeof explicitMaxSeconds === "number"
      ? explicitMaxSeconds
      : typeof savedConfig?.commentarySeconds === "number"
      ? savedConfig.commentarySeconds
      : null;

  return normalizeCommentaryLength(candidate, secondsCandidate);
};

const splitWords = (text) => String(text || "").trim().split(/\s+/).filter(Boolean);
const countWords = (text) => splitWords(text).length;

const fitToWordBudget = (text, maxWords) => {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned || !maxWords || maxWords <= 0) return cleaned;

  const words = splitWords(cleaned);
  if (words.length <= maxWords) return cleaned;

  const sliced = words.slice(0, maxWords).join(" ");
  // Prefer ending cleanly at a sentence or clause boundary near the budget
  const boundaryMatch = sliced.match(/^(.*[.!?…])(?:\s+[^.!?…]*)*$/);
  if (boundaryMatch && countWords(boundaryMatch[1]) >= Math.max(8, Math.floor(maxWords * 0.55))) {
    return boundaryMatch[1].trim();
  }

  const clauseMatch = sliced.match(/^(.*[,;—–-])\s+\S+$/);
  if (clauseMatch && countWords(clauseMatch[1]) >= Math.max(8, Math.floor(maxWords * 0.6))) {
    return `${clauseMatch[1].replace(/[,;—–-]+$/, "").trim()}.`;
  }

  return `${sliced.replace(/[,;:\-—–]+$/, "").trim()}.`;
};

export const getActiveDjPersona = (explicitPersona) => {
  const candidate =
    explicitPersona ||
    (typeof window !== "undefined" && window.localStorage
      ? window.localStorage.getItem(DJ_PERSONA_STORAGE_KEY)
      : null);

  if (!candidate) return PERSONA_MAP.curator;
  const normalized = String(candidate).toLowerCase().replace(/[\s-]+/g, "_");
  return PERSONA_MAP[normalized] || PERSONA_MAP.curator;
};

export const resolvePersonaForTrack = (_track, explicitPersona) =>
  getActiveDjPersona(explicitPersona);

const normalizeSlotPhase = (slotPhase) => {
  const raw = String(slotPhase || "outro").toLowerCase();
  return raw === "intro" ? "intro" : "outro";
};

const buildCacheKey = (track, personaId, slotPhase, lengthId, question = "") => {
  const title = String(track?.title || "").trim().toLowerCase();
  const artist = String(track?.artist || "").trim().toLowerCase();
  const album = String(track?.album || "").trim().toLowerCase();
  const slot = normalizeSlotPhase(slotPhase);
  const q = String(question || "").trim().toLowerCase();
  return `${personaId}::${slot}::${lengthId}::${title}::${artist}::${album}::${q}`;
};

const fetchMusicBrainzContext = async (title, artist, signal) => {
  if (!title || !artist) return null;
  try {
    const query = encodeURIComponent(`recording:"${title}" AND artist:"${artist}"`);
    const url = `https://musicbrainz.org/ws/2/recording/?query=${query}&fmt=json&limit=1`;
    const res = await fetch(url, {
      signal,
      headers: {
        Accept: "application/json",
        "User-Agent": MUSICBRAINZ_USER_AGENT
      }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const rec = Array.isArray(data?.recordings) ? data.recordings[0] : null;
    if (!rec) return null;

    const firstRelease = Array.isArray(rec.releases) ? rec.releases[0] : null;
    return {
      recordingTitle: rec.title || title,
      releaseTitle: firstRelease?.title || null,
      releaseDate: firstRelease?.date || null,
      disambiguation: rec.disambiguation || null
    };
  } catch {
    return null;
  }
};

const fetchWikipediaSentences = async (title, artist, signal) => {
  const candidates = [
    `${title} (${artist} song)`,
    `${title} song`,
    artist
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const slug = encodeURIComponent(candidate.replace(/\s+/g, "_"));
      const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`;
      const res = await fetch(url, {
        signal,
        headers: {
          Accept: "application/json",
          "Api-User-Agent": WIKIPEDIA_USER_AGENT
        }
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (data?.type === "disambiguation") continue;
      const extract = typeof data?.extract === "string" ? data.extract.trim() : "";
      if (extract.length >= 40) {
        const sentences = (extract.match(/[^.!?]+[.!?]+/g) || [extract])
          .map((s) => s.trim())
          .filter(Boolean);
        return {
          introFact: sentences[0] || extract,
          outroFact: sentences[1] || sentences[0] || extract,
          deepStory: sentences.slice(0, 4).join(" ").trim(),
          source: "Wikipedia"
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
};

const buildAssistantAnswer = (question, track, persona, lengthPreset, mbContext, wikiFacts) => {
  const qLower = String(question || "").toLowerCase();
  const title = track?.title || "this track";
  const artist = track?.artist || "this artist";
  const album =
    track?.album && track.album !== "Master Vault"
      ? track.album
      : mbContext?.releaseTitle || "its release";
  const year = mbContext?.releaseDate ? mbContext.releaseDate.slice(0, 4) : null;

  const summaryNote =
    lengthPreset.id === "deep_dive"
      ? wikiFacts?.deepStory || wikiFacts?.introFact || wikiFacts?.outroFact
      : wikiFacts?.introFact || wikiFacts?.outroFact;

  const factLine = summaryNote
    ? ` ${summaryNote}`
    : year
    ? ` Released around ${year} on ${album}.`
    : ` Featured on ${album}.`;

  let raw = `"${title}" by ${artist} (${album}):${factLine}`;
  if (qLower.includes("album") || qLower.includes("release") || qLower.includes("year")) {
    raw = `"${title}" by ${artist} ties to ${album}${year ? ` (${year})` : ""}.${factLine}`;
  } else if (qLower.includes("who") || qLower.includes("artist") || qLower.includes("band")) {
    raw = `You're tuned in to ${artist} on "${title}".${factLine}`;
  } else if (persona.id === "rock_jock") {
    raw = `Here's the scoop on "${title}" by ${artist}: it hits hard out of ${album}.${factLine} Crank it up!`;
  } else if (persona.id === "late_night") {
    raw = `After-hours note on "${title}" by ${artist} (${album}):${factLine} Let that settle in.`;
  } else if (persona.id === "cool_friend") {
    raw = `So for "${title}" by ${artist} off ${album}—${factLine.trim()}`;
  }

  return fitToWordBudget(raw, lengthPreset.maxWords);
};

const buildSlotCommentary = (track, persona, slotPhase, lengthPreset, mbContext, wikiFacts) => {
  const slot = normalizeSlotPhase(slotPhase);
  const title = track?.title || "this track";
  const artist = track?.artist || "this artist";
  const album =
    track?.album && track.album !== "Master Vault"
      ? track.album
      : mbContext?.releaseTitle || null;
  const yearPart = mbContext?.releaseDate ? ` (${mbContext.releaseDate.slice(0, 4)})` : "";
  const albumPart = album ? ` from ${album}${yearPart}` : yearPart;

  if (slot === "intro" && track?.introCommentary) {
    return {
      text: fitToWordBudget(String(track.introCommentary), lengthPreset.maxWords),
      source: "Vault Notes",
      persona: persona.id
    };
  }
  if (slot === "outro" && track?.outroCommentary) {
    return {
      text: fitToWordBudget(String(track.outroCommentary), lengthPreset.maxWords),
      source: "Vault Notes",
      persona: persona.id
    };
  }

  // Quick Tag (10s): single sharp fact / quick hit within ~10s
  if (lengthPreset.id === "quick_tag") {
    const coreFact =
      slot === "intro"
        ? wikiFacts?.introFact || `"${title}" by ${artist}${albumPart}.`
        : wikiFacts?.outroFact || wikiFacts?.introFact || `"${title}" by ${artist}${albumPart}.`;

    const quickPrefix =
      persona.id === "rock_jock"
        ? slot === "intro"
          ? `${artist}, "${title}"! `
          : `"${title}" out! `
        : persona.id === "late_night"
        ? slot === "intro"
          ? `Late night: "${title}" by ${artist}. `
          : `Closing "${title}", ${artist}. `
        : persona.id === "cool_friend"
        ? slot === "intro"
          ? `Up next, "${title}" by ${artist}: `
          : `That's "${title}" by ${artist} — `
        : slot === "intro"
        ? `"${title}" by ${artist}${yearPart}: `
        : `"${title}", ${artist}${yearPart}: `;

    return {
      text: fitToWordBudget(`${quickPrefix}${coreFact}`, lengthPreset.maxWords),
      source: wikiFacts ? "Wikipedia" : mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  // Deep Dive Story (up to 45s): richer multi-sentence story
  if (lengthPreset.id === "deep_dive") {
    const detailNote = mbContext?.disambiguation ? ` (${mbContext.disambiguation})` : "";
    const storyBody =
      wikiFacts?.deepStory ||
      [wikiFacts?.introFact, wikiFacts?.outroFact].filter(Boolean).join(" ") ||
      `"${title}" by ${artist}${albumPart}${detailNote}.`;

    const deepLead =
      slot === "intro"
        ? persona.id === "rock_jock"
          ? `Deep dive into "${title}" by ${artist}${albumPart} before it kicks off: `
          : persona.id === "late_night"
          ? `Settle in for the full story behind "${title}" by ${artist}${albumPart}: `
          : persona.id === "cool_friend"
          ? `Let's take a deeper look at "${title}" by ${artist}${albumPart} before it rolls: `
          : `Background on "${title}" by ${artist}${albumPart} ahead of the track: `
        : persona.id === "rock_jock"
        ? `Before we move on from "${title}" by ${artist}${albumPart}${detailNote}, here's the bigger story: `
        : persona.id === "late_night"
        ? `As "${title}" by ${artist}${albumPart}${detailNote} winds down, a closer look at how it came together: `
        : persona.id === "cool_friend"
        ? `Quick rewind on "${title}" by ${artist}${albumPart}${detailNote} — here's what makes it stand out: `
        : `Liner notes on "${title}" by ${artist}${albumPart}${detailNote}: `;

    return {
      text: fitToWordBudget(`${deepLead}${storyBody}`, lengthPreset.maxWords),
      source: wikiFacts ? "Wikipedia" : mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  // Standard Bridge (20–30s)
  if (wikiFacts?.introFact && wikiFacts?.outroFact) {
    if (slot === "intro") {
      const lead =
        persona.id === "rock_jock"
          ? `Dropping in on "${title}" by ${artist}${albumPart}! `
          : persona.id === "late_night"
          ? `Easing into "${title}" by ${artist}${albumPart} — `
          : persona.id === "cool_friend"
          ? `Coming in on "${title}" by ${artist}${albumPart}: `
          : `Opening note on "${title}" by ${artist}${albumPart}: `;
      return {
        text: fitToWordBudget(`${lead}${wikiFacts.introFact}`, lengthPreset.maxWords),
        source: "Wikipedia",
        persona: persona.id
      };
    }

    const outroLead =
      persona.id === "rock_jock"
        ? `As "${title}" wraps up — `
        : persona.id === "late_night"
        ? `Letting "${title}" settle out — `
        : persona.id === "cool_friend"
        ? `Before we move on from "${title}" — `
        : `Closing note on "${title}" by ${artist}: `;
    return {
      text: fitToWordBudget(`${outroLead}${wikiFacts.outroFact}`, lengthPreset.maxWords),
      source: "Wikipedia",
      persona: persona.id
    };
  }

  if (slot === "intro") {
    if (persona.id === "rock_jock") {
      return {
        text: fitToWordBudget(
          `Cueing up "${title}" by ${artist}${albumPart} — lock in as the track opens!`,
          lengthPreset.maxWords
        ),
        source: mbContext ? "MusicBrainz" : "SoundBooth",
        persona: persona.id
      };
    }
    if (persona.id === "late_night") {
      return {
        text: fitToWordBudget(
          `Stepping into "${title}" with ${artist}${albumPart}... settle in as the opening bars take shape.`,
          lengthPreset.maxWords
        ),
        source: mbContext ? "MusicBrainz" : "SoundBooth",
        persona: persona.id
      };
    }
    if (persona.id === "cool_friend") {
      return {
        text: fitToWordBudget(
          `Here we go with "${title}" by ${artist}${albumPart} — always a great one to kick off with.`,
          lengthPreset.maxWords
        ),
        source: mbContext ? "MusicBrainz" : "SoundBooth",
        persona: persona.id
      };
    }
    return {
      text: fitToWordBudget(
        `Opening on "${title}" by ${artist}${albumPart}. Setting the stage as the track begins.`,
        lengthPreset.maxWords
      ),
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  const detailNote = mbContext?.disambiguation ? ` (noted as ${mbContext.disambiguation})` : "";
  if (persona.id === "rock_jock") {
    return {
      text: fitToWordBudget(
        `That's "${title}" by ${artist}${albumPart}${detailNote} riding out strong into the next cue!`,
        lengthPreset.maxWords
      ),
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }
  if (persona.id === "late_night") {
    return {
      text: fitToWordBudget(
        `${artist} brings "${title}"${albumPart}${detailNote} to a quiet close in the late-night rotation.`,
        lengthPreset.maxWords
      ),
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }
  if (persona.id === "cool_friend") {
    return {
      text: fitToWordBudget(
        `Wrapping up "${title}" by ${artist}${albumPart}${detailNote} — nice way to close out that stretch.`,
        lengthPreset.maxWords
      ),
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }
  return {
    text: fitToWordBudget(
      `Closing out "${title}" by ${artist}${albumPart}${detailNote} as the final bars wind down.`,
      lengthPreset.maxWords
    ),
    source: mbContext ? "MusicBrainz" : "SoundBooth",
    persona: persona.id
  };
};

export async function fetchTrackCommentary(track, options = {}) {
  if (!track || (!track.title && !track.artist)) {
    return {
      text: "Select a track to load song commentary and liner notes.",
      source: "SoundBooth",
      persona: "curator"
    };
  }

  const persona = getActiveDjPersona(options.persona);
  const slotPhase = normalizeSlotPhase(options.slotPhase);
  const lengthPreset = getActiveCommentaryLength(
    options.commentaryLength || options.length,
    options.maxSeconds
  );
  const question = typeof options.question === "string" ? options.question.trim() : "";
  const cacheKey = buildCacheKey(track, persona.id, slotPhase, lengthPreset.id, question);

  if (!options.forceRefresh && commentaryCache.has(cacheKey)) {
    return commentaryCache.get(cacheKey);
  }

  const signal = options.signal;
  const title = track.title || "";
  const artist = track.artist || "";
  const album = track.album || "";

  if (COMMENTARY_ENDPOINT) {
    try {
      const res = await fetch(COMMENTARY_ENDPOINT, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          artist,
          album,
          slotPhase,
          persona: persona.id,
          commentaryLength: lengthPreset.id,
          maxSeconds: lengthPreset.maxSeconds,
          maxWords: lengthPreset.maxWords,
          question: question || undefined
        })
      });

      if (res.ok) {
        const data = await res.json();
        const rawText = typeof data?.commentary === "string" ? data.commentary.trim() : "";
        if (rawText) {
          const result = {
            text: fitToWordBudget(rawText, lengthPreset.maxWords),
            source: data?.source || "Mistral / RAG",
            persona: persona.id,
            slotPhase,
            lengthId: lengthPreset.id
          };
          commentaryCache.set(cacheKey, result);
          return result;
        }
      }
    } catch {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
    }
  }

  const [mbContext, wikiFacts] = await Promise.all([
    fetchMusicBrainzContext(title, artist, signal),
    fetchWikipediaSentences(title, artist, signal)
  ]);

  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const baseResult = question
    ? {
        text: buildAssistantAnswer(question, track, persona, lengthPreset, mbContext, wikiFacts),
        source: wikiFacts ? "Wikipedia" : mbContext ? "MusicBrainz" : "DJ Assistant",
        persona: persona.id,
        slotPhase
      }
    : buildSlotCommentary(track, persona, slotPhase, lengthPreset, mbContext, wikiFacts);

  const result = {
    ...baseResult,
    lengthId: lengthPreset.id
  };

  commentaryCache.set(cacheKey, result);
  return result;
}

export function prefetchTrackBothSlots(track, options = {}) {
  if (!track || (!track.title && !track.artist)) return Promise.resolve([]);
  return Promise.allSettled([
    fetchTrackCommentary(track, { ...options, slotPhase: "intro" }),
    fetchTrackCommentary(track, { ...options, slotPhase: "outro" })
  ]);
}