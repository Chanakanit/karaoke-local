export type DownloadStatus =
  | 'pending'
  | 'downloading'
  | 'ready'
  | 'fallback_iframe'
  | 'error';

export type PlaybackMode = 'local' | 'iframe';

export type SearchProvider =
  | 'direct'
  | 'youtubei'
  | 'yt-search'
  | 'yt-dlp'
  | 'cache';

export type CookiesBrowser =
  | ''
  | 'chrome'
  | 'brave'
  | 'firefox'
  | 'safari'
  | 'edge';

export interface SearchResult {
  videoId: string;
  title: string;
  author: string;
  duration: string;
  thumbnail: string;
  isDirect?: boolean;
}

export interface QueueItem extends SearchResult {
  uid: string;
  status: DownloadStatus;
  playbackMode: PlaybackMode;
  errorReason?: string;
}

export interface SystemConfig {
  forceIframeMode: boolean;
  cookiesBrowser: CookiesBrowser;
}

export interface ProviderHealth {
  lastSearchProvider: SearchProvider | null;
  ytDlpFailures: number;
  circuitOpenUntil: number | null;
}

export interface CachedItem {
  videoId: string;
  title: string;
  author: string;
  duration: string;
  thumbnail: string;
  sizeBytes: number;
  cachedAt: number;
}

export interface BinaryStatus {
  node: string;
  ytDlp: string | null;
  ytDlpSupportsEjsFlag: boolean;
  ytDlpSupportsJsRuntimes?: boolean;
  ffmpeg: boolean;
}

export interface HealthResponse {
  binaries: BinaryStatus;
  health: ProviderHealth;
  config: SystemConfig;
}

export interface CacheStatsResponse {
  totalSizeMB: number;
  maxSizeMB: number;
  items: CachedItem[];
  clearOnExit?: boolean;
}

export interface StateSyncPayload {
  currentSong: QueueItem | null;
  queue: QueueItem[];
  config: SystemConfig;
  health: ProviderHealth;
}

export interface PlayerTelemetry {
  uid: string | null;
  currentTime: number;
  duration: number;
  paused: boolean;
  volume: number;
  mode: PlaybackMode | null;
}

export type PlayerControlType =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'restart'
  | 'seek'
  | 'volume'
  | 'skip'
  | 'stop';

export interface PlayerCommand {
  type: Exclude<PlayerControlType, 'skip' | 'stop'>;
  value?: number;
}
