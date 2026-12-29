import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CacheService } from '../services/cacheService.js';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-cache-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('CacheService startup hygiene, atomic index, and safe purge', () => {
  it('cleans .part, .ytdl, and 0-byte .mp4 files on init while preserving valid files', async () => {
    const dir = await createTempDir();
    await fs.writeFile(path.join(dir, 'dQw4w9WgXcQ.mp4'), Buffer.from('fake-mp4-data'));
    await fs.writeFile(path.join(dir, 'aaaaaaaaaaa.mp4'), Buffer.alloc(0));
    await fs.writeFile(path.join(dir, 'bbbbbbbbbbb.mp4.part'), Buffer.from('partial'));
    await fs.writeFile(path.join(dir, 'ccccccccccc.mp4.ytdl'), Buffer.from('ytdl'));

    const cache = new CacheService(dir, 5000);
    await cache.init();

    const files = await fs.readdir(dir);
    expect(files).toContain('dQw4w9WgXcQ.mp4');
    expect(files).toContain('index.json');
    expect(files).not.toContain('aaaaaaaaaaa.mp4');
    expect(files).not.toContain('bbbbbbbbbbb.mp4.part');
    expect(files).not.toContain('ccccccccccc.mp4.ytdl');

    expect(await cache.hasValidFile('dQw4w9WgXcQ')).toBe(true);
    expect(await cache.hasValidFile('aaaaaaaaaaa')).toBe(false);
  });

  it('protects active/queued videoIds during purgeUnused', async () => {
    const dir = await createTempDir();
    const cache = new CacheService(dir, 5000);
    await cache.init();

    await fs.writeFile(path.join(dir, 'aaaaaaaaaaa.mp4'), Buffer.alloc(1024));
    await fs.writeFile(path.join(dir, 'bbbbbbbbbbb.mp4'), Buffer.alloc(2048));
    await cache.registerCachedVideo({
      videoId: 'aaaaaaaaaaa',
      title: 'Protected Song',
      author: 'Artist A',
      duration: '3:00',
      thumbnail: '',
    });
    await cache.registerCachedVideo({
      videoId: 'bbbbbbbbbbb',
      title: 'Unused Song',
      author: 'Artist B',
      duration: '3:30',
      thumbnail: '',
    });

    const result = await cache.purgeUnused(new Set(['aaaaaaaaaaa']));
    expect(result.deletedCount).toBe(1);
    expect(await cache.hasValidFile('aaaaaaaaaaa')).toBe(true);
    expect(await cache.hasValidFile('bbbbbbbbbbb')).toBe(false);
  });

  it('wipes all cached files on clearAll and when init runs with clearAllOnStart', async () => {
    const dir = await createTempDir();
    await fs.writeFile(path.join(dir, 'aaaaaaaaaaa.mp4'), Buffer.alloc(4096));
    await fs.writeFile(path.join(dir, 'bbbbbbbbbbb.mp4'), Buffer.alloc(2048));
    await fs.writeFile(path.join(dir, 'ccccccccccc.mp4.part'), Buffer.from('part'));

    const cache = new CacheService(dir, 1000);
    await cache.init({ clearAllOnStart: true });

    const files = await fs.readdir(dir);
    expect(files).toEqual(['index.json']);
    expect(cache.getStats().items).toHaveLength(0);
    expect(cache.getStats().totalSizeMB).toBe(0);
  });
});
