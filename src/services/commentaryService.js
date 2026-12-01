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
const yearFactCache = new Map();
let shuffleCounter = 0;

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

const STYLE_TO_PERSONA_ID = {
  Curator: "curator",
  Cool: "cool_friend",
  Rock: "rock_jock",
  Late: "late_night"
};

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

export const resolvePersonaForTrack = (track, explicitPersona) => {
  const cfg = getDjConfig();

  if (explicitPersona) {
    const normalized = String(explicitPersona).toLowerCase().replace(/[\s-]+/g, "_");
    return PERSONA_MAP[normalized] || PERSONA_MAP.curator;
  }

  if (cfg.enablePersonaShuffle && Array.isArray(cfg.savedDjs) && cfg.savedDjs.length > 0) {
    const mode = cfg.shuffleMode || "Per Track";
    let picked = null;

    if (mode === "Time of Day") {
      const hour = new Date().getHours();
      if (hour >= 21 || hour < 5) {
        picked = cfg.savedDjs.find((d) => d.style === "Late");
      } else if (hour >= 5 && hour < 12) {
        picked = cfg.savedDjs.find((d) => d.style === "Curator");
      } else if (hour >= 12 && hour < 17) {
        picked = cfg.savedDjs.find((d) => d.style === "Cool");
      } else {
        picked = cfg.savedDjs.find((d) => d.style === "Rock");
      }
    } else if (mode === "Genre Shift") {
      const seedText = `${track?.title || ""} ${track?.album || ""}`.toLowerCase();
      if (/rock|guitar|live|metal|punk/.test(seedText)) {
        picked = cfg.savedDjs.find((d) => d.style === "Rock");
      } else if (/night|slow|soul|jazz|chill|acoustic/.test(seedText)) {
        picked = cfg.savedDjs.find((d) => d.style === "Late");
      } else {
        picked = cfg.savedDjs[shuffleCounter % cfg.savedDjs.length];
      }
    } else {
      picked = cfg.savedDjs[shuffleCounter % cfg.savedDjs.length];
    }

    shuffleCounter += 1;

    if (picked) {
      const slug = STYLE_TO_PERSONA_ID[picked.style] || "curator";
      const basePersona = PERSONA_MAP[slug] || PERSONA_MAP.curator;
      return {
        ...basePersona,
        label: picked.name || basePersona.label,
        hostName: picked.name || basePersona.hostName
      };
    }
  }

  const candidate =
    cfg.personaSlug ||
    (typeof window !== "undefined" && window.localStorage
      ? window.localStorage.getItem(DJ_PERSONA_STORAGE_KEY)
      : null);

  const normalized = String(candidate || "curator").toLowerCase().replace(/[\s-]+/g, "_");
  const base = PERSONA_MAP[normalized] || PERSONA_MAP.curator;
  const displayLabel = cfg.customDjName ? `${cfg.customDjName} (${base.label})` : base.label;

  return {
    ...base,
    label: displayLabel,
    hostName: cfg.customDjName || base.hostName
  };
};

export const getActiveDjPersona = (explicitPersona) => resolvePersonaForTrack(null, explicitPersona);

const buildCacheKey = (track, personaId, question = "", djConfig = {}, slotPhase = "intro") => {
  const title = String(track?.title || "").trim().toLowerCase();
  const artist = String(track?.artist || "").trim().toLowerCase();
  const album = String(track?.album || "").trim().toLowerCase();
  const q = String(question || "").trim().toLowerCase();
  const focus = String(djConfig.commentaryFocus || "Fact Expert").toLowerCase();
  const length = String(djConfig.commentaryLength || "Standard Bridge").toLowerCase();
  const timing = String(djConfig.commentaryTiming || "Bridge (End & Beginning)").toLowerCase();
  const vibe = String(djConfig.performanceVibe || "Deep Storyteller").toLowerCase();
  const formality = String(djConfig.formality || "Casual").toLowerCase();
  const timeline = djConfig.enableTimelineTrivia ? `y_${djConfig.timelineFrequency || 2}` : "no_y";
  return `${personaId}::${focus}::${length}::${timing}::${slotPhase}::${vibe}::${formality}::${timeline}::${title}::${artist}::${album}::${q}`;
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

const sanitizeExtract = (raw = "") =>
  raw
    .replace(/\bM{0,4}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})\b(?=\s+(is|was|were|in|the)\b)/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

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
      const extract = sanitizeExtract(typeof data?.extract === "string" ? data.extract : "");
      if (extract.length >= 40) {
        const sentences = extract.match(/[^.!?]+[.!?]+/g) || [extract];
        return {
          fullSummary: extract,
          firstSentence: sentences[0]?.trim() || extract,
          secondSentence: sentences[1]?.trim() || sentences[0]?.trim() || extract,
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

const fetchAlsoInThisYearFact = async (year, signal) => {
  if (!year || !/^\d{4}$/.test(String(year))) return null;
  if (yearFactCache.has(year)) return yearFactCache.get(year);

  try {
    const slug = encodeURIComponent(`${year}_in_music`);
    const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`;
    const res = await fetch(url, {
      signal,
      headers: {
        Accept: "application/json",
        "Api-User-Agent": WIKIPEDIA_USER_AGENT
      }
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.type === "disambiguation") return null;
    const clean = sanitizeExtract(typeof data?.extract === "string" ? data.extract : "");
    if (clean.length < 25) return null;
    const sentences = clean.match(/[^.!?]+[.!?]+/g) || [clean];
    const factSentence = sentences[0].trim().replace(/\.$/, "");
    const formatted = `Also in this year... ${factSentence}.`;
    yearFactCache.set(year, formatted);
    return formatted;
  } catch {
    return null;
  }
};

const shouldIncludeTimelineTrivia = (djConfig) => {
  if (!djConfig.enableTimelineTrivia) return false;
  const freq = Number(djConfig.timelineFrequency || 2);
  if (freq >= 4) return true;
  if (freq === 3) return Math.random() < 0.75;
  if (freq === 2) return Math.random() < 0.5;
  return Math.random() < 0.25;
};

const extractStatsAndDates = (text = "", mbContext, track) => {
  const yearMatch = text.match(/\b(19[5-9]\d|20[0-2]\d)\b/);
  const mbYear = mbContext?.releaseDate ? mbContext.releaseDate.slice(0, 4) : null;
  const year = yearMatch ? yearMatch[1] : mbYear;

  const statSentences = text
    .split(/(?<=[.!?])\s+/)
    .filter((s) =>
      /\b(\d+|chart|billboard|number[- ]one|no\.\s*\d|platinum|gold|million|certified|recorded|released|debuted|uk singles|top\s+\d+)\b/i.test(
        s
      )
    );

  return {
    year,
    fullDate: mbContext?.releaseDate || null,
    duration: mbContext?.duration || track?.duration || null,
    statSnippet: statSentences.slice(0, 2).join(" ").trim()
  };
};

const applyPersonaAndSlotFraming = (bodyText, persona, djConfig, slotPhase = "intro") => {
  const formality = djConfig.formality || "Casual";
  const listenerName = djConfig.userName ? String(djConfig.userName).trim() : "";

  let prefix = "";
  if (slotPhase === "outro") {
    prefix = formality === "Professional" ? "Wrapping up that cut — " : "Coming out of that one — ";
  } else if (persona.id === "rock_jock") {
    prefix = "Turn it up — ";
  } else if (persona.id === "late_night") {
    prefix = "After hours — ";
  } else if (persona.id === "cool_friend") {
    prefix = listenerName ? `Hey ${listenerName}, ` : "";
  } else if (persona.id === "curator") {
    prefix = "";
  }

  return `${prefix}${bodyText}`.trim();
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
    return `${artist} performs "${title}".${factLine}`;
  }

  if (djConfig.commentaryFocus === "Fact Expert") {
    const statBit = stats.statSnippet ? ` Key figures: ${stats.statSnippet}` : "";
    return `"${title}" by ${artist} — release year ${stats.year || "N/A"}, album "${album}"${stats.duration ? `, runtime ${stats.duration}` : ""}.${statBit}`;
  }

  return applyPersonaAndSlotFraming(`"${title}" by ${artist} (${album}):${factLine}`, persona, djConfig);
};

const buildConfiguredCommentary = (track, persona, mbContext, wikiContext, alsoInThisYearFact, djConfig, slotPhase) => {
  const title = track?.title || "this track";
  const artist = track?.artist || "this artist";
  const album =
    track?.album && track.album !== "Master Vault"
      ? track.album
      : mbContext?.releaseTitle || null;

  const focus = djConfig.commentaryFocus || "Fact Expert";
  const rawLength = djConfig.commentaryLength || "Standard Bridge";
  const lengthOptions = ["Quick Tag", "Standard Bridge", "Deep Dive Story"];
  const lengthMode =
    rawLength === "Random"
      ? lengthOptions[Math.floor(Math.random() * lengthOptions.length)]
      : rawLength;

  const stats = extractStatsAndDates(wikiContext?.fullSummary || "", mbContext, track);

  if (lengthMode === "Quick Tag") {
    const details = [
      `"${title}" by ${artist}`,
      album ? `from ${album}` : null,
      stats.year ? `(${stats.year})` : null
    ]
      .filter(Boolean)
      .join(" ");
    return {
      text: `${details}.`,
      source: mbContext ? "MusicBrainz" : "SoundBooth"
    };
  }

  let coreText = "";
  let sourceLabel = "SoundBooth";

  if (focus === "Fact Expert") {
    const parts = [`"${title}" by ${artist}`];
    if (stats.fullDate || stats.year) parts.push(`Released: ${stats.fullDate || stats.year}`);
    if (album) parts.push(`Album/Release: ${album}`);
    if (stats.duration) parts.push(`Length: ${stats.duration}`);
    if (stats.statSnippet) {
      parts.push(stats.statSnippet);
    } else if (wikiContext?.firstSentence) {
      parts.push(wikiContext.firstSentence);
    }
    coreText = `${parts.join(" • ")}.`;
    sourceLabel = stats.statSnippet || wikiContext ? "Wikipedia + MusicBrainz" : mbContext ? "MusicBrainz" : "Fact Expert";
  } else if (focus === "Music Nerd") {
    const detail =
      lengthMode === "Deep Dive Story" && wikiContext?.fullSummary
        ? wikiContext.fullSummary
        : wikiContext?.secondSentence ||
          wikiContext?.twoSentences ||
          `"${title}" by ${artist}${album ? ` on ${album}` : ""}${stats.year ? ` (${stats.year})` : ""}.`;
    coreText = `Arrangement & recording notes: ${detail}`;
    sourceLabel = wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "Music Nerd";
  } else if (focus === "Pop Culture Host") {
    const era = stats.year ? ` (${stats.year})` : "";
    const detail =
      wikiContext?.twoSentences || `"${title}" by ${artist}${album ? ` from ${album}` : ""}.`;
    coreText = `Era context${era}: ${detail}`;
    sourceLabel = wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "Pop Culture";
  } else if (focus === "Superfan") {
    const detail =
      wikiContext?.secondSentence ||
      wikiContext?.twoSentences ||
      `"${title}" by ${artist}${album ? ` on ${album}` : ""}.`;
    coreText = detail;
    sourceLabel = wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "Superfan";
  } else {
    if (track?.narrative) {
      coreText = String(track.narrative);
      sourceLabel = "Vault Notes";
    } else if (wikiContext?.twoSentences) {
      coreText =
        lengthMode === "Deep Dive Story" && wikiContext.fullSummary
          ? wikiContext.fullSummary
          : persona.id === "cool_friend" || persona.id === "late_night"
          ? wikiContext.secondSentence
          : wikiContext.twoSentences;
      sourceLabel = "Wikipedia";
    } else {
      const yearPart = stats.year ? ` (${stats.year})` : "";
      const albumPart = album ? ` from ${album}${yearPart}` : yearPart;
      coreText = `"${title}" by ${artist}${albumPart}.`;
      sourceLabel = mbContext ? "MusicBrainz" : "SoundBooth";
    }
  }

  if (alsoInThisYearFact && lengthMode !== "Quick Tag") {
    coreText = `${coreText} ${alsoInThisYearFact}`;
  }

  return {
    text: applyPersonaAndSlotFraming(coreText, persona, djConfig, slotPhase),
    source: sourceLabel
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
  const persona = resolvePersonaForTrack(track, options.persona);
  const slotPhase = options.slotPhase === "outro" ? "outro" : "intro";
  const question = typeof options.question === "string" ? options.question.trim() : "";
  const cacheKey = buildCacheKey(track, persona.id, question, djConfig, slotPhase);

  if (
    !options.forceRefresh &&
    !options.persona &&
    !djConfig.enablePersonaShuffle &&
    commentaryCache.has(cacheKey)
  ) {
    const cached = commentaryCache.get(cacheKey);
    return { ...cached, persona: persona.id };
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
          slotPhase,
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

  const stats = extractStatsAndDates(wikiContext?.fullSummary || "", mbContext, track);
  let alsoInThisYearFact = null;
  if (!question && stats.year && shouldIncludeTimelineTrivia(djConfig)) {
    alsoInThisYearFact = await fetchAlsoInThisYearFact(stats.year, signal);
  }

  const built = question
    ? {
        text: buildAssistantAnswer(question, track, persona, mbContext, wikiContext, djConfig),
        source: wikiContext ? "Wikipedia" : mbContext ? "MusicBrainz" : "DJ Assistant"
      }
    : buildConfiguredCommentary(track, persona, mbContext, wikiContext, alsoInThisYearFact, djConfig, slotPhase);

  const result = {
    ...built,
    persona: persona.id
  };

  commentaryCache.set(cacheKey, result);
  return result;
}