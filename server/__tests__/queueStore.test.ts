import { describe, expect, it } from 'vitest';
import {
  CIRCUIT_OPEN_DURATION_MS,
  DEDUPE_WINDOW_MS,
  QueueStore,
} from '../store/queueStore.js';
import type { SearchResult } from '../types.js';

const makeSong = (id: string, title = `Song ${id}`): SearchResult => ({
  videoId: id,
  title,
  author: 'Artist',
  duration: '4:00',
  thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
});

describe('QueueStore queue operations, dedupe, and circuit breaker', () => {
  it('promotes first added song to currentSong and queues subsequent songs', () => {
    const store = new QueueStore();
    const first = store.addSong(makeSong('aaaaaaaaaaa'), false, 1000);
    const second = store.addSong(makeSong('bbbbbbbbbbb'), false, 2000);
    const third = store.addSong(makeSong('ccccccccccc'), true, 2500);

    expect(first.added).toBe(true);
    expect(second.added).toBe(true);
    expect(third.added).toBe(true);

    const state = store.getState();
    expect(state.currentSong?.videoId).toBe('aaaaaaaaaaa');
    // Priority song should be at queue[0]
    expect(state.queue.map((q) => q.videoId)).toEqual([
      'ccccccccccc',
      'bbbbbbbbbbb',
    ]);
  });

  it('deduplicates rapid duplicate additions within 3 seconds', () => {
    const store = new QueueStore();
    const t0 = 10_000;
    expect(store.addSong(makeSong('aaaaaaaaaaa'), false, t0).added).toBe(true);
    // Duplicate of currentSong within 3s when queue is empty -> skipped
    expect(
      store.addSong(makeSong('aaaaaaaaaaa'), false, t0 + 1500).added,
    ).toBe(false);
    // After 3s window -> allowed
    expect(
      store.addSong(makeSong('aaaaaaaaaaa'), false, t0 + DEDUPE_WINDOW_MS + 1)
        .added,
    ).toBe(true);

    // Duplicate of tail of queue within 3s -> skipped
    expect(
      store.addSong(makeSong('aaaaaaaaaaa'), false, t0 + DEDUPE_WINDOW_MS + 500)
        .added,
    ).toBe(false);
  });

  it('rejects invalid videoId when adding to queue', () => {
    const store = new QueueStore();
    const res = store.addSong(makeSong('../bad_id!!'));
    expect(res.added).toBe(false);
    expect(res.reason).toBe('invalid_video_id');
  });

  it('advances on tv:ended ONLY when uid matches currentSong.uid', () => {
    const store = new QueueStore();
    const s1 = store.addSong(makeSong('aaaaaaaaaaa'), false, 1000).item!;
    store.addSong(makeSong('bbbbbbbbbbb'), false, 2000);

    // Stale uid should NOT skip current song
    expect(store.onTvEnded('wrong-uid')).toBe(false);
    expect(store.getCurrentSong()?.uid).toBe(s1.uid);

    // Matching uid advances to next song
    expect(store.onTvEnded(s1.uid)).toBe(true);
    expect(store.getCurrentSong()?.videoId).toBe('bbbbbbbbbbb');
  });

  it('reorders and removes queue items safely', () => {
    const store = new QueueStore();
    store.addSong(makeSong('aaaaaaaaaaa'), false, 1000);
    const q1 = store.addSong(makeSong('bbbbbbbbbbb'), false, 2000).item!;
    const q2 = store.addSong(makeSong('ccccccccccc'), false, 3000).item!;
    store.addSong(makeSong('ddddddddddd'), false, 4000);

    expect(store.reorderQueue(0, 2)).toBe(true);
    expect(store.getQueue().map((q) => q.videoId)).toEqual([
      'ccccccccccc',
      'ddddddddddd',
      'bbbbbbbbbbb',
    ]);

    expect(store.removeSong(q2.uid)).toBe(true);
    expect(store.getQueue().map((q) => q.videoId)).toEqual([
      'ddddddddddd',
      'bbbbbbbbbbb',
    ]);
    expect(store.removeSong(q1.uid)).toBe(true);
    expect(store.getQueue().map((q) => q.videoId)).toEqual(['ddddddddddd']);
  });

  it('opens circuit breaker after 3 failures for 5 minutes and supports manual reset & auto-expiry', () => {
    const store = new QueueStore();
    const t0 = 100_000;

    store.recordDownloadFailure(t0);
    expect(store.isCircuitOpen(t0)).toBe(false);
    store.recordDownloadFailure(t0 + 10);
    expect(store.isCircuitOpen(t0 + 10)).toBe(false);
    store.recordDownloadFailure(t0 + 20);

    expect(store.isCircuitOpen(t0 + 20)).toBe(true);
    expect(store.getHealth(t0 + 20).ytDlpFailures).toBe(3);
    expect(store.getHealth(t0 + 20).circuitOpenUntil).toBe(
      t0 + 20 + CIRCUIT_OPEN_DURATION_MS,
    );

    // Still open 4 minutes later
    expect(store.isCircuitOpen(t0 + 20 + 4 * 60 * 1000)).toBe(true);

    // Auto-closes after 5 minutes
    expect(
      store.isCircuitOpen(t0 + 20 + CIRCUIT_OPEN_DURATION_MS + 1),
    ).toBe(false);
    expect(
      store.getHealth(t0 + 20 + CIRCUIT_OPEN_DURATION_MS + 1).ytDlpFailures,
    ).toBe(0);

    // Trip again and test manual reset via config:update
    store.recordDownloadFailure(t0);
    store.recordDownloadFailure(t0);
    store.recordDownloadFailure(t0);
    expect(store.isCircuitOpen(t0)).toBe(true);

    store.updateConfig({ resetCircuit: true });
    expect(store.isCircuitOpen(t0)).toBe(false);
    expect(store.getHealth(t0).ytDlpFailures).toBe(0);

    // Also resets on a single download success
    store.recordDownloadFailure(t0);
    store.recordDownloadFailure(t0);
    store.recordDownloadSuccess();
    expect(store.getHealth(t0).ytDlpFailures).toBe(0);
  });

  it('stops current song without advancing queue and clears upcoming queue', () => {
    const store = new QueueStore();
    store.addSong(makeSong('aaaaaaaaaaa'), false, 1000);
    store.addSong(makeSong('bbbbbbbbbbb'), false, 2000);
    store.addSong(makeSong('ccccccccccc'), false, 3000);

    expect(store.stopCurrent()).toBe(true);
    expect(store.getCurrentSong()).toBeNull();
    expect(store.getQueue().map((q) => q.videoId)).toEqual([
      'bbbbbbbbbbb',
      'ccccccccccc',
    ]);

    expect(store.clearQueue()).toBe(2);
    expect(store.getQueue()).toHaveLength(0);
  });
});
