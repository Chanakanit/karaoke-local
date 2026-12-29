import { describe, expect, it } from 'vitest';
import {
  appendKaraokeSuffix,
  extractYouTubeVideoId,
  isValidVideoId,
  sanitizeCookiesBrowser,
} from '../utils/validation.js';

describe('videoId validation and YouTube URL parser', () => {
  it('validates strict 11-char YouTube videoIds', () => {
    expect(isValidVideoId('dQw4w9WgXcQ')).toBe(true);
    expect(isValidVideoId('aB1_2-3cD4e')).toBe(true);
    expect(isValidVideoId('short')).toBe(false);
    expect(isValidVideoId('tooLongVideoId123')).toBe(false);
    expect(isValidVideoId('../etc/pass')).toBe(false);
    expect(isValidVideoId('dQw4w9WgXc;')).toBe(false);
    expect(isValidVideoId('')).toBe(false);
    expect(isValidVideoId(null)).toBe(false);
  });

  it('extracts videoId from all supported YouTube URL formats', () => {
    expect(
      extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
    ).toBe('dQw4w9WgXcQ');
    expect(
      extractYouTubeVideoId(
        'https://m.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123&t=42s',
      ),
    ).toBe('dQw4w9WgXcQ');
    expect(
      extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?si=abc123'),
    ).toBe('dQw4w9WgXcQ');
    expect(
      extractYouTubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ'),
    ).toBe('dQw4w9WgXcQ');
    expect(
      extractYouTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ'),
    ).toBe('dQw4w9WgXcQ');
    expect(
      extractYouTubeVideoId('https://music.youtube.com/watch?v=dQw4w9WgXcQ'),
    ).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeVideoId('youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
  });

  it('rejects non-YouTube URLs, malformed IDs, and plain search queries', () => {
    expect(extractYouTubeVideoId('เรือเล็กควรออกจากฝั่ง')).toBeNull();
    expect(extractYouTubeVideoId('https://vimeo.com/12345678901')).toBeNull();
    expect(
      extractYouTubeVideoId('https://www.youtube.com/watch?v=invalid'),
    ).toBeNull();
    expect(extractYouTubeVideoId('javascript:alert(1)')).toBeNull();
  });

  it('appends คาราโอเกะ suffix only when enabled and not already present', () => {
    expect(appendKaraokeSuffix('bodyslam', true)).toBe('bodyslam คาราโอเกะ');
    expect(appendKaraokeSuffix('bodyslam คาราโอเกะ', true)).toBe(
      'bodyslam คาราโอเกะ',
    );
    expect(appendKaraokeSuffix('bodyslam Karaoke', true)).toBe(
      'bodyslam Karaoke',
    );
    expect(appendKaraokeSuffix('bodyslam', false)).toBe('bodyslam');
  });

  it('sanitizes cookies browser allowlist strictly', () => {
    expect(sanitizeCookiesBrowser('chrome')).toBe('chrome');
    expect(sanitizeCookiesBrowser('Brave')).toBe('brave');
    expect(sanitizeCookiesBrowser('firefox')).toBe('firefox');
    expect(sanitizeCookiesBrowser('safari')).toBe('safari');
    expect(sanitizeCookiesBrowser('edge')).toBe('edge');
    expect(sanitizeCookiesBrowser('')).toBe('');
    expect(sanitizeCookiesBrowser('chrome; rm -rf /')).toBe('');
    expect(sanitizeCookiesBrowser('opera')).toBe('');
  });
});
