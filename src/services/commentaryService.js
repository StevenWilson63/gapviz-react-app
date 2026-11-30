// src/services/commentaryService.js

const MUSICBRAINZ_USER_AGENT = "Gapviz/1.0 (contact@gapviz.app)";
const WIKIPEDIA_USER_AGENT = "Gapviz/1.0 (https://gapviz.app; contact@gapviz.app)";
const COMMENTARY_ENDPOINT =
  typeof import.meta !== "undefined" && import.meta.env?.VITE_COMMENTARY_API_URL
    ? String(import.meta.env.VITE_COMMENTARY_API_URL).trim()
    : "";

const DJ_PERSONA_STORAGE_KEY = "gapviz_dj_persona_v1";
const DJ_CONFIG_STORAGE_KEY = "gapviz_dj_config_v1";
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

export const getDjConfig = () => {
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

export const getActiveDjPersona = (explicitPersona) => {
  const cfg = getDjConfig();
  const candidate =
    explicitPersona ||
    cfg.personaSlug ||
    (typeof window !== "undefined" && window.localStorage
      ? window.localStorage.getItem(DJ_PERSONA_STORAGE_KEY)
      : null);

  if (!candidate) return PERSONA_MAP.curator;
  const normalized = String(candidate).toLowerCase().replace(/[\s-]+/g, "_");
  return PERSONA_MAP[normalized] || PERSONA_MAP.curator;
};

const buildCacheKey = (track, personaId, question = "", djConfig = {}) => {
  const title = String(track?.title || "").trim().toLowerCase();
  const artist = String(track?.artist || "").trim().toLowerCase();
  const album = String(track?.album || "").trim().toLowerCase();
  const q = String(question || "").trim().toLowerCase();
  const focus = String(djConfig.commentaryFocus || "Fact Expert").toLowerCase();
  const length = String(djConfig.commentaryLength || "Standard Bridge").toLowerCase();
  const speed = String(djConfig.speakingSpeed || "Standard").toLowerCase();
  const energy = String(djConfig.energyLevel || "Energetic").toLowerCase();
  return `${personaId}::${focus}::${length}::${speed}::${energy}::${title}::${artist}::${album}::${q}`;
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
    const lengthMs = typeof rec.length === "number" && rec.length > 0 ? rec.length : null;
    const formattedDuration = lengthMs
      ? `${Math.floor(lengthMs / 60000)}:${String(Math.floor((lengthMs % 60000) / 1000)).padStart(2, "0")}`
      : null;

    return {
      recordingTitle: rec.title || title,
      releaseTitle: firstRelease?.title || null,
      releaseDate: firstRelease?.date || null,
      country: firstRelease?.country || null,
      duration: formattedDuration,
      disambiguation: rec.disambiguation || null
    };
  } catch {
    return null;
  }
};

const fetchWikipediaSummary = async (title, artist, signal) => {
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
        const sentences = extract.match(/[^.!?]+[.!?]+/g) || [extract];
        return {
          fullSummary: extract,
          firstSentence: sentences[0]?.trim() || extract,
          twoSentences: sentences.slice(0, 2).join(" ").trim(),
          source: "Wikipedia"
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
};

const extractStatsAndDates = (text = "", mbContext, track) => {
  const yearMatch = text.match(/\b(19[5-9]\d|20[0-2]\d)\b/);
  const mbYear = mbContext?.releaseDate ? mbContext.releaseDate.slice(0, 4) : null;
  const year = yearMatch ? yearMatch[1] : mbYear;

  const statSentences = text
    .split(/(?<=[.!?])\s+/)
    .filter((s) => /\b(\d+|chart|billboard|number[- ]one|no\.\s*\d|platinum|gold|million|certified|recorded|released|debuted)\b/i.test(s));

  return {
    year,
    fullDate: mbContext?.releaseDate || null,
    duration: mbContext?.duration || track?.duration || null,
    statSnippet: statSentences.slice(0, 2).join(" ").trim()
  };
};

const buildAssistantAnswer = (question, track, persona, mbContext, wikiContext, djConfig) => {
  const qLower = String(question || "").toLowerCase();
  const title = track?.title || "this track";
  const artist = track?.artist || "this artist";
  const album =
    track?.album && track.album !== "Master Vault"
      ? track.album
      : mbContext?.releaseTitle || "its release";
  const stats = extractStatsAndDates(wikiContext?.fullSummary || "", mbContext, track);

  const factLine = wikiContext?.twoSentences
    ? ` ${wikiContext.twoSentences}`
    : stats.year
    ? ` Released around ${stats.year} on ${album}.`
    : ` Featured on ${album}.`;

  if (qLower.includes("album") || qLower.includes("release") || qLower.includes("year") || qLower.includes("date")) {
    return `"${title}" by ${artist} ties to ${album}${stats.year ? ` (${stats.year})` : ""}.${factLine}`;
  }

  if (qLower.includes("who") || qLower.includes("artist") || qLower.includes("band")) {
    return `You're tuned in to ${artist} on "${title}".${factLine}`;
  }

  if (djConfig.commentaryFocus === "Fact Expert") {
    const statBit = stats.statSnippet ? ` Key figures: ${stats.statSnippet}` : "";
    return `Data check on "${title}" by ${artist}: release year ${stats.year || "N/A"}, album "${album}"${stats.duration ? `, runtime ${stats.duration}` : ""}.${statBit}`;
  }

  if (persona.id === "rock_jock") {
    return `Here's the scoop on "${title}" by ${artist}: it hits hard out of ${album}.${factLine} Crank it up!`;
  }

  if (persona.id === "late_night") {
    return `After-hours note on "${title}" by ${artist} (${album}):${factLine} Let that settle in.`;
  }

  if (persona.id === "cool_friend") {
    return `So for "${title}" by ${artist} off ${album}—${factLine.trim()}`;
  }

  return `"${title}" by ${artist} (${album}):${factLine}`;
};

const buildFallbackCommentary = (track, persona, mbContext, wikiContext, djConfig) => {
  const title = track?.title || "this track";
  const artist = track?.artist || "this artist";
  const album =
    track?.album && track.album !== "Master Vault"
      ? track.album
      : mbContext?.releaseTitle || null;

  const focus = djConfig.commentaryFocus || "Fact Expert";
  const lengthMode = djConfig.commentaryLength || "Standard Bridge";
  const stats = extractStatsAndDates(wikiContext?.fullSummary || "", mbContext, track);

  // Quick Tag mode
  if (lengthMode === "Quick Tag") {
    const yearSuffix = stats.year ? ` (${stats.year})` : "";
    return {
      text: `${persona.label} quick hit: "${title}" by ${artist}${yearSuffix}.`,
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  // Fact Expert focus (Stats & Dates)
  if (focus === "Fact Expert") {
    const parts = [];
    parts.push(`Stats & Dates on "${title}" by ${artist}`);
    if (stats.fullDate || stats.year) {
      parts.push(`Release date/year: ${stats.fullDate || stats.year}`);
    }
    if (album) {
      parts.push(`Release/Album: ${album}`);
    }
    if (stats.duration) {
      parts.push(`Length: ${stats.duration}`);
    }
    if (stats.statSnippet) {
      parts.push(stats.statSnippet);
    } else if (wikiContext?.firstSentence) {
      parts.push(wikiContext.firstSentence);
    }

    return {
      text: `${parts.join(" • ")}.`,
      source: stats.statSnippet || wikiContext ? "Wikipedia + MusicBrainz" : mbContext ? "MusicBrainz" : "Fact Expert",
      persona: persona.id
    };
  }

  // Other Tier 2 Commentary Focuses
  if (focus === "Music Nerd") {
    const detail = wikiContext?.twoSentences || `"${title}" by ${artist}${album ? ` from ${album}` : ""}.`;
    return {
      text: `Studio & arrangement notes for "${title}" (${artist}): ${detail}`,
      source: wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "Music Nerd",
      persona: persona.id
    };
  }

  if (focus === "Pop Culture Host") {
    const era = stats.year ? ` (${stats.year} era)` : "";
    const detail = wikiContext?.twoSentences || `Spinning "${title}" by ${artist}${album ? ` off ${album}` : ""}.`;
    return {
      text: `Pop culture snapshot${era} — ${detail}`,
      source: wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "Pop Culture",
      persona: persona.id
    };
  }

  if (focus === "Superfan") {
    const detail = wikiContext?.twoSentences || `Love this one—"${title}" by ${artist}${album ? ` on ${album}` : ""} always hits.`;
    return {
      text: `Superfan spotlight on ${artist}: ${detail}`,
      source: wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "Superfan",
      persona: persona.id
    };
  }

  // Storyteller (or Vault Notes fallback)
  if (track?.narrative) {
    return {
      text: String(track.narrative),
      source: "Vault Notes",
      persona: persona.id
    };
  }

  if (wikiContext?.twoSentences) {
    const textBody =
      lengthMode === "Deep Dive Story" && wikiContext.fullSummary
        ? wikiContext.fullSummary
        : wikiContext.twoSentences;
    return {
      text: textBody,
      source: "Wikipedia",
      persona: persona.id
    };
  }

  const yearPart = stats.year ? ` (${stats.year})` : "";
  const albumPart = album ? ` from ${album}${yearPart}` : yearPart;

  if (persona.id === "rock_jock") {
    return {
      text: `Turn it up—"${title}" by ${artist}${albumPart} is locked into the booth.`,
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  if (persona.id === "late_night") {
    return {
      text: `Drifting into "${title}" with ${artist}${albumPart}... settle in and enjoy the groove.`,
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  if (persona.id === "cool_friend") {
    return {
      text: `Spinning "${title}" by ${artist}${albumPart}—one of those tracks that always earns its spot.`,
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  return {
    text: `Spinning "${title}" by ${artist}${albumPart}. Liner notes queued in SoundBooth.`,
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

  const djConfig = getDjConfig();
  const persona = getActiveDjPersona(options.persona);
  const question = typeof options.question === "string" ? options.question.trim() : "";
  const cacheKey = buildCacheKey(track, persona.id, question, djConfig);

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
          persona: persona.id,
          question: question || undefined,
          djConfig
        })
      });

      if (res.ok) {
        const data = await res.json();
        const text = typeof data?.commentary === "string" ? data.commentary.trim() : "";
        if (text) {
          const result = {
            text,
            source: data?.source || "Mistral / RAG",
            persona: persona.id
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

  const [mbContext, wikiContext] = await Promise.all([
    fetchMusicBrainzContext(title, artist, signal),
    fetchWikipediaSummary(title, artist, signal)
  ]);

  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const result = question
    ? {
        text: buildAssistantAnswer(question, track, persona, mbContext, wikiContext, djConfig),
        source: wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "DJ Assistant",
        persona: persona.id
      }
    : buildFallbackCommentary(track, persona, mbContext, wikiContext, djConfig);

  commentaryCache.set(cacheKey, result);
  return result;
}