import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  sanitizeFiniteNumber,
  sanitizeThumbnailUrl,
  stripControlChars,
} from '../utils/validation.js';
import { MAX_QUEUE_LENGTH, QueueStore } from '../store/queueStore.js';
import { CacheService } from '../services/cacheService.js';
import { SearchService } from '../services/searchService.js';
import type { SearchResult } from '../types.js';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-sec-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const makeSong = (id: string, overrides?: Partial<SearchResult>): SearchResult => ({
  videoId: id,
  title: `Song ${id}`,
  author: 'Artist',
  duration: '3:30',
  thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  ...overrides,
});

describe('Security & Business Logic Hardening', () => {
  it('blocks DNS rebinding hosts and non-local origins', () => {
    const ports = [3000, 5173];

    expect(isAllowedLocalHost('127.0.0.1:3000', ports)).toBe(true);
    expect(isAllowedLocalHost('localhost:3000', ports)).toBe(true);
    expect(isAllowedLocalHost('127.0.0.1:5173', ports)).toBe(true);
    expect(isAllowedLocalHost('evil.example.com:3000', ports)).toBe(false);
    expect(isAllowedLocalHost('127.0.0.1.evil.com:3000', ports)).toBe(false);
    expect(isAllowedLocalHost('127.0.0.1:9999', ports)).toBe(false);
    expect(isAllowedLocalHost(undefined, ports)).toBe(false);

    expect(isAllowedLocalOrigin('http://127.0.0.1:3000', ports)).toBe(true);
    expect(isAllowedLocalOrigin('http://localhost:5173', ports)).toBe(true);
    expect(isAllowedLocalOrigin('https://evil.example.com', ports)).toBe(false);
    expect(isAllowedLocalOrigin('http://192.168.1.50:3000', ports)).toBe(false);
    expect(isAllowedLocalOrigin('null', ports)).toBe(false);
  });

  it('sanitizes thumbnail URLs to trusted HTTPS YouTube hosts only', () => {
    const id = 'dQw4w9WgXcQ';
    const fallback = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

    expect(
      sanitizeThumbnailUrl(`https://i.ytimg.com/vi_webp/${id}/maxresdefault.webp`, id),
    ).toBe(`https://i.ytimg.com/vi_webp/${id}/maxresdefault.webp`);
    expect(sanitizeThumbnailUrl('javascript:alert(1)', id)).toBe(fallback);
    expect(sanitizeThumbnailUrl('data:image/svg+xml,<svg/>', id)).toBe(fallback);
    expect(sanitizeThumbnailUrl('http://192.168.1.1/track.png', id)).toBe(fallback);
    expect(sanitizeThumbnailUrl('https://evil.example/img.jpg', id)).toBe(fallback);
  });

  it('strips control characters and validates finite numeric bounds', () => {
    expect(stripControlChars('hello\r\n\0world\x1b', 50)).toBe('hello   world');
    expect(sanitizeFiniteNumber(50, 0, 100)).toBe(50);
    expect(sanitizeFiniteNumber(150, 0, 100)).toBe(100);
    expect(sanitizeFiniteNumber(-10, 0, 100)).toBe(0);
    expect(sanitizeFiniteNumber(Number.NaN, 0, 100)).toBeUndefined();
    expect(sanitizeFiniteNumber(Number.POSITIVE_INFINITY, 0, 100)).toBeUndefined();
    expect(sanitizeFiniteNumber('50', 0, 100)).toBeUndefined();
  });

  it('prevents priority-toggle dedupe bypass, queue overflow, and error status overwrite', () => {
    const store = new QueueStore();
    const t0 = 50_000;

    store.addSong(makeSong('aaaaaaaaaaa'), false, t0);
    store.addSong(makeSong('bbbbbbbbbbb'), false, t0 + 100);
    store.addSong(makeSong('ccccccccccc'), false, t0 + 200);

    // Rapid alternating priority=true on same videoId within 3s must be deduped
    const dupRes = store.addSong(makeSong('ccccccccccc'), true, t0 + 500);
    expect(dupRes.added).toBe(false);
    expect(dupRes.reason).toBe('duplicate');

    // Error status on currentSong must NOT be overwritten by background status update for same videoId
    const current = store.getCurrentSong()!;
    store.onTvError(current.uid, 'iframe', 150, 'x'.repeat(500));
    expect(store.getCurrentSong()?.status).toBe('error');
    expect(store.getCurrentSong()?.errorReason?.length).toBeLessThanOrEqual(200);

    store.updateStatusByVideoId(current.videoId, 'ready', 'local');
    expect(store.getCurrentSong()?.status).toBe('error');

    // Queue length cap enforcement
    const cappedStore = new QueueStore();
    cappedStore.addSong(makeSong('00000000000'), false, 1000);
    for (let i = 0; i < MAX_QUEUE_LENGTH; i++) {
      const id = String(i + 1).padStart(11, 'a');
      expect(cappedStore.addSong(makeSong(id), false, 5000 + i * 4000).added).toBe(true);
    }
    const overflow = cappedStore.addSong(makeSong('zzzzzzzzzzz'), false, 9_999_999);
    expect(overflow.added).toBe(false);
    expect(overflow.reason).toBe('queue_full');
  });

  it('blocks symlinks in cache/, sanitizes corrupt index.json, and enforces LRU eviction', async () => {
    const dir = await createTempDir();
    const outsideFile = path.join(os.tmpdir(), `karaoke-outside-${Date.now()}.txt`);
    await fs.writeFile(outsideFile, 'secret-outside-file');

    try {
      // Create a symlink masquerading as a valid 11-char mp4 inside cache/
      await fs.symlink(outsideFile, path.join(dir, 'dQw4w9WgXcQ.mp4'));
      // Write a malformed index.json with non-string fields and malicious thumbnail
      await fs.writeFile(
        path.join(dir, 'index.json'),
        JSON.stringify([
          {
            videoId: 'aaaaaaaaaaa',
            title: 12345,
            author: null,
            duration: '3:00',
            thumbnail: 'javascript:alert(1)',
            sizeBytes: 100,
            cachedAt: 1000,
          },
        ]),
      );
      await fs.writeFile(path.join(dir, 'aaaaaaaaaaa.mp4'), Buffer.alloc(600 * 1024));
      await fs.writeFile(path.join(dir, 'bbbbbbbbbbb.mp4'), Buffer.alloc(600 * 1024));

      // Max 1 MB cache -> 2 x 600KB = 1.2MB exceeds cap
      const cache = new CacheService(dir, 1);
      await cache.init();

      // Symlink MUST be rejected
      expect(await cache.hasValidFile('dQw4w9WgXcQ')).toBe(false);

      // Corrupt metadata sanitized safely without throwing in searchOffline
      expect(() => cache.searchOffline('cached')).not.toThrow();
      const itemA = cache.getStats().items.find((i) => i.videoId === 'aaaaaaaaaaa');
      expect(itemA?.thumbnail).toBe('https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg');

      // Evict oldest unprotected file while protecting bbbbbbbbbbb
      const evicted = await cache.evictOldestIfOverLimit(new Set(['bbbbbbbbbbb']));
      expect(evicted.deletedCount).toBe(1);
      expect(evicted.withinLimit).toBe(true);
      expect(await cache.hasValidFile('aaaaaaaaaaa')).toBe(false);
      expect(await cache.hasValidFile('bbbbbbbbbbb')).toBe(true);
    } finally {
      await fs.unlink(outsideFile).catch(() => {});
    }
  });

  it('tracks server-verified Direct URLs in SearchService', async () => {
    const service = new SearchService({
      providers: {
        getDirectMetadata: vi.fn().mockResolvedValue(makeSong('dQw4w9WgXcQ')),
      },
    });

    expect(service.isVerifiedDirect('dQw4w9WgXcQ')).toBe(false);
    await service.search('https://youtu.be/dQw4w9WgXcQ');
    expect(service.isVerifiedDirect('dQw4w9WgXcQ')).toBe(true);
    expect(service.isVerifiedDirect('aaaaaaaaaaa')).toBe(false);
  });
});
