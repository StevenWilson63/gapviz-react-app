// src/services/commentaryService.js

const MUSICBRAINZ_USER_AGENT = "Gapviz/1.0 (contact@gapviz.app)";
const WIKIPEDIA_USER_AGENT = "Gapviz/1.0 (https://gapviz.app; contact@gapviz.app)";
const COMMENTARY_ENDPOINT =
  typeof import.meta !== "undefined" && import.meta.env?.VITE_COMMENTARY_API_URL
    ? String(import.meta.env.VITE_COMMENTARY_API_URL).trim()
    : "";

const commentaryCache = new Map();

const DJ_PERSONAS = {
  curator: {
    id: "curator",
    label: "The Curator",
    hostName: "DJ Rude Boy",
    prefix: "Liner notes"
  },
  cool_friend: {
    id: "cool_friend",
    label: "The Cool Friend",
    hostName: "DJ Rude Boy",
    prefix: "Quick spin note"
  },
  rock_jock: {
    id: "rock_jock",
    label: "The Rock Jock",
    hostName: "DJ Rude Boy",
    prefix: "Backstage spin"
  },
  late_night: {
    id: "late_night",
    label: "Late Night Spinner",
    hostName: "DJ Rude Boy",
    prefix: "After-hours note"
  }
};

const normalizePersona = (personaKey) => {
  if (!personaKey) return DJ_PERSONAS.curator;
  const normalized = String(personaKey).toLowerCase().replace(/[\s-]+/g, "_");
  return DJ_PERSONAS[normalized] || DJ_PERSONAS.curator;
};

const buildCacheKey = (track, personaId) => {
  const title = String(track?.title || "").trim().toLowerCase();
  const artist = String(track?.artist || "").trim().toLowerCase();
  const album = String(track?.album || "").trim().toLowerCase();
  return `${personaId}::${title}::${artist}::${album}`;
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
    const releaseTitle = firstRelease?.title || null;
    const releaseDate = firstRelease?.date || null;
    const disambiguation = rec.disambiguation || null;

    return {
      recordingTitle: rec.title || title,
      releaseTitle,
      releaseDate,
      disambiguation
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
    return {
      text: `"${wikiContext.summary}"`,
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

  const persona = normalizePersona(options.persona);
  const cacheKey = buildCacheKey(track, persona.id);

  if (!options.forceRefresh && commentaryCache.has(cacheKey)) {
    return commentaryCache.get(cacheKey);
  }

  const signal = options.signal;
  const title = track.title || "";
  const artist = track.artist || "";
  const album = track.album || "";

  // Optional backend RAG / Mistral endpoint when configured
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
          persona: persona.id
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
      // Fall back cleanly to open metadata + local persona line
    }
  }

  const [mbContext, wikiContext] = await Promise.all([
    fetchMusicBrainzContext(title, artist, signal),
    fetchWikipediaSummary(title, artist, signal)
  ]);

  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const result = buildFallbackCommentary(track, persona, mbContext, wikiContext);
  commentaryCache.set(cacheKey, result);
  return result;
}