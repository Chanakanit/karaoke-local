import type { CookiesBrowser } from '../types.js';

export const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

export const ALLOWED_COOKIES_BROWSERS: readonly CookiesBrowser[] = [
  '',
  'chrome',
  'brave',
  'firefox',
  'safari',
  'edge',
] as const;

const ALLOWED_THUMBNAIL_HOSTS = new Set([
  'i.ytimg.com',
  'i9.ytimg.com',
  'img.youtube.com',
  'yt3.ggpht.com',
]);

export function isValidVideoId(videoId: unknown): videoId is string {
  return typeof videoId === 'string' && VIDEO_ID_REGEX.test(videoId);
}

export function assertValidVideoId(videoId: unknown): string {
  if (!isValidVideoId(videoId)) {
    throw new Error(`Invalid videoId: ${String(videoId)}`);
  }
  return videoId;
}

export function sanitizeCookiesBrowser(value: unknown): CookiesBrowser {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().toLowerCase() as CookiesBrowser;
  return ALLOWED_COOKIES_BROWSERS.includes(normalized) ? normalized : '';
}

export function stripControlChars(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  // Remove ASCII control characters (0x00-0x1F, 0x7F)
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

export function sanitizeThumbnailUrl(url: unknown, videoId: string): string {
  const fallback = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  if (typeof url !== 'string' || !url.trim()) return fallback;

  try {
    const parsed = new URL(url.trim());
    if (
      parsed.protocol === 'https:' &&
      ALLOWED_THUMBNAIL_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      return parsed.toString();
    }
  } catch {
    // invalid URL -> fallback
  }
  return fallback;
}

export function sanitizeFiniteNumber(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.min(max, Math.max(min, value));
}

export function isAllowedLocalHost(
  hostHeader: unknown,
  allowedPorts: readonly number[],
): boolean {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const host = hostHeader.trim().toLowerCase();

  for (const port of allowedPorts) {
    if (
      host === `127.0.0.1:${port}` ||
      host === `localhost:${port}` ||
      host === `[::1]:${port}`
    ) {
      return true;
    }
  }
  return false;
}

export function isAllowedLocalOrigin(
  originHeader: unknown,
  allowedPorts: readonly number[],
): boolean {
  if (typeof originHeader !== 'string' || !originHeader.trim()) return false;
  try {
    const parsed = new URL(originHeader.trim());
    if (parsed.protocol !== 'http:') return false;
    const hostname = parsed.hostname.toLowerCase();
    const port = parsed.port ? Number(parsed.port) : 80;
    return (
      (hostname === '127.0.0.1' ||
        hostname === 'localhost' ||
        hostname === '[::1]') &&
      allowedPorts.includes(port)
    );
  } catch {
    return false;
  }
}

/**
 * Extracts a validated 11-character YouTube videoId from supported URL formats:
 * - youtube.com/watch?v=...
 * - youtu.be/...
 * - youtube.com/shorts/...
 * - youtube.com/embed/...
 * - youtube.com/live/...
 */
export function extractYouTubeVideoId(input: string): string | null {
  const trimmed = stripControlChars(input, 500);
  if (!trimmed) return null;

  // Must look like a URL (with or without protocol)
  let urlStr = trimmed;
  if (/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(urlStr)) {
    urlStr = `https://${urlStr}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let candidate: string | null = null;

  if (host === 'youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0];
    candidate = seg ?? null;
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments[0] === 'watch') {
      candidate = parsed.searchParams.get('v');
    } else if (
      (segments[0] === 'shorts' ||
        segments[0] === 'embed' ||
        segments[0] === 'live' ||
        segments[0] === 'v') &&
      segments[1]
    ) {
      candidate = segments[1];
    }
  }

  return isValidVideoId(candidate) ? candidate : null;
}

export function appendKaraokeSuffix(query: string, enabled: boolean): string {
  const trimmed = stripControlChars(query, 200);
  if (!enabled || !trimmed) return trimmed;
  if (/คาราโอเกะ|karaoke/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed} คาราโอเกะ`;
}
