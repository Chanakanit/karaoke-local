import fs from 'node:fs/promises';
import path from 'node:path';
import type { CachedItem, SearchResult } from '../types.js';
import {
  isValidVideoId,
  sanitizeThumbnailUrl,
  stripControlChars,
} from '../utils/validation.js';

export class CacheService {
  readonly cacheDir: string;
  readonly indexPath: string;
  readonly maxSizeMB: number;
  private items = new Map<string, CachedItem>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(cacheDir: string, maxSizeMB = 1000) {
    this.cacheDir = path.resolve(cacheDir);
    this.indexPath = path.join(this.cacheDir, 'index.json');
    this.maxSizeMB = maxSizeMB;
  }

  getVideoFilePath(videoId: string): string {
    if (!isValidVideoId(videoId)) {
      throw new Error(`Invalid videoId: ${videoId}`);
    }
    const resolved = path.resolve(this.cacheDir, `${videoId}.mp4`);
    if (!resolved.startsWith(this.cacheDir + path.sep)) {
      throw new Error('Path traversal blocked');
    }
    return resolved;
  }

  /**
   * Startup hygiene:
   * - Ensure cache/ exists
   * - If clearAllOnStart is true, wipe any leftover cached videos from a prior crash/session
   * - Otherwise delete .part, .ytdl, .tmp, and 0-byte .mp4 files and sync index.json with disk
   */
  async init(options?: { clearAllOnStart?: boolean }): Promise<void> {
    await fs.mkdir(this.cacheDir, { recursive: true });

    if (options?.clearAllOnStart) {
      await this.clearAll();
      return;
    }

    // Load existing index if available (defensive schema sanitization)
    const existingMeta = new Map<string, CachedItem>();
    try {
      const raw = await fs.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (
            entry &&
            typeof entry === 'object' &&
            isValidVideoId((entry as Record<string, unknown>).videoId)
          ) {
            const rawObj = entry as Record<string, unknown>;
            const videoId = rawObj.videoId as string;
            existingMeta.set(videoId, {
              videoId,
              title:
                stripControlChars(rawObj.title, 200) ||
                `Cached Song (${videoId})`,
              author: stripControlChars(rawObj.author, 120) || 'Offline Cache',
              duration: stripControlChars(rawObj.duration, 32) || '--:--',
              thumbnail: sanitizeThumbnailUrl(rawObj.thumbnail, videoId),
              sizeBytes:
                typeof rawObj.sizeBytes === 'number' &&
                Number.isFinite(rawObj.sizeBytes) &&
                rawObj.sizeBytes > 0
                  ? rawObj.sizeBytes
                  : 0,
              cachedAt:
                typeof rawObj.cachedAt === 'number' &&
                Number.isFinite(rawObj.cachedAt) &&
                rawObj.cachedAt > 0
                  ? rawObj.cachedAt
                  : Date.now(),
            });
          }
        }
      }
    } catch {
      // Missing or corrupt index.json — will rebuild from disk
    }

    const entries = await fs.readdir(this.cacheDir, { withFileTypes: true });
    const validDiskFiles = new Map<string, { sizeBytes: number; mtimeMs: number }>();

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(this.cacheDir, entry.name);

      if (entry.name === 'index.json') continue;

      // Remove partial/temp artifacts
      if (
        entry.name.endsWith('.part') ||
        entry.name.endsWith('.ytdl') ||
        entry.name.endsWith('.tmp') ||
        entry.name.endsWith('.temp')
      ) {
        await fs.unlink(fullPath).catch(() => {});
        continue;
      }

      const mp4Match = /^([a-zA-Z0-9_-]{11})\.mp4$/.exec(entry.name);
      if (mp4Match) {
        const videoId = mp4Match[1];
        try {
          const stat = await fs.lstat(fullPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            continue;
          }
          if (stat.size <= 0) {
            await fs.unlink(fullPath).catch(() => {});
          } else {
            validDiskFiles.set(videoId, {
              sizeBytes: stat.size,
              mtimeMs: stat.mtimeMs,
            });
          }
        } catch {
          // ignore race
        }
      }
    }

    this.items.clear();
    for (const [videoId, fileInfo] of validDiskFiles.entries()) {
      const meta = existingMeta.get(videoId);
      if (meta) {
        this.items.set(videoId, {
          ...meta,
          sizeBytes: fileInfo.sizeBytes,
        });
      } else {
        this.items.set(videoId, {
          videoId,
          title: `Cached Song (${videoId})`,
          author: 'Offline Cache',
          duration: '--:--',
          thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          sizeBytes: fileInfo.sizeBytes,
          cachedAt: Math.floor(fileInfo.mtimeMs),
        });
      }
    }

    await this.persistIndex();
  }

  async hasValidFile(videoId: string): Promise<boolean> {
    if (!isValidVideoId(videoId)) return false;
    try {
      const stat = await fs.lstat(this.getVideoFilePath(videoId));
      return !stat.isSymbolicLink() && stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  }

  async registerCachedVideo(song: SearchResult): Promise<CachedItem | null> {
    if (!isValidVideoId(song.videoId)) return null;
    const filePath = this.getVideoFilePath(song.videoId);
    try {
      const stat = await fs.lstat(filePath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return null;

      const item: CachedItem = {
        videoId: song.videoId,
        title:
          stripControlChars(song.title, 200) ||
          `YouTube Video (${song.videoId})`,
        author: stripControlChars(song.author, 120) || 'Unknown',
        duration: stripControlChars(song.duration, 32) || '--:--',
        thumbnail: sanitizeThumbnailUrl(song.thumbnail, song.videoId),
        sizeBytes: stat.size,
        cachedAt: Date.now(),
      };
      this.items.set(song.videoId, item);
      await this.persistIndex();
      return item;
    } catch {
      return null;
    }
  }

  async cleanupPartialFiles(videoId: string): Promise<void> {
    if (!isValidVideoId(videoId)) return;
    try {
      const entries = await fs.readdir(this.cacheDir);
      await Promise.all(
        entries
          .filter(
            (name) =>
              name.startsWith(videoId) &&
              (name.endsWith('.part') ||
                name.endsWith('.ytdl') ||
                name.endsWith('.temp') ||
                name.endsWith('.tmp')),
          )
          .map((name) =>
            fs.unlink(path.join(this.cacheDir, name)).catch(() => {}),
          ),
      );

      // Also remove 0-byte mp4 if left behind
      const mp4Path = this.getVideoFilePath(videoId);
      try {
        const stat = await fs.stat(mp4Path);
        if (stat.size <= 0) {
          await fs.unlink(mp4Path).catch(() => {});
        }
      } catch {
        // file does not exist
      }
    } catch {
      // ignore
    }
  }

  getStats(): {
    totalSizeMB: number;
    maxSizeMB: number;
    items: CachedItem[];
  } {
    const items = Array.from(this.items.values()).sort(
      (a, b) => b.cachedAt - a.cachedAt,
    );
    const totalBytes = items.reduce((acc, item) => acc + item.sizeBytes, 0);
    const totalSizeMB = Math.round((totalBytes / (1024 * 1024)) * 100) / 100;
    return {
      totalSizeMB,
      maxSizeMB: this.maxSizeMB,
      items,
    };
  }

  searchOffline(query: string): SearchResult[] {
    const q = query.trim().toLowerCase();
    const all = Array.from(this.items.values()).sort(
      (a, b) => b.cachedAt - a.cachedAt,
    );
    const filtered = q
      ? all.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            item.author.toLowerCase().includes(q) ||
            item.videoId.toLowerCase().includes(q),
        )
      : all;

    return filtered.slice(0, 12).map((item) => ({
      videoId: item.videoId,
      title: item.title,
      author: item.author,
      duration: item.duration,
      thumbnail: item.thumbnail,
    }));
  }

  async purgeUnused(
    protectedVideoIds: Set<string>,
  ): Promise<{ deletedCount: number; freedMB: number }> {
    let deletedCount = 0;
    let freedBytes = 0;

    for (const [videoId, item] of Array.from(this.items.entries())) {
      if (protectedVideoIds.has(videoId)) continue;
      const filePath = this.getVideoFilePath(videoId);
      try {
        await fs.unlink(filePath);
        freedBytes += item.sizeBytes;
        deletedCount += 1;
        this.items.delete(videoId);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          this.items.delete(videoId);
        }
      }
    }

    if (deletedCount > 0) {
      await this.persistIndex();
    }

    return {
      deletedCount,
      freedMB: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
    };
  }

  /**
   * LRU disk budget enforcement: evicts oldest unqueued files until totalSizeMB <= maxSizeMB.
   */
  async evictOldestIfOverLimit(
    protectedVideoIds: Set<string>,
  ): Promise<{ deletedCount: number; freedMB: number; withinLimit: boolean }> {
    const maxBytes = this.maxSizeMB * 1024 * 1024;
    let totalBytes = Array.from(this.items.values()).reduce(
      (acc, i) => acc + i.sizeBytes,
      0,
    );

    if (totalBytes <= maxBytes) {
      return { deletedCount: 0, freedMB: 0, withinLimit: true };
    }

    const candidates = Array.from(this.items.values())
      .filter((item) => !protectedVideoIds.has(item.videoId))
      .sort((a, b) => a.cachedAt - b.cachedAt);

    let deletedCount = 0;
    let freedBytes = 0;

    for (const item of candidates) {
      if (totalBytes <= maxBytes) break;
      const filePath = this.getVideoFilePath(item.videoId);
      try {
        await fs.unlink(filePath);
        totalBytes -= item.sizeBytes;
        freedBytes += item.sizeBytes;
        deletedCount += 1;
        this.items.delete(item.videoId);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          totalBytes -= item.sizeBytes;
          this.items.delete(item.videoId);
        }
      }
    }

    if (deletedCount > 0) {
      await this.persistIndex();
    }

    return {
      deletedCount,
      freedMB: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
      withinLimit: totalBytes <= maxBytes,
    };
  }

  async clearAll(): Promise<{ deletedCount: number; freedMB: number }> {
    let deletedCount = 0;
    let freedBytes = 0;

    try {
      const entries = await fs.readdir(this.cacheDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === 'index.json') continue;
        const fullPath = path.join(this.cacheDir, entry.name);
        try {
          const stat = await fs.lstat(fullPath);
          if (stat.isFile() || stat.isSymbolicLink()) {
            if (entry.name.endsWith('.mp4')) {
              deletedCount += 1;
              freedBytes += stat.size;
            }
            await fs.unlink(fullPath);
          }
        } catch {
          // ignore race
        }
      }
    } catch {
      // directory may not exist yet
    }

    this.items.clear();
    await this.persistIndex();

    return {
      deletedCount,
      freedMB: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
    };
  }

  async deleteVideo(videoId: string): Promise<boolean> {
    if (!isValidVideoId(videoId)) return false;
    const filePath = this.getVideoFilePath(videoId);
    let deleted = false;
    try {
      await fs.unlink(filePath);
      deleted = true;
    } catch {
      // ignore
    }
    if (this.items.delete(videoId)) {
      await this.persistIndex();
      deleted = true;
    }
    return deleted;
  }

  private persistIndex(): Promise<void> {
    this.writeQueue = this.writeQueue.then(async () => {
      const tmpPath = `${this.indexPath}.tmp`;
      const data = JSON.stringify(Array.from(this.items.values()), null, 2);
      await fs.mkdir(this.cacheDir, { recursive: true });
      await fs.writeFile(tmpPath, data, 'utf8');
      await fs.rename(tmpPath, this.indexPath);
    });
    return this.writeQueue;
  }
}
