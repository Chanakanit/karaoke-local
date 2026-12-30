import { spawn } from 'node:child_process';
import { LRUCache } from 'lru-cache';
import { Innertube, Log } from 'youtubei.js';
import yts from 'yt-search';

Log.setLevel(Log.Level.NONE);
import type { SearchProvider, SearchResult } from '../types.js';
import {
  appendKaraokeSuffix,
  extractYouTubeVideoId,
  isValidVideoId,
  sanitizeThumbnailUrl,
  stripControlChars,
} from '../utils/validation.js';
import type { CacheService } from './cacheService.js';

export interface SearchResponse {
  provider: SearchProvider;
  results: SearchResult[];
}

export interface RecommendationResponse extends SearchResponse {
  category: string;
  page: number;
  hasMore: boolean;
}

const RECOMMENDATION_SEED_PAGES: Record<string, readonly string[]> = {
  popular: [
    'เพลงไทยฮิต คาราโอเกะ',
    'เพลงไทยยอดนิยม ตลอดกาล คาราโอเกะ',
    'เพลงดัง ร้อยล้านวิว คาราโอเกะ',
    'เพลงร้านเหล้า คาราโอเกะ',
    'เพลงไทย อกหัก ฮิต คาราโอเกะ',
  ],
  rock: [
    'เพลงร็อกไทย ยุค 90 2000 คาราโอเกะ',
    'bodyslam potato big ass คาราโอเกะ',
    'loso silly fools clash คาราโอเกะ',
    'cocktail labanoon klear คาราโอเกะ',
    'retrospect sweet mullet ebola คาราโอเกะ',
  ],
  pop: [
    'เพลงป๊อป อินดี้ ไทย คาราโอเกะ',
    'three man down tilly birds คาราโอเกะ',
    'polycat scrubb tattoo colour คาราโอเกะ',
    'bowkylion ink waruntorn nont tanont คาราโอเกะ',
    'ดา เอ็นโดรฟิน ปาล์มมี่ แสตมป์ คาราโอเกะ',
  ],
  lukthung: [
    'เพลงลูกทุ่งฮิต คาราโอเกะ',
    'มนต์แคน แก่นคูน ต่าย อรทัย คาราโอเกะ',
    'ก้อง ห้วยไร่ ตั๊กแตน ชลดา คาราโอเกะ',
    'เพลงลูกทุ่ง อีสาน หมอลำ คาราโอเกะ',
    'เพลงเพื่อชีวิต ฮิต คาราโอเกะ',
  ],
  inter: [
    'top pop hits karaoke',
    'classic rock hits karaoke',
    '90s 2000s pop hits karaoke',
    'love songs ballad karaoke',
    'party dance hits karaoke',
  ],
};

const ALL_RANDOM_SEEDS: readonly string[] = Object.values(
  RECOMMENDATION_SEED_PAGES,
).flat();

function shuffleItems<T>(items: readonly T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export const ALLOWED_RECOMMENDATION_CATEGORIES = new Set([
  'popular',
  'rock',
  'pop',
  'lukthung',
  'inter',
  'random',
]);

export interface SearchProviders {
  getDirectMetadata?: (videoId: string) => Promise<SearchResult | null>;
  getRelatedYoutubei?: (videoId: string) => Promise<SearchResult[]>;
  searchYoutubei?: (query: string) => Promise<SearchResult[]>;
  searchYtSearch?: (query: string) => Promise<SearchResult[]>;
  searchYtDlp?: (query: string) => Promise<SearchResult[]>;
  suggestYoutubei?: (query: string) => Promise<string[]>;
  searchOfflineCache?: (query: string) => SearchResult[];
}

export interface SearchTimeouts {
  suggestMs: number;
  directMs: number;
  tier1Ms: number;
  tier2Ms: number;
  tier3Ms: number;
}

const DEFAULT_TIMEOUTS: SearchTimeouts = {
  suggestMs: 2500,
  directMs: 4000,
  tier1Ms: 4000,
  tier2Ms: 6000,
  tier3Ms: 10000,
};

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function formatDurationSeconds(seconds: unknown): string {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) return '--:--';
  const total = Math.floor(num);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function parseDurationToSeconds(duration: string): number | null {
  const parts = duration.trim().split(':').map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

function scoreRelatedKaraoke(item: SearchResult): number {
  let score = 0;
  const titleLower = item.title.toLowerCase();
  const authorLower = item.author.toLowerCase();
  if (/คาราโอเกะ|karaoke|instrumental|backing track/i.test(titleLower)) {
    score += 4;
  }
  if (/karaoke|คาราโอเกะ/i.test(authorLower)) {
    score += 2;
  }
  // Deprioritize long compilations / medleys
  if (/รวมเพลง|nonstop|non-stop|medley|เมดเลย์|ฟังยาว/i.test(titleLower)) {
    score -= 5;
  }
  const secs = parseDurationToSeconds(item.duration);
  if (secs !== null) {
    if (secs >= 60 && secs <= 540) score += 2;
    else if (secs > 900) score -= 4;
  }
  return score;
}

function readText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.toString === 'function') {
      const str = String(obj.toString());
      if (str && str !== '[object Object]') return str;
    }
  }
  return '';
}

const MAX_YTDLP_SEARCH_CONCURRENCY = 2;
const MAX_SEARCH_STDOUT_BYTES = 2 * 1024 * 1024; // 2 MB cap

export class SearchService {
  private readonly lru = new LRUCache<string, SearchResponse>({
    max: 300,
    ttl: 30 * 60 * 1000,
  });
  private readonly verifiedDirectIds = new LRUCache<string, true>({
    max: 300,
    ttl: 60 * 60 * 1000,
  });
  private activeYtDlpSearches = 0;
  private innertubePromise: Promise<Innertube> | null = null;
  private readonly cacheService?: CacheService;
  private readonly providers: SearchProviders;
  private readonly timeouts: SearchTimeouts;

  constructor(options?: {
    cacheService?: CacheService;
    providers?: SearchProviders;
    timeouts?: Partial<SearchTimeouts>;
  }) {
    this.cacheService = options?.cacheService;
    this.providers = options?.providers ?? {};
    this.timeouts = {
      ...DEFAULT_TIMEOUTS,
      ...options?.timeouts,
    };
  }

  private async getInnertube(): Promise<Innertube> {
    if (!this.innertubePromise) {
      this.innertubePromise = Innertube.create({
        retrieve_player: false,
      }).catch((err) => {
        this.innertubePromise = null;
        throw err;
      });
    }
    return this.innertubePromise;
  }

  isVerifiedDirect(videoId: string): boolean {
    return isValidVideoId(videoId) && this.verifiedDirectIds.has(videoId);
  }

  async suggest(rawQuery: string): Promise<string[]> {
    const query = stripControlChars(rawQuery, 150);
    if (!query) return [];

    try {
      const fn =
        this.providers.suggestYoutubei ??
        (async (q: string) => {
          const yt = await this.getInnertube();
          const suggestions = await yt.getSearchSuggestions(q);
          if (!Array.isArray(suggestions)) return [];
          return suggestions
            .map((s) => (typeof s === 'string' ? s : readText(s)))
            .filter((s) => s.length > 0)
            .slice(0, 8);
        });

      const list = await withTimeout(
        fn(query),
        this.timeouts.suggestMs,
        'Autocomplete',
      );
      return Array.isArray(list) ? list.slice(0, 8) : [];
    } catch {
      return [];
    }
  }

  async search(rawQuery: string, karaoke = true): Promise<SearchResponse> {
    const trimmed = stripControlChars(rawQuery, 200);
    if (!trimmed) {
      return { provider: 'cache', results: [] };
    }

    // 0. Direct YouTube URL check first (skip karaoke suffix)
    const directVideoId = extractYouTubeVideoId(trimmed);
    if (directVideoId) {
      this.verifiedDirectIds.set(directVideoId, true);
      const cacheKey = `direct:${directVideoId}`;
      const cached = this.lru.get(cacheKey);
      if (cached) return cached;

      const meta = await this.resolveDirectMetadata(directVideoId);
      const response: SearchResponse = {
        provider: 'direct',
        results: [meta],
      };
      this.lru.set(cacheKey, response);
      return response;
    }

    const effectiveQuery = appendKaraokeSuffix(trimmed, karaoke);
    const normalizedKey = `${karaoke ? '1' : '0'}:${effectiveQuery.toLowerCase()}`;
    const cached = this.lru.get(normalizedKey);
    if (cached) {
      return cached;
    }

    // Tier 1: youtubei.js (4s)
    try {
      const tier1Fn =
        this.providers.searchYoutubei ?? this.defaultYoutubeiSearch.bind(this);
      const results = await withTimeout(
        tier1Fn(effectiveQuery),
        this.timeouts.tier1Ms,
        'Tier1(youtubei)',
      );
      if (Array.isArray(results) && results.length > 0) {
        const response: SearchResponse = {
          provider: 'youtubei',
          results: results.slice(0, 12),
        };
        this.lru.set(normalizedKey, response);
        return response;
      }
    } catch (err) {
      console.warn('[search] Tier 1 (youtubei.js) failed:', (err as Error).message);
    }

    // Tier 2: yt-search (6s)
    try {
      const tier2Fn =
        this.providers.searchYtSearch ?? this.defaultYtSearch.bind(this);
      const results = await withTimeout(
        tier2Fn(effectiveQuery),
        this.timeouts.tier2Ms,
        'Tier2(yt-search)',
      );
      if (Array.isArray(results) && results.length > 0) {
        const response: SearchResponse = {
          provider: 'yt-search',
          results: results.slice(0, 12),
        };
        this.lru.set(normalizedKey, response);
        return response;
      }
    } catch (err) {
      console.warn('[search] Tier 2 (yt-search) failed:', (err as Error).message);
    }

    // Tier 3: yt-dlp (10s)
    try {
      const tier3Fn =
        this.providers.searchYtDlp ?? this.defaultYtDlpSearch.bind(this);
      const results = await withTimeout(
        tier3Fn(effectiveQuery),
        this.timeouts.tier3Ms,
        'Tier3(yt-dlp)',
      );
      if (Array.isArray(results) && results.length > 0) {
        const response: SearchResponse = {
          provider: 'yt-dlp',
          results: results.slice(0, 12),
        };
        this.lru.set(normalizedKey, response);
        return response;
      }
    } catch (err) {
      console.warn('[search] Tier 3 (yt-dlp) failed:', (err as Error).message);
    }

    // Tier 4: Offline Cache
    const offlineResults = this.providers.searchOfflineCache
      ? this.providers.searchOfflineCache(trimmed)
      : this.cacheService?.searchOffline(trimmed) ?? [];

    return {
      provider: 'cache',
      results: offlineResults.slice(0, 12),
    };
  }

  /**
   * Fetches YouTube "Up Next" / related karaoke songs based on the current or last played video.
   * Tier 1: youtubei.js watch_next_feed (4s timeout)
   * Tier 2+: Smart artist/title related search failover (youtubei -> yt-search -> yt-dlp -> cache)
   */
  async getRelated(
    videoId: string,
    hints?: { title?: string; author?: string },
  ): Promise<SearchResponse> {
    if (!isValidVideoId(videoId)) {
      return { provider: 'cache', results: [] };
    }

    const cacheKey = `related:${videoId}`;
    const cached = this.lru.get(cacheKey);
    if (cached) {
      return cached;
    }

    // Tier 1: YouTube native watch_next_feed
    try {
      const fn =
        this.providers.getRelatedYoutubei ??
        this.defaultYoutubeiRelated.bind(this);
      const raw = await withTimeout(
        fn(videoId),
        this.timeouts.tier1Ms,
        'Related(youtubei)',
      );
      const filtered = raw
        .filter((r) => isValidVideoId(r.videoId) && r.videoId !== videoId)
        .sort((a, b) => scoreRelatedKaraoke(b) - scoreRelatedKaraoke(a))
        .slice(0, 8);

      if (filtered.length > 0) {
        const response: SearchResponse = {
          provider: 'youtubei',
          results: filtered,
        };
        this.lru.set(cacheKey, response);
        return response;
      }
    } catch (err) {
      console.warn(
        '[related] Tier 1 (youtubei watch_next_feed) failed:',
        (err as Error).message,
      );
    }

    // Tier 2 Fallback: search similar artist / cleaned title + คาราโอเกะ
    const cleanAuthor = stripControlChars(hints?.author ?? '', 80)
      .replace(/karaoke|คาราโอเกะ|official|channel|music|records/gi, '')
      .trim();
    const cleanTitle = stripControlChars(hints?.title ?? '', 120)
      .replace(/\[[^\]]*\]|\([^)]*\)|คาราโอเกะ|karaoke|official\s*mv/gi, '')
      .trim();

    const fallbackQuery = cleanAuthor
      ? `${cleanAuthor} คาราโอเกะ`
      : cleanTitle
        ? `${cleanTitle} คาราโอเกะ`
        : 'เพลงไทยฮิต คาราโอเกะ';

    const searchRes = await this.search(fallbackQuery, false);
    const results = searchRes.results
      .filter((r) => r.videoId !== videoId)
      .sort((a, b) => scoreRelatedKaraoke(b) - scoreRelatedKaraoke(a))
      .slice(0, 8);

    const response: SearchResponse = {
      provider: searchRes.provider,
      results,
    };
    if (results.length > 0 && searchRes.provider !== 'cache') {
      this.lru.set(cacheKey, response);
    }
    return response;
  }

  /**
   * Paginated karaoke recommendations for Infinite Scroll across all categories + random shuffle.
   */
  async getRecommendations(
    rawCategory: string,
    rawPage = 0,
  ): Promise<RecommendationResponse> {
    const category = ALLOWED_RECOMMENDATION_CATEGORIES.has(rawCategory)
      ? rawCategory
      : 'popular';
    const page =
      Number.isInteger(rawPage) && rawPage >= 0 && rawPage <= 50 ? rawPage : 0;

    if (category === 'random') {
      const seed =
        ALL_RANDOM_SEEDS[Math.floor(Math.random() * ALL_RANDOM_SEEDS.length)];
      const searchRes = await this.search(seed, false);
      const ranked = [...searchRes.results].sort(
        (a, b) => scoreRelatedKaraoke(b) - scoreRelatedKaraoke(a),
      );
      return {
        category: 'random',
        page,
        hasMore: true,
        provider: searchRes.provider,
        results: shuffleItems(ranked),
      };
    }

    const pages = RECOMMENDATION_SEED_PAGES[category] ?? RECOMMENDATION_SEED_PAGES.popular;
    if (page >= pages.length) {
      return {
        category,
        page,
        hasMore: false,
        provider: 'cache',
        results: [],
      };
    }

    const searchRes = await this.search(pages[page], false);
    const ranked = [...searchRes.results].sort(
      (a, b) => scoreRelatedKaraoke(b) - scoreRelatedKaraoke(a),
    );

    return {
      category,
      page,
      hasMore: page < pages.length - 1,
      provider: searchRes.provider,
      results: ranked,
    };
  }

  private async defaultYoutubeiRelated(
    videoId: string,
  ): Promise<SearchResult[]> {
    const yt = await this.getInnertube();
    const info = await yt.getInfo(videoId);
    const feed = Array.isArray(info?.watch_next_feed)
      ? info.watch_next_feed
      : [];

    const seen = new Set<string>([videoId]);
    const parsed: SearchResult[] = [];

    for (const rawItem of feed) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const o = rawItem as unknown as Record<string, unknown>;

      // Extract videoId from LockupView (content_id) or CompactVideo (id / video_id)
      const candidateId =
        (typeof o.content_id === 'string' && o.content_id) ||
        (typeof o.video_id === 'string' && o.video_id) ||
        (typeof o.id === 'string' && o.id) ||
        '';
      if (!isValidVideoId(candidateId) || seen.has(candidateId)) continue;
      seen.add(candidateId);

      // Extract title
      const meta = o.metadata as Record<string, unknown> | undefined;
      const title =
        stripControlChars(readText(meta?.title) || readText(o.title), 200) ||
        `YouTube Video (${candidateId})`;

      // Extract author (LockupView nested metadata_rows OR CompactVideo author.name)
      let author = '';
      const authorObj = o.author as Record<string, unknown> | undefined;
      if (authorObj && typeof authorObj.name === 'string') {
        author = authorObj.name;
      } else {
        const innerMeta = meta?.metadata as Record<string, unknown> | undefined;
        const rows = Array.isArray(innerMeta?.metadata_rows)
          ? (innerMeta.metadata_rows as Array<Record<string, unknown>>)
          : [];
        const parts = Array.isArray(rows[0]?.metadata_parts)
          ? (rows[0].metadata_parts as Array<Record<string, unknown>>)
          : [];
        author = readText(parts[0]?.text) || readText(o.author);
      }
      author = stripControlChars(author, 120) || 'YouTube';

      // Extract duration (LockupView content_image.overlays[].badges[].text OR CompactVideo duration)
      let duration = '';
      const contentImage = o.content_image as
        | Record<string, unknown>
        | undefined;
      const overlays = Array.isArray(contentImage?.overlays)
        ? (contentImage.overlays as Array<Record<string, unknown>>)
        : [];
      for (const overlay of overlays) {
        const badges = Array.isArray(overlay?.badges)
          ? (overlay.badges as Array<Record<string, unknown>>)
          : [];
        for (const badge of badges) {
          if (typeof badge?.text === 'string' && /\d+:\d+/.test(badge.text)) {
            duration = badge.text.trim();
            break;
          }
        }
        if (duration) break;
      }
      if (!duration) {
        const durObj = o.duration as Record<string, unknown> | undefined;
        duration =
          (durObj && typeof durObj.text === 'string' && durObj.text) ||
          readText(o.length_text) ||
          formatDurationSeconds(durObj?.seconds) ||
          '--:--';
      }
      duration = stripControlChars(duration, 32) || '--:--';

      // Extract thumbnail
      const contentImages = Array.isArray(contentImage?.image)
        ? (contentImage.image as Array<{ url?: string }>)
        : [];
      const thumbs = Array.isArray(o.thumbnails)
        ? (o.thumbnails as Array<{ url?: string }>)
        : [];
      const rawThumb = contentImages[0]?.url || thumbs[0]?.url || '';
      const thumbnail = sanitizeThumbnailUrl(rawThumb, candidateId);

      parsed.push({
        videoId: candidateId,
        title,
        author,
        duration,
        thumbnail,
      });

      if (parsed.length >= 16) break;
    }

    return parsed;
  }

  private async resolveDirectMetadata(videoId: string): Promise<SearchResult> {
    const fallback: SearchResult = {
      videoId,
      title: `YouTube Video (${videoId})`,
      author: 'YouTube',
      duration: '--:--',
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      isDirect: true,
    };

    try {
      const fn =
        this.providers.getDirectMetadata ??
        this.defaultDirectMetadata.bind(this);
      const meta = await withTimeout(
        fn(videoId),
        this.timeouts.directMs,
        'DirectMetadata',
      );
      if (meta && isValidVideoId(meta.videoId)) {
        return {
          ...fallback,
          ...meta,
          isDirect: true,
        };
      }
    } catch {
      // fallback silently
    }

    return fallback;
  }

  private async defaultDirectMetadata(
    videoId: string,
  ): Promise<SearchResult | null> {
    try {
      const yt = await this.getInnertube();
      const info = await yt.getBasicInfo(videoId);
      const basic = info?.basic_info;
      if (basic) {
        const thumbs = Array.isArray(basic.thumbnail) ? basic.thumbnail : [];
        const thumbUrl =
          thumbs[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
        return {
          videoId,
          title: basic.title || `YouTube Video (${videoId})`,
          author: basic.author || basic.channel?.name || 'YouTube',
          duration: formatDurationSeconds(basic.duration),
          thumbnail: thumbUrl,
          isDirect: true,
        };
      }
    } catch {
      // Fall through to oEmbed
    }

    try {
      const res = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      );
      if (res.ok) {
        const json = (await res.json()) as {
          title?: string;
          author_name?: string;
          thumbnail_url?: string;
        };
        return {
          videoId,
          title: json.title || `YouTube Video (${videoId})`,
          author: json.author_name || 'YouTube',
          duration: '--:--',
          thumbnail:
            json.thumbnail_url ||
            `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          isDirect: true,
        };
      }
    } catch {
      // fallback handled by caller
    }

    return null;
  }

  private async defaultYoutubeiSearch(query: string): Promise<SearchResult[]> {
    const yt = await this.getInnertube();
    const searchRes = await yt.search(query, { type: 'video' });
    const rawVideos = Array.isArray(searchRes?.videos)
      ? searchRes.videos
      : Array.isArray(searchRes?.results)
        ? searchRes.results
        : [];

    const parsed: SearchResult[] = [];
    for (const item of rawVideos) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as unknown as Record<string, unknown>;
      const videoId =
        typeof obj.video_id === 'string'
          ? obj.video_id
          : typeof obj.id === 'string'
            ? obj.id
            : '';

      if (!isValidVideoId(videoId)) continue;

      const title = readText(obj.title) || `YouTube Video (${videoId})`;
      const authorObj = obj.author as Record<string, unknown> | undefined;
      const author =
        (authorObj && typeof authorObj.name === 'string' && authorObj.name) ||
        readText(obj.author) ||
        'YouTube';

      const durationObj = obj.duration as Record<string, unknown> | undefined;
      const duration =
        (durationObj && typeof durationObj.text === 'string' && durationObj.text) ||
        formatDurationSeconds(durationObj?.seconds) ||
        '--:--';

      const thumbs = Array.isArray(obj.thumbnails)
        ? (obj.thumbnails as Array<{ url?: string }>)
        : Array.isArray(obj.best_thumbnail)
          ? (obj.best_thumbnail as Array<{ url?: string }>)
          : [];
      const thumbnail =
        thumbs[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

      parsed.push({
        videoId,
        title,
        author,
        duration,
        thumbnail,
      });

      if (parsed.length >= 12) break;
    }

    return parsed;
  }

  private async defaultYtSearch(query: string): Promise<SearchResult[]> {
    const res = await yts(query);
    const videos = Array.isArray(res?.videos) ? res.videos : [];
    const parsed: SearchResult[] = [];

    for (const v of videos) {
      if (!v || !isValidVideoId(v.videoId)) continue;
      parsed.push({
        videoId: v.videoId,
        title: v.title || `YouTube Video (${v.videoId})`,
        author: v.author?.name || 'YouTube',
        duration: v.timestamp || formatDurationSeconds(v.seconds),
        thumbnail:
          v.thumbnail ||
          v.image ||
          `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      });
      if (parsed.length >= 12) break;
    }
    return parsed;
  }

  private defaultYtDlpSearch(query: string): Promise<SearchResult[]> {
    if (this.activeYtDlpSearches >= MAX_YTDLP_SEARCH_CONCURRENCY) {
      return Promise.reject(new Error('yt-dlp search concurrency cap reached'));
    }

    const safeQuery = stripControlChars(query, 200);
    if (!safeQuery) {
      return Promise.resolve([]);
    }

    this.activeYtDlpSearches += 1;

    return new Promise<SearchResult[]>((resolve, reject) => {
      const args = [
        '--flat-playlist',
        '--dump-json',
        '--no-warnings',
        '--',
        `ytsearch10:${safeQuery}`,
      ];
      const proc = spawn('yt-dlp', args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stdoutBytes = 0;
      let stderr = '';
      let settled = false;

      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeYtDlpSearches = Math.max(0, this.activeYtDlpSearches - 1);
        fn();
      };

      const killProc = () => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            if (proc.exitCode === null && !proc.killed) {
              proc.kill('SIGKILL');
            }
          } catch {
            // ignore
          }
        }, 1500);
      };

      const timer = setTimeout(() => {
        killProc();
        done(() => reject(new Error('yt-dlp search timed out')));
      }, this.timeouts.tier3Ms);

      proc.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_SEARCH_STDOUT_BYTES) {
          killProc();
          done(() => reject(new Error('yt-dlp search output exceeded limit')));
          return;
        }
        stdout += chunk.toString('utf8');
      });

      proc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 4096) stderr = stderr.slice(-2048);
      });

      proc.on('error', (err) => {
        done(() => reject(err));
      });

      proc.on('close', (code) => {
        done(() => {
          const parsed: SearchResult[] = [];
          for (const line of stdout.split(/\r?\n/)) {
            const trimmedLine = line.trim();
            if (!trimmedLine) continue;
            try {
              const obj = JSON.parse(trimmedLine) as Record<string, unknown>;
              const videoId = typeof obj.id === 'string' ? obj.id : '';
              if (!isValidVideoId(videoId)) continue;
              const thumbs = Array.isArray(obj.thumbnails)
                ? (obj.thumbnails as Array<{ url?: string }>)
                : [];
              const rawThumb =
                (typeof obj.thumbnail === 'string' && obj.thumbnail) ||
                thumbs[thumbs.length - 1]?.url ||
                '';
              parsed.push({
                videoId,
                title:
                  stripControlChars(obj.title, 200) ||
                  `YouTube Video (${videoId})`,
                author:
                  stripControlChars(obj.uploader, 120) ||
                  stripControlChars(obj.channel, 120) ||
                  'YouTube',
                duration:
                  stripControlChars(obj.duration_string, 32) ||
                  formatDurationSeconds(obj.duration),
                thumbnail: sanitizeThumbnailUrl(rawThumb, videoId),
              });
            } catch {
              // Skip malformed NDJSON lines
            }
          }

          if (parsed.length > 0) {
            resolve(parsed.slice(0, 12));
          } else {
            reject(
              new Error(
                `yt-dlp search returned no results (code ${code}): ${stderr.slice(0, 200)}`,
              ),
            );
          }
        });
      });
    });
  }
}
