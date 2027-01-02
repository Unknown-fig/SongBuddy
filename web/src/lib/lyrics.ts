import type { LyricAgent, LyricLine, LyricWord, LyricsResult, Track } from '../types';
import { fetchLyricsForTrack } from './api';

export function cleanTitleForLyrics(raw: string): string {
  return String(raw || '')
    .replace(/\s*[\(\[](?:official\s*(?:video|audio|music\s*video|lyric\s*video|visualizer)?|lyrics?|4k|hd|remastered|audio|hq)[\)\]]|\s*\|\s*.*$/gi, '')
    .replace(/\s*\b(ft\.?|feat\.?|featuring)\b.*$/gi, '')
    .replace(/\s*-\s*(?:remaster(?:ed)?|radio edit|single version|official.*)$/gi, '')
    .trim();
}

export function lyricsCacheKey(track: Track): string {
  return `${cleanTitleForLyrics(track.title).toLowerCase()}|||${cleanTitleForLyrics(track.artist).toLowerCase()}`;
}

function parseTimeTag(mins: string | number, secs: string | number, frac?: string | number): number {
  const m = parseInt(String(mins), 10);
  const s = parseInt(String(secs), 10);
  let ms = 0;
  if (frac !== undefined && frac !== null && String(frac).length) {
    const f = String(frac);
    if (f.length === 1) ms = parseInt(f, 10) * 100;
    else if (f.length === 2) ms = parseInt(f, 10) * 10;
    else ms = parseInt(f.slice(0, 3), 10);
  }
  if (!Number.isFinite(m) || !Number.isFinite(s) || !Number.isFinite(ms)) return NaN;
  return m * 60 + s + ms / 1000;
}

const LINE_TAG_RE = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
const WORD_TAG_RE = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;

/**
 * Parses LRC text — plain or enhanced with <mm:ss.xx> word timings and a
 * [offset:±ms] file tag. Mirrors the classic client parser so both UIs read
 * the same lyric sheets identically.
 */
export function parseLrc(lrcText: string | null | undefined): LyricLine[] {
  if (!lrcText) return [];
  const rawLines = String(lrcText).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').split('\n');
  const out: LyricLine[] = [];
  let fileOffset = 0;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;

    const offsetMatch = /^\[offset:\s*([+-]?\d+)\s*\]$/i.exec(line);
    if (offsetMatch) {
      // LRC [offset:+ms] delays the printed timestamps (lyrics appear earlier).
      fileOffset = -parseInt(offsetMatch[1], 10) / 1000;
      continue;
    }

    const times: number[] = [];
    let rest = line;
    let m: RegExpExecArray | null;
    while ((m = LINE_TAG_RE.exec(rest))) {
      const t = parseTimeTag(m[1], m[2], m[3]);
      if (Number.isFinite(t)) times.push(t + fileOffset);
      rest = rest.slice(m[0].length);
    }
    if (!times.length) continue;

    const body = rest;
    const plainText = body.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!plainText) continue;

    const words: LyricWord[] = [];
    if (body.indexOf('<') !== -1) {
      const matches: RegExpExecArray[] = [];
      WORD_TAG_RE.lastIndex = 0;
      let wm: RegExpExecArray | null;
      while ((wm = WORD_TAG_RE.exec(body))) matches.push(wm);
      if (matches.length >= 2) {
        for (let i = 0; i < matches.length; i++) {
          const segStart = matches[i].index + matches[i][0].length;
          const segEnd = i + 1 < matches.length ? matches[i + 1].index : body.length;
          const seg = body.slice(segStart, segEnd);
          if (!seg.trim()) continue;
          const wt = parseTimeTag(matches[i][1], matches[i][2], matches[i][3]);
          if (!Number.isFinite(wt)) continue;
          words.push({ time: wt + fileOffset, text: seg });
        }
      }
    }
    const hasWords = words.length >= 2;
    times.forEach((t, idx) => {
      out.push({ time: t, text: plainText, words: hasWords && idx === 0 ? words : [] });
    });
  }

  out.sort((a, b) => a.time - b.time);
  return out;
}

export function parsePlainLyrics(plain: string | null | undefined): string[] {
  if (!plain) return [];
  return String(plain)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function normalizeLines(raw: unknown): LyricLine[] {
  if (!Array.isArray(raw)) return [];
  const mapped: LyricLine[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const time = Number(entry.time);
    const text = String(entry.text ?? '').replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(time) || !text) continue;
    const words: LyricWord[] = Array.isArray(entry.words)
      ? (entry.words as unknown[])
          .filter((w): w is Record<string, unknown> => Boolean(w) && typeof w === 'object')
          .map((w) => ({ time: Number(w.time), text: String(w.text ?? '') }))
          .filter((w) => Number.isFinite(w.time) && w.text.trim() !== '')
      : [];
    const line: LyricLine = { time, text, words: words.length >= 2 ? words : [] };
    const optionalFields = [
      'agent',
      'agentLabel',
      'agentType',
      'structure',
      'key',
      'translation',
      'transliteration',
      'translationLang',
      'transliterationLang',
      'language',
    ] as const;
    for (const field of optionalFields) {
      const value = entry[field];
      if (typeof value === 'string' && value.trim()) line[field] = value.trim();
    }
    if (entry.background === true) line.background = true;
    mapped.push(line);
  }
  mapped.sort((a, b) => a.time - b.time);
  return mapped;
}

function normalizeLyricAgents(raw: unknown): LyricAgent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const agents: LyricAgent[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const id = String(entry.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    agents.push({
      id,
      label: String(entry.label ?? '').trim() || id,
      type: String(entry.type ?? '').trim(),
    });
  }
  return agents;
}

/**
 * Prefers the structured lines the lyrics engine returns (they already carry
 * word timings); falls back to parsing the enhanced LRC string.
 */
export function buildLyricsLines(data: LyricsResult | null | undefined): LyricLine[] {
  if (!data || typeof data !== 'object') return [];
  const structured = normalizeLines(data.lines);
  if (structured.length) return structured;
  return parseLrc(data.syncedLyrics || '');
}

export function normalizeLyricsResponse(raw: unknown): LyricsResult {
  if (!raw || typeof raw !== 'object') return { syncedLyrics: null, plainLyrics: null };
  const data = raw as Record<string, unknown>;
  const result: LyricsResult = {
    syncedLyrics: typeof data.syncedLyrics === 'string' ? data.syncedLyrics : null,
    plainLyrics: typeof data.plainLyrics === 'string' ? data.plainLyrics : null,
  };
  if (Array.isArray(data.lines)) result.lines = normalizeLines(data.lines);
  if (typeof data.trackKey === 'string' && data.trackKey) result.trackKey = data.trackKey;
  if (Number.isFinite(Number(data.offsetMs))) result.offsetMs = Number(data.offsetMs);
  if (typeof data.title === 'string') result.title = data.title;
  if (typeof data.artist === 'string') result.artist = data.artist;
  if (Number.isFinite(Number(data.duration))) result.duration = Number(data.duration);
  if (typeof data.provider === 'string' || data.provider === null) result.provider = data.provider as string | null;
  if (typeof data.format === 'string' || data.format === null) result.format = data.format as string | null;
  if (typeof data.hasWordSync === 'boolean') result.hasWordSync = data.hasWordSync;
  if (typeof data.wordSynced === 'boolean') result.wordSynced = data.wordSynced;
  if (typeof data.instrumental === 'boolean') result.instrumental = data.instrumental;
  if (typeof data.timingMode === 'string') result.timingMode = data.timingMode;
  if (Array.isArray(data.providersTried)) result.providersTried = data.providersTried.map(String);
  if (typeof data.cached === 'boolean') result.cached = data.cached;
  if (typeof data.language === 'string') result.language = data.language;
  if (typeof data.translationLang === 'string') result.translationLang = data.translationLang;
  if (typeof data.transliterationLang === 'string') result.transliterationLang = data.transliterationLang;
  const agents = normalizeLyricAgents(data.agents);
  if (agents) result.agents = agents;
  if (typeof data.hasMultiPerson === 'boolean') result.hasMultiPerson = data.hasMultiPerson;
  if (typeof data.hasTranslation === 'boolean') result.hasTranslation = data.hasTranslation;
  if (typeof data.hasTransliteration === 'boolean') result.hasTransliteration = data.hasTransliteration;
  return result;
}

export function findActiveLyricIndex(lines: LyricLine[], time: number): number {
  if (!lines.length) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= time) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

/** Index of the word currently being sung inside a word-timed line (-1 before the first). */
export function findActiveWordIndex(line: LyricLine | null | undefined, time: number): number {
  if (!line || !line.words || !line.words.length) return -1;
  let active = -1;
  for (let i = 0; i < line.words.length; i++) {
    if (time >= line.words[i].time) active = i;
    else break;
  }
  return active;
}

export function hasLyricsContent(result: LyricsResult | null | undefined): boolean {
  if (!result) return false;
  return Boolean(
    (result.lines && result.lines.length) ||
      (result.syncedLyrics && result.syncedLyrics.trim()) ||
      (result.plainLyrics && result.plainLyrics.trim()),
  );
}

/** Lyrics badge metadata for a track annotated by the server. */
export function lyricsStatusOf(track: Track | null | undefined): 'word' | 'synced' | 'plain' | null {
  if (!track) return null;
  const status = String(track.lyricsStatus || '').toLowerCase();
  if (status === 'word' || status === 'synced' || status === 'plain') return status;
  if (track.hasSyncedLyrics === true) return 'synced';
  return null;
}

const lyricsCache = new Map<string, LyricsResult>();
const lyricsPending = new Map<string, Promise<LyricsResult>>();

export function getCachedLyrics(track: Track): LyricsResult | undefined {
  return lyricsCache.get(lyricsCacheKey(track));
}

export function loadLyrics(track: Track, force = false): Promise<LyricsResult> {
  const key = lyricsCacheKey(track);
  if (!force) {
    const cached = lyricsCache.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = lyricsPending.get(key);
    if (pending) return pending;
  }
  const task = fetchLyricsForTrack(track)
    .then((raw) => {
      const parsed = normalizeLyricsResponse(raw);
      lyricsCache.set(key, parsed);
      return parsed;
    })
    .finally(() => {
      lyricsPending.delete(key);
    });
  lyricsPending.set(key, task);
  return task;
}

export function clearLyricsCacheEntry(track: Track): void {
  lyricsCache.delete(lyricsCacheKey(track));
}
