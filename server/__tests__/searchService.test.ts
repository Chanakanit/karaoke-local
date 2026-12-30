import { describe, expect, it, vi } from 'vitest';
import { SearchService } from '../services/searchService.js';
import type { SearchResult } from '../types.js';

const sampleSong = (id: string, title = 'Sample Song'): SearchResult => ({
  videoId: id,
  title,
  author: 'Artist',
  duration: '3:45',
  thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
});

describe('SearchService 4-tier failover chain', () => {
  it('handles Direct YouTube URL first and skips karaoke suffix', async () => {
    const tier1 = vi.fn().mockResolvedValue([]);
    const directMeta = vi.fn().mockResolvedValue(sampleSong('dQw4w9WgXcQ', 'Rick'));

    const service = new SearchService({
      providers: {
        getDirectMetadata: directMeta,
        searchYoutubei: tier1,
      },
    });

    const res = await service.search('https://youtu.be/dQw4w9WgXcQ', true);
    expect(res.provider).toBe('direct');
    expect(res.results).toHaveLength(1);
    expect(res.results[0].videoId).toBe('dQw4w9WgXcQ');
    expect(res.results[0].isDirect).toBe(true);
    expect(tier1).not.toHaveBeenCalled();
  });

  it('falls back to fallback title when Direct URL metadata fetch fails', async () => {
    const service = new SearchService({
      providers: {
        getDirectMetadata: vi.fn().mockRejectedValue(new Error('network error')),
      },
    });

    const res = await service.search('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(res.provider).toBe('direct');
    expect(res.results[0].title).toBe('YouTube Video (dQw4w9WgXcQ)');
    expect(res.results[0].isDirect).toBe(true);
  });

  it('falls back from Tier 1 -> Tier 2 -> Tier 3 -> Tier 4 (Offline Cache)', async () => {
    const t1 = vi.fn().mockRejectedValue(new Error('tier1 failed'));
    const t2 = vi.fn().mockResolvedValue([]);
    const t3 = vi.fn().mockResolvedValue([sampleSong('12345678901', 'From yt-dlp')]);
    const t4 = vi.fn().mockReturnValue([sampleSong('aaaaaaaaaaa', 'From Cache')]);

    const service = new SearchService({
      providers: {
        searchYoutubei: t1,
        searchYtSearch: t2,
        searchYtDlp: t3,
        searchOfflineCache: t4,
      },
    });

    const res = await service.search('bodyslam', true);
    expect(t1).toHaveBeenCalledWith('bodyslam คาราโอเกะ');
    expect(t2).toHaveBeenCalledWith('bodyslam คาราโอเกะ');
    expect(t3).toHaveBeenCalledWith('bodyslam คาราโอเกะ');
    expect(res.provider).toBe('yt-dlp');
    expect(res.results[0].title).toBe('From yt-dlp');

    // Now simulate Tier 3 also failing -> Tier 4 offline cache
    t3.mockRejectedValueOnce(new Error('tier3 failed'));
    const offlineRes = await service.search('other song', true);
    expect(offlineRes.provider).toBe('cache');
    expect(offlineRes.results[0].title).toBe('From Cache');
  });

  it('enforces timeout wrapper on slow providers and fails over cleanly', async () => {
    const slowTier1 = vi.fn(
      () => new Promise<SearchResult[]>((resolve) => setTimeout(() => resolve([sampleSong('11111111111')]), 500)),
    );
    const fastTier2 = vi.fn().mockResolvedValue([sampleSong('22222222222', 'Fast Tier 2')]);

    const service = new SearchService({
      providers: {
        searchYoutubei: slowTier1,
        searchYtSearch: fastTier2,
      },
      timeouts: {
        tier1Ms: 50,
        tier2Ms: 500,
      },
    });

    const res = await service.search('timeout test', false);
    expect(res.provider).toBe('yt-search');
    expect(res.results[0].videoId).toBe('22222222222');
  });

  it('caches search results in LRU cache keyed by karaoke flag and normalized query', async () => {
    const t1 = vi.fn().mockResolvedValue([sampleSong('33333333333', 'Cached Hit')]);
    const service = new SearchService({
      providers: { searchYoutubei: t1 },
    });

    await service.search('Bodyslam', true);
    await service.search('  bodyslam  ', true);
    expect(t1).toHaveBeenCalledTimes(1);

    // Different karaoke flag -> cache miss
    await service.search('bodyslam', false);
    expect(t1).toHaveBeenCalledTimes(2);
  });

  it('returns empty array on autocomplete error or timeout without throwing', async () => {
    const service = new SearchService({
      providers: {
        suggestYoutubei: vi.fn().mockRejectedValue(new Error('offline')),
      },
      timeouts: { suggestMs: 50 },
    });

    const suggestions = await service.suggest('bodyslam');
    expect(suggestions).toEqual([]);
  });

  it('fetches related Up Next karaoke songs, prioritizes karaoke tracks over compilations, and falls back to search', async () => {
    const relFn = vi.fn().mockResolvedValue([
      {
        videoId: 'aaaaaaaaaaa',
        title: 'รวมเพลงฮิต ฟังยาว 1 ชั่วโมง',
        author: 'Compilation',
        duration: '1:02:00',
        thumbnail: 'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg',
      },
      {
        videoId: 'bbbbbbbbbbb',
        title: 'คาราโอเกะ ยาพิษ - bodyslam',
        author: 'GMM Karaoke',
        duration: '4:30',
        thumbnail: 'https://i.ytimg.com/vi/bbbbbbbbbbb/hqdefault.jpg',
      },
      {
        videoId: 'kf48uepx-74', // same as seed -> must be filtered out
        title: 'Same song',
        author: 'GMM Karaoke',
        duration: '4:00',
        thumbnail: 'https://i.ytimg.com/vi/kf48uepx-74/hqdefault.jpg',
      },
    ]);

    const service = new SearchService({
      providers: { getRelatedYoutubei: relFn },
    });

    const res = await service.getRelated('kf48uepx-74');
    expect(res.provider).toBe('youtubei');
    expect(res.results.map((r) => r.videoId)).toEqual([
      'bbbbbbbbbbb',
      'aaaaaaaaaaa',
    ]);

    // Cached on second call
    await service.getRelated('kf48uepx-74');
    expect(relFn).toHaveBeenCalledTimes(1);

    // Fallback to search when watch_next_feed fails
    const fallbackSearch = vi
      .fn()
      .mockResolvedValue([sampleSong('ccccccccccc', 'Fallback Karaoke')]);
    const fallbackService = new SearchService({
      providers: {
        getRelatedYoutubei: vi.fn().mockRejectedValue(new Error('feed failed')),
        searchYoutubei: fallbackSearch,
      },
    });

    const fb = await fallbackService.getRelated('ddddddddddd', {
      title: 'เรือเล็กควรออกจากฝั่ง',
      author: 'bodyslam',
    });
    expect(fb.provider).toBe('youtubei');
    expect(fb.results[0].videoId).toBe('ccccccccccc');
  });

  it('paginates recommendations by category and supports infinite random pages', async () => {
    const t1 = vi
      .fn()
      .mockResolvedValue([sampleSong('eeeeeeeeeee', 'คาราโอเกะ เพลงฮิต')]);
    const service = new SearchService({
      providers: { searchYoutubei: t1 },
    });

    const p0 = await service.getRecommendations('rock', 0);
    expect(p0.category).toBe('rock');
    expect(p0.page).toBe(0);
    expect(p0.hasMore).toBe(true);
    expect(p0.results).toHaveLength(1);

    const pastEnd = await service.getRecommendations('rock', 99);
    expect(pastEnd.page).toBe(0); // out-of-range clamped to 0 safely

    const p5 = await service.getRecommendations('rock', 5);
    expect(p5.hasMore).toBe(false);
    expect(p5.results).toEqual([]);

    const rnd = await service.getRecommendations('random', 10);
    expect(rnd.category).toBe('random');
    expect(rnd.hasMore).toBe(true);
    expect(rnd.results).toHaveLength(1);
  });
});
