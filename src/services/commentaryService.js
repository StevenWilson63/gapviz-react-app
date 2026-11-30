
// src/services/commentaryService.js

const MUSICBRAINZ_USER_AGENT = "Gapviz/1.0 (contact@gapviz.app)";
const WIKIPEDIA_USER_AGENT = "Gapviz/1.0 (https://gapviz.app; contact@gapviz.app)";
const COMMENTARY_ENDPOINT =
  typeof import.meta !== "undefined" && import.meta.env?.VITE_COMMENTARY_API_URL
    ? String(import.meta.env.VITE_COMMENTARY_API_URL).trim()
    : "";

const DJ_PERSONA_STORAGE_KEY = "gapviz_dj_persona_v1";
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

const buildCacheKey = (track, personaId, question = "") => {
  const title = String(track?.title || "").trim().toLowerCase();
  const artist = String(track?.artist || "").trim().toLowerCase();
  const album = String(track?.album || "").trim().toLowerCase();
  const q = String(question || "").trim().toLowerCase();
  return `${personaId}::${title}::${artist}::${album}::${q}`;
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
          summary: sentences.slice(0, 2).join(" ").trim(),
          source: "Wikipedia"
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
};

const buildAssistantAnswer = (question, track, persona, mbContext, wikiContext) => {
  const qLower = String(question || "").toLowerCase();
  const title = track?.title || "this track";
  const artist = track?.artist || "this artist";
  const album =
    track?.album && track.album !== "Master Vault"
      ? track.album
      : mbContext?.releaseTitle || "its release";
  const year = mbContext?.releaseDate ? mbContext.releaseDate.slice(0, 4) : null;

  const factLine = wikiContext?.summary
    ? ` ${wikiContext.summary}`
    : year
    ? ` Released around ${year} on ${album}.`
    : ` Featured on ${album}.`;

  if (qLower.includes("album") || qLower.includes("release") || qLower.includes("year")) {
    return `"${title}" by ${artist} ties to ${album}${year ? ` (${year})` : ""}.${factLine}`;
  }

  if (qLower.includes("who") || qLower.includes("artist") || qLower.includes("band")) {
    return `You're tuned in to ${artist} on "${title}".${factLine}`;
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

const buildFallbackCommentary = (track, persona, mbContext, wikiContext) => {
  const title = track?.title || "this track";
  const artist = track?.artist || "this artist";
  const album =
    track?.album && track.album !== "Master Vault"
      ? track.album
      : mbContext?.releaseTitle || null;

  if (track?.narrative) {
    return {
      text: String(track.narrative),
      source: "Vault Notes",
      persona: persona.id
    };
  }

  if (track?.commentary) {
    return {
      text: String(track.commentary),
      source: "Vault Notes",
      persona: persona.id
    };
  }

  if (wikiContext?.summary) {
    const intro =
      persona.id === "rock_jock"
        ? `Cueing up ${artist} — "${title}"! `
        : persona.id === "late_night"
        ? `Late night spin — "${title}" by ${artist}. `
        : persona.id === "cool_friend"
        ? `Check this out on "${title}" by ${artist}: `
        : "";
    return {
      text: `"${intro}${wikiContext.summary}"`,
      source: "Wikipedia",
      persona: persona.id
    };
  }

  const yearPart = mbContext?.releaseDate ? ` (${mbContext.releaseDate.slice(0, 4)})` : "";
  const albumPart = album ? ` from ${album}${yearPart}` : yearPart;

  if (persona.id === "rock_jock") {
    return {
      text: `"Turn it up—'${title}' by ${artist}${albumPart} is locked into the booth. Let the arrangement breathe before the next cue."`,
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  if (persona.id === "late_night") {
    return {
      text: `"Drifting into '${title}' with ${artist}${albumPart}... settle in and let the room quiet down around the groove."`,
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  if (persona.id === "cool_friend") {
    return {
      text: `"Spinning '${title}' by ${artist}${albumPart}—one of those tracks that always earns its spot in the rotation."`,
      source: mbContext ? "MusicBrainz" : "SoundBooth",
      persona: persona.id
    };
  }

  return {
    text: `"Spinning '${title}' by ${artist}${albumPart}. Cueing up recording context and liner notes for this track in SoundBooth."`,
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
  const question = typeof options.question === "string" ? options.question.trim() : "";
  const cacheKey = buildCacheKey(track, persona.id, question);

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
          question: question || undefined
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
        text: buildAssistantAnswer(question, track, persona, mbContext, wikiContext),
        source: wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "DJ Assistant",
        persona: persona.id
      }
    : buildFallbackCommentary(track, persona, mbContext, wikiContext);

  commentaryCache.set(cacheKey, result);
  return result;
}