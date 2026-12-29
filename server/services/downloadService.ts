import { spawn, type ChildProcess } from 'node:child_process';
import type { CookiesBrowser, QueueItem } from '../types.js';
import { isValidVideoId, sanitizeCookiesBrowser } from '../utils/validation.js';
import type { CacheService } from './cacheService.js';
import type { QueueStore } from '../store/queueStore.js';

const MAX_CONCURRENCY = 2;
const DOWNLOAD_TIMEOUT_MS = 45_000;
const BOT_OR_403_PATTERN = /sign in to confirm|not a bot|http error 403/i;

interface ActiveDownload {
  videoId: string;
  proc: ChildProcess | null;
  aborted: boolean;
  killTimer?: NodeJS.Timeout;
  timeoutTimer?: NodeJS.Timeout;
}

export class DownloadService {
  private readonly cacheService: CacheService;
  private readonly store: QueueStore;
  private ytDlpSupportsEjsFlag: boolean;
  private ytDlpSupportsJsRuntimes: boolean;
  private readonly activeDownloads = new Map<string, ActiveDownload>();
  private readonly failedVideoIds = new Set<string>();
  private syncRunning = false;
  private syncPending = false;
  private shuttingDown = false;

  constructor(options: {
    cacheService: CacheService;
    store: QueueStore;
    ytDlpSupportsEjsFlag: boolean;
    ytDlpSupportsJsRuntimes?: boolean;
  }) {
    this.cacheService = options.cacheService;
    this.store = options.store;
    this.ytDlpSupportsEjsFlag = options.ytDlpSupportsEjsFlag;
    this.ytDlpSupportsJsRuntimes = Boolean(options.ytDlpSupportsJsRuntimes);
  }

  setSupportsEjsFlag(supported: boolean): void {
    this.ytDlpSupportsEjsFlag = supported;
  }

  getActiveCount(): number {
    return this.activeDownloads.size;
  }

  clearFailedCache(): void {
    this.failedVideoIds.clear();
  }

  /**
   * Synchronizes active downloads with current queue state (single-flight serialized):
   * - Kills zombie downloads for songs no longer in currentSong or queue
   * - Pre-fetches currentSong + queue[0] + queue[1] up to concurrency = 2
   */
  async syncPrefetch(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.syncRunning) {
      this.syncPending = true;
      return;
    }
    this.syncRunning = true;
    try {
      do {
        this.syncPending = false;
        await this.runSyncPrefetchPass();
      } while (this.syncPending && !this.shuttingDown);
    } finally {
      this.syncRunning = false;
    }
  }

  private async runSyncPrefetchPass(): Promise<void> {
    if (this.shuttingDown) return;

    const activeVideoIds = this.store.getAllActiveVideoIds();
    const config = this.store.getConfig();

    // 1. Abort downloads for songs removed/skipped from queue OR if Force IFrame Mode is ON
    for (const [videoId, job] of Array.from(this.activeDownloads.entries())) {
      if (!activeVideoIds.has(videoId) || config.forceIframeMode) {
        this.abortDownload(job);
      }
    }

    // 2. Process pre-fetch window: currentSong + queue[0] + queue[1]
    const windowItems = this.store.getPrefetchWindow();

    for (const item of windowItems) {
      if (!isValidVideoId(item.videoId)) continue;

      if (item.status === 'error') continue;

      // If Force IFrame Mode is active, route straight to iframe
      if (config.forceIframeMode) {
        if (
          item.status !== 'fallback_iframe' ||
          item.playbackMode !== 'iframe'
        ) {
          this.store.updateStatusByVideoId(
            item.videoId,
            'fallback_iframe',
            'iframe',
          );
        }
        continue;
      }

      // Already cached on disk? Mark ready immediately!
      const isCached = await this.cacheService.hasValidFile(item.videoId);
      if (isCached) {
        if (item.status !== 'ready' || item.playbackMode !== 'local') {
          this.store.updateStatusByVideoId(item.videoId, 'ready', 'local');
        }
        continue;
      }

      // Already fallback_iframe or previously failed in this session? Route straight to iframe
      if (
        item.status === 'fallback_iframe' ||
        this.failedVideoIds.has(item.videoId)
      ) {
        if (
          item.status !== 'fallback_iframe' ||
          item.playbackMode !== 'iframe'
        ) {
          this.store.updateStatusByVideoId(
            item.videoId,
            'fallback_iframe',
            'iframe',
          );
        }
        continue;
      }

      // Circuit breaker open? Route straight to iframe fallback
      if (this.store.isCircuitOpen()) {
        this.store.updateStatusByVideoId(
          item.videoId,
          'fallback_iframe',
          'iframe',
        );
        continue;
      }

      // Already downloading this videoId?
      if (this.activeDownloads.has(item.videoId)) {
        if (item.status !== 'downloading') {
          this.store.updateStatusByVideoId(
            item.videoId,
            'downloading',
            'local',
          );
        }
        continue;
      }

      // Respect concurrency limit = 2
      if (this.activeDownloads.size >= MAX_CONCURRENCY) {
        continue;
      }

      // Enforce disk budget (auto-evict oldest unused files if over CACHE_MAX_MB)
      const budget =
        await this.cacheService.evictOldestIfOverLimit(activeVideoIds);
      if (!budget.withinLimit) {
        console.warn(
          `[download] Cache exceeds maxSizeMB (${this.cacheService.maxSizeMB}MB) with all files active; routing ${item.videoId} to iframe`,
        );
        this.store.updateStatusByVideoId(
          item.videoId,
          'fallback_iframe',
          'iframe',
        );
        continue;
      }

      // Launch download
      void this.startDownload(item);
    }
  }

  /**
   * Public helper to download a single item directly (useful for verification / tests).
   */
  async downloadSingle(
    item: Pick<QueueItem, 'videoId' | 'title' | 'author' | 'duration' | 'thumbnail' | 'isDirect'>,
    cookiesBrowser?: CookiesBrowser,
  ): Promise<{ ok: boolean; stderr: string; usedCookies: boolean }> {
    if (!isValidVideoId(item.videoId)) {
      return { ok: false, stderr: 'Invalid videoId', usedCookies: false };
    }

    const job: ActiveDownload = {
      videoId: item.videoId,
      proc: null,
      aborted: false,
    };
    this.activeDownloads.set(item.videoId, job);

    try {
      const firstAttempt = await this.runYtDlpAttempt(job, item, '');
      if (firstAttempt.ok) {
        const registered = await this.cacheService.registerCachedVideo(item);
        if (registered) {
          return { ok: true, stderr: firstAttempt.stderr, usedCookies: false };
        }
      }

      const browser = sanitizeCookiesBrowser(
        cookiesBrowser ?? this.store.getConfig().cookiesBrowser,
      );
      if (
        !job.aborted &&
        browser &&
        BOT_OR_403_PATTERN.test(firstAttempt.stderr)
      ) {
        await this.cacheService.cleanupPartialFiles(item.videoId);
        const retryAttempt = await this.runYtDlpAttempt(job, item, browser);
        if (retryAttempt.ok) {
          const registered = await this.cacheService.registerCachedVideo(item);
          if (registered) {
            return { ok: true, stderr: retryAttempt.stderr, usedCookies: true };
          }
        }
        return { ok: false, stderr: retryAttempt.stderr, usedCookies: true };
      }

      return { ok: false, stderr: firstAttempt.stderr, usedCookies: false };
    } finally {
      this.cleanupJobTimers(job);
      this.activeDownloads.delete(item.videoId);
      if (!(await this.cacheService.hasValidFile(item.videoId))) {
        await this.cacheService.cleanupPartialFiles(item.videoId);
      }
    }
  }

  private async startDownload(item: QueueItem): Promise<void> {
    if (!isValidVideoId(item.videoId)) return;
    if (this.activeDownloads.has(item.videoId)) return;

    const job: ActiveDownload = {
      videoId: item.videoId,
      proc: null,
      aborted: false,
    };
    this.activeDownloads.set(item.videoId, job);
    this.store.updateStatusByVideoId(item.videoId, 'downloading', 'local');

    try {
      // Tier 1A: Primary yt-dlp attempt
      let result = await this.runYtDlpAttempt(job, item, '');

      // Tier 1B: Auto-retry with cookies if bot/403 detected
      const browser = this.store.getConfig().cookiesBrowser;
      if (
        !result.ok &&
        !job.aborted &&
        browser &&
        BOT_OR_403_PATTERN.test(result.stderr)
      ) {
        console.warn(
          `[download] Bot/403 detected for ${item.videoId}, retrying with --cookies-from-browser ${browser}`,
        );
        await this.cacheService.cleanupPartialFiles(item.videoId);
        result = await this.runYtDlpAttempt(job, item, browser);
      }

      if (job.aborted || this.shuttingDown) {
        await this.cacheService.cleanupPartialFiles(item.videoId);
        return;
      }

      if (result.ok && (await this.cacheService.hasValidFile(item.videoId))) {
        await this.cacheService.registerCachedVideo(item);
        this.failedVideoIds.delete(item.videoId);
        this.store.updateStatusByVideoId(item.videoId, 'ready', 'local');
        this.store.recordDownloadSuccess();
      } else {
        console.warn(
          `[download] Failed for ${item.videoId}, falling back to iframe:`,
          result.stderr.slice(0, 240),
        );
        await this.cacheService.cleanupPartialFiles(item.videoId);
        this.failedVideoIds.add(item.videoId);
        this.store.updateStatusByVideoId(
          item.videoId,
          'fallback_iframe',
          'iframe',
        );
        this.store.recordDownloadFailure();
      }
    } catch (err) {
      if (!job.aborted && !this.shuttingDown) {
        console.warn(
          `[download] Unexpected error for ${item.videoId}:`,
          (err as Error).message,
        );
        await this.cacheService.cleanupPartialFiles(item.videoId);
        this.failedVideoIds.add(item.videoId);
        this.store.updateStatusByVideoId(
          item.videoId,
          'fallback_iframe',
          'iframe',
        );
        this.store.recordDownloadFailure();
      }
    } finally {
      this.cleanupJobTimers(job);
      this.activeDownloads.delete(item.videoId);
      if (!this.shuttingDown) {
        void this.syncPrefetch();
      }
    }
  }

  private runYtDlpAttempt(
    job: ActiveDownload,
    item: Pick<QueueItem, 'videoId' | 'isDirect'>,
    cookiesBrowser: CookiesBrowser,
  ): Promise<{ ok: boolean; stderr: string }> {
    return new Promise((resolve) => {
      if (job.aborted || this.shuttingDown) {
        resolve({ ok: false, stderr: 'Aborted' });
        return;
      }

      const outputPath = this.cacheService.getVideoFilePath(item.videoId);
      const maxDuration = item.isDirect ? 1800 : 900;

      const args: string[] = [
        '--no-playlist',
        '--max-filesize',
        '250M',
        '--match-filter',
        `!is_live & duration < ${maxDuration}`,
        '-f',
        'bv*[height<=720][vcodec^=avc]+ba[ext=m4a]/b[height<=720][ext=mp4]/b[ext=mp4]/b',
        '--merge-output-format',
        'mp4',
      ];

      if (this.ytDlpSupportsJsRuntimes) {
        args.push('--js-runtimes', 'node');
      }

      if (this.ytDlpSupportsEjsFlag) {
        args.push('--remote-components', 'ejs:github');
      }

      const safeBrowser = sanitizeCookiesBrowser(cookiesBrowser);
      if (safeBrowser) {
        args.push('--cookies-from-browser', safeBrowser);
      }

      args.push(
        '-o',
        outputPath,
        '--',
        `https://www.youtube.com/watch?v=${item.videoId}`,
      );

      const proc = spawn('yt-dlp', args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      job.proc = proc;

      let stderr = '';
      let settled = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.cleanupJobTimers(job);
        job.proc = null;
        resolve({ ok, stderr });
      };

      job.timeoutTimer = setTimeout(() => {
        if (!settled) {
          stderr += `\nDownload timed out after ${DOWNLOAD_TIMEOUT_MS}ms`;
          this.killProcess(job);
          finish(false);
        }
      }, DOWNLOAD_TIMEOUT_MS);

      proc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 8192) {
          stderr = stderr.slice(-4096);
        }
      });

      proc.on('error', (err) => {
        stderr += `\n${err.message}`;
        finish(false);
      });

      proc.on('close', (code) => {
        finish(!job.aborted && code === 0);
      });
    });
  }

  private abortDownload(job: ActiveDownload): void {
    if (job.aborted) return;
    job.aborted = true;
    this.killProcess(job);
    void this.cacheService.cleanupPartialFiles(job.videoId);
  }

  private killProcess(job: ActiveDownload): void {
    const proc = job.proc;
    if (!proc || proc.killed) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    job.killTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null && !proc.killed) {
          proc.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }, 2000);
  }

  private cleanupJobTimers(job: ActiveDownload): void {
    if (job.timeoutTimer) {
      clearTimeout(job.timeoutTimer);
      job.timeoutTimer = undefined;
    }
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = undefined;
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const jobs = Array.from(this.activeDownloads.values());
    for (const job of jobs) {
      this.abortDownload(job);
    }
    // Wait briefly for cleanup
    await Promise.all(
      jobs.map((job) => this.cacheService.cleanupPartialFiles(job.videoId)),
    );
    this.activeDownloads.clear();
  }
}
