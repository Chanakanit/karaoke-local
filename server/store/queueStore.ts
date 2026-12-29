import crypto from 'node:crypto';
import type {
  ConfigUpdatePayload,
  DownloadStatus,
  PlaybackMode,
  ProviderHealth,
  QueueItem,
  SearchProvider,
  SearchResult,
  StateSyncPayload,
  SystemConfig,
} from '../types.js';
import {
  isValidVideoId,
  sanitizeCookiesBrowser,
  sanitizeThumbnailUrl,
  stripControlChars,
} from '../utils/validation.js';

export const DEDUPE_WINDOW_MS = 3000;
export const MAX_QUEUE_LENGTH = 200;
export const CIRCUIT_FAILURE_THRESHOLD = 3;
export const CIRCUIT_OPEN_DURATION_MS = 5 * 60 * 1000;

export interface AddSongResult {
  added: boolean;
  reason?: 'invalid_video_id' | 'duplicate' | 'queue_full';
  item?: QueueItem;
}

export class QueueStore {
  private currentSong: QueueItem | null = null;
  private queue: QueueItem[] = [];
  private config: SystemConfig;
  private health: ProviderHealth = {
    lastSearchProvider: null,
    ytDlpFailures: 0,
    circuitOpenUntil: null,
  };
  private lastAdded: { videoId: string; at: number } | null = null;
  private listeners = new Set<() => void>();

  constructor(initialConfig?: Partial<SystemConfig>) {
    this.config = {
      forceIframeMode: Boolean(initialConfig?.forceIframeMode),
      cookiesBrowser: sanitizeCookiesBrowser(initialConfig?.cookiesBrowser),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getState(now = Date.now()): StateSyncPayload {
    // Refresh circuit expiry state lazily
    this.refreshCircuitExpiry(now);
    return {
      currentSong: this.currentSong ? { ...this.currentSong } : null,
      queue: this.queue.map((item) => ({ ...item })),
      config: { ...this.config },
      health: { ...this.health },
    };
  }

  getCurrentSong(): QueueItem | null {
    return this.currentSong ? { ...this.currentSong } : null;
  }

  getQueue(): QueueItem[] {
    return this.queue.map((item) => ({ ...item }));
  }

  getConfig(): SystemConfig {
    return { ...this.config };
  }

  getHealth(now = Date.now()): ProviderHealth {
    this.refreshCircuitExpiry(now);
    return { ...this.health };
  }

  getAllActiveVideoIds(): Set<string> {
    const ids = new Set<string>();
    if (this.currentSong) ids.add(this.currentSong.videoId);
    for (const item of this.queue) {
      ids.add(item.videoId);
    }
    return ids;
  }

  getPrefetchWindow(): QueueItem[] {
    const window: QueueItem[] = [];
    if (this.currentSong) window.push({ ...this.currentSong });
    if (this.queue[0]) window.push({ ...this.queue[0] });
    if (this.queue[1]) window.push({ ...this.queue[1] });
    return window;
  }

  addSong(
    song: SearchResult,
    priority = false,
    now = Date.now(),
  ): AddSongResult {
    if (!song || !isValidVideoId(song.videoId)) {
      return { added: false, reason: 'invalid_video_id' };
    }

    // Dedupe rapid additions of the same videoId within 3s regardless of priority toggle
    if (
      this.lastAdded &&
      this.lastAdded.videoId === song.videoId &&
      now - this.lastAdded.at < DEDUPE_WINDOW_MS
    ) {
      const existsInActive =
        this.currentSong?.videoId === song.videoId ||
        this.queue.some((q) => q.videoId === song.videoId);
      if (existsInActive) {
        return { added: false, reason: 'duplicate' };
      }
    }

    if (this.currentSong && this.queue.length >= MAX_QUEUE_LENGTH) {
      return { added: false, reason: 'queue_full' };
    }

    const item: QueueItem = {
      videoId: song.videoId,
      title:
        stripControlChars(song.title, 200) || `YouTube Video (${song.videoId})`,
      author: stripControlChars(song.author, 120) || 'Unknown',
      duration: stripControlChars(song.duration, 32) || '--:--',
      thumbnail: sanitizeThumbnailUrl(song.thumbnail, song.videoId),
      isDirect: Boolean(song.isDirect),
      uid: crypto.randomUUID(),
      status: 'pending',
      playbackMode: 'local',
    };

    if (!this.currentSong) {
      this.currentSong = item;
    } else if (priority) {
      this.queue.unshift(item);
    } else {
      this.queue.push(item);
    }

    this.lastAdded = { videoId: song.videoId, at: now };
    this.emitChange();
    return { added: true, item: { ...item } };
  }

  removeSong(uid: string): boolean {
    if (!uid) return false;
    if (this.currentSong?.uid === uid) {
      this.currentSong = this.queue.shift() ?? null;
      this.emitChange();
      return true;
    }
    const idx = this.queue.findIndex((item) => item.uid === uid);
    if (idx === -1) return false;
    this.queue.splice(idx, 1);
    this.emitChange();
    return true;
  }

  reorderQueue(fromIndex: number, toIndex: number): boolean {
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= this.queue.length ||
      toIndex >= this.queue.length ||
      fromIndex === toIndex
    ) {
      return false;
    }
    const [moved] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, moved);
    this.emitChange();
    return true;
  }

  skipCurrent(): QueueItem | null {
    if (!this.currentSong) return null;
    this.currentSong = this.queue.shift() ?? null;
    this.emitChange();
    return this.currentSong ? { ...this.currentSong } : null;
  }

  stopCurrent(): boolean {
    if (!this.currentSong) return false;
    this.currentSong = null;
    this.emitChange();
    return true;
  }

  clearQueue(): number {
    const count = this.queue.length;
    if (count === 0) return 0;
    this.queue = [];
    this.emitChange();
    return count;
  }

  onTvEnded(uid: string): boolean {
    if (!uid || !this.currentSong || this.currentSong.uid !== uid) {
      return false;
    }
    this.currentSong = this.queue.shift() ?? null;
    this.emitChange();
    return true;
  }

  onTvError(
    uid: string,
    mode: PlaybackMode,
    code?: number,
    message?: string,
  ): boolean {
    if (!uid || !this.currentSong || this.currentSong.uid !== uid) {
      return false;
    }

    let reason = stripControlChars(message, 200);
    if (!reason) {
      if (mode === 'iframe') {
        if (code === 101 || code === 150 || code === 153) {
          reason = `YouTube ไม่อนุญาตให้เล่นแบบฝัง (Error ${code})`;
        } else if (code === 100) {
          reason = 'ไม่พบวิดีโอหรือถูกลบ (Error 100)';
        } else if (code === 2) {
          reason = 'รหัสวิดีโอไม่ถูกต้อง (Error 2)';
        } else if (code === 5) {
          reason = 'HTML5 Player ขัดข้อง (Error 5)';
        } else {
          reason = `YouTube IFrame Error${code !== undefined ? ` (${code})` : ''}`;
        }
      } else {
        reason = 'ไฟล์วิดีโอ Local เล่นไม่ได้';
      }
    }

    this.currentSong = {
      ...this.currentSong,
      status: 'error',
      errorReason: reason,
    };
    this.emitChange();
    return true;
  }

  updateStatusByVideoId(
    videoId: string,
    status: DownloadStatus,
    playbackMode: PlaybackMode,
    errorReason?: string,
  ): boolean {
    let changed = false;

    const applyUpdate = (item: QueueItem): QueueItem => {
      // Never overwrite an active error state from a background download of a duplicate videoId
      if (item.status === 'error' && status !== 'error') {
        return item;
      }
      if (
        item.videoId === videoId &&
        (item.status !== status ||
          item.playbackMode !== playbackMode ||
          item.errorReason !== errorReason)
      ) {
        changed = true;
        return {
          ...item,
          status,
          playbackMode,
          errorReason,
        };
      }
      return item;
    };

    if (this.currentSong) {
      this.currentSong = applyUpdate(this.currentSong);
    }
    this.queue = this.queue.map(applyUpdate);

    if (changed) {
      this.emitChange();
    }
    return changed;
  }

  updateItemStatusByUid(
    uid: string,
    status: DownloadStatus,
    playbackMode: PlaybackMode,
    errorReason?: string,
  ): boolean {
    let changed = false;
    if (this.currentSong?.uid === uid) {
      this.currentSong = {
        ...this.currentSong,
        status,
        playbackMode,
        errorReason,
      };
      changed = true;
    } else {
      const idx = this.queue.findIndex((i) => i.uid === uid);
      if (idx !== -1) {
        this.queue[idx] = {
          ...this.queue[idx],
          status,
          playbackMode,
          errorReason,
        };
        changed = true;
      }
    }
    if (changed) this.emitChange();
    return changed;
  }

  setLastSearchProvider(provider: SearchProvider): void {
    if (this.health.lastSearchProvider !== provider) {
      this.health.lastSearchProvider = provider;
      this.emitChange();
    }
  }

  recordDownloadSuccess(): void {
    const changed =
      this.health.ytDlpFailures !== 0 || this.health.circuitOpenUntil !== null;
    this.health.ytDlpFailures = 0;
    this.health.circuitOpenUntil = null;
    if (changed) this.emitChange();
  }

  recordDownloadFailure(now = Date.now()): void {
    this.refreshCircuitExpiry(now);
    this.health.ytDlpFailures += 1;
    if (this.health.ytDlpFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.health.circuitOpenUntil = now + CIRCUIT_OPEN_DURATION_MS;
    }
    this.emitChange();
  }

  isCircuitOpen(now = Date.now()): boolean {
    this.refreshCircuitExpiry(now);
    return (
      this.health.circuitOpenUntil !== null &&
      now < this.health.circuitOpenUntil
    );
  }

  resetCircuit(): void {
    const changed =
      this.health.ytDlpFailures !== 0 || this.health.circuitOpenUntil !== null;
    this.health.ytDlpFailures = 0;
    this.health.circuitOpenUntil = null;
    if (changed) this.emitChange();
  }

  updateConfig(patch: ConfigUpdatePayload): void {
    let changed = false;

    if (
      typeof patch.forceIframeMode === 'boolean' &&
      patch.forceIframeMode !== this.config.forceIframeMode
    ) {
      this.config.forceIframeMode = patch.forceIframeMode;
      changed = true;

      if (patch.forceIframeMode) {
        // Immediately switch active/pending items to iframe fallback
        if (this.currentSong && this.currentSong.status !== 'error') {
          this.currentSong = {
            ...this.currentSong,
            status: 'fallback_iframe',
            playbackMode: 'iframe',
          };
        }
        this.queue = this.queue.map((item) =>
          item.status === 'pending' || item.status === 'downloading'
            ? { ...item, status: 'fallback_iframe', playbackMode: 'iframe' }
            : item,
        );
      } else {
        // Reset fallback_iframe items back to pending so downloadService re-evaluates cache/download
        if (
          this.currentSong &&
          this.currentSong.status === 'fallback_iframe'
        ) {
          this.currentSong = {
            ...this.currentSong,
            status: 'pending',
            playbackMode: 'local',
          };
        }
        this.queue = this.queue.map((item) =>
          item.status === 'fallback_iframe'
            ? { ...item, status: 'pending', playbackMode: 'local' }
            : item,
        );
      }
    }

    if (patch.cookiesBrowser !== undefined) {
      const sanitized = sanitizeCookiesBrowser(patch.cookiesBrowser);
      if (sanitized !== this.config.cookiesBrowser) {
        this.config.cookiesBrowser = sanitized;
        changed = true;
      }
    }

    if (patch.resetCircuit) {
      this.health.ytDlpFailures = 0;
      this.health.circuitOpenUntil = null;
      changed = true;
    }

    if (changed) {
      this.emitChange();
    }
  }

  private refreshCircuitExpiry(now: number): void {
    if (
      this.health.circuitOpenUntil !== null &&
      now >= this.health.circuitOpenUntil
    ) {
      this.health.circuitOpenUntil = null;
      this.health.ytDlpFailures = 0;
    }
  }
}
