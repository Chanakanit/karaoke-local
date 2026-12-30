import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import type {
  BinaryStatus,
  ConfigUpdatePayload,
  PlaybackMode,
  PlayerControlPayload,
  PlayerTelemetry,
  SearchResult,
} from './types.js';
import { probeBinaries } from './utils/binaries.js';
import {
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  isValidVideoId,
  sanitizeCookiesBrowser,
  sanitizeFiniteNumber,
  stripControlChars,
} from './utils/validation.js';
import { CacheService } from './services/cacheService.js';
import {
  ALLOWED_RECOMMENDATION_CATEGORIES,
  SearchService,
} from './services/searchService.js';
import { DownloadService } from './services/downloadService.js';
import { QueueStore } from './store/queueStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT_DIR, 'cache');
const CLIENT_DIST_DIR = path.join(ROOT_DIR, 'client', 'dist');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const CACHE_MAX_MB = Number(process.env.CACHE_MAX_MB) || 1000;
const CLEAR_CACHE_ON_EXIT = process.env.CLEAR_CACHE_ON_EXIT !== 'false';
const INITIAL_COOKIES_BROWSER = sanitizeCookiesBrowser(
  process.env.COOKIES_BROWSER ?? '',
);

// Prevent transient promise rejections from crashing the karaoke night
process.on('unhandledRejection', (reason) => {
  console.error('[server] Unhandled Promise Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[server] Uncaught Exception:', err);
});

async function bootstrap() {
  const binaries: BinaryStatus = await probeBinaries();
  console.log('[server] Environment probe:', binaries);

  const cacheService = new CacheService(CACHE_DIR, CACHE_MAX_MB);
  await cacheService.init({ clearAllOnStart: CLEAR_CACHE_ON_EXIT });

  const store = new QueueStore({
    forceIframeMode: false,
    cookiesBrowser: INITIAL_COOKIES_BROWSER,
  });

  const searchService = new SearchService({ cacheService });
  const downloadService = new DownloadService({
    cacheService,
    store,
    ytDlpSupportsEjsFlag: binaries.ytDlpSupportsEjsFlag,
    ytDlpSupportsJsRuntimes: binaries.ytDlpSupportsJsRuntimes,
  });

  const allowedPorts = [PORT, 5173];

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  // Defense against DNS Rebinding & baseline browser security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    if (!isAllowedLocalHost(req.headers.host, allowedPorts)) {
      res.status(403).json({ error: 'Forbidden host' });
      return;
    }

    // CSRF / Cross-origin guard on state-changing HTTP methods
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const origin = req.headers.origin;
      if (origin && !isAllowedLocalOrigin(origin, allowedPorts)) {
        res.status(403).json({ error: 'Forbidden origin' });
        return;
      }
      const fetchSite = req.headers['sec-fetch-site'];
      if (
        typeof fetchSite === 'string' &&
        fetchSite !== 'same-origin' &&
        fetchSite !== 'same-site' &&
        fetchSite !== 'none'
      ) {
        res.status(403).json({ error: 'Cross-site request blocked' });
        return;
      }
    }

    next();
  });

  const server = http.createServer(app);
  const io = new SocketIOServer(server, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || isAllowedLocalOrigin(origin, allowedPorts)) {
          callback(null, true);
        } else {
          callback(new Error('Forbidden origin'));
        }
      },
      methods: ['GET', 'POST'],
    },
    allowRequest: (req, callback) => {
      if (!isAllowedLocalHost(req.headers.host, allowedPorts)) {
        callback('Forbidden host', false);
        return;
      }
      const origin = req.headers.origin;
      if (origin && !isAllowedLocalOrigin(origin, allowedPorts)) {
        callback('Forbidden origin', false);
        return;
      }
      callback(null, true);
    },
  });

  // Broadcast state on every store mutation & sync pre-fetch window
  store.subscribe(() => {
    io.emit('state:sync', store.getState());
    void downloadService.syncPrefetch();
  });

  // --- HTTP API Routes ---

  app.get('/api/health', (_req, res) => {
    res.json({
      binaries,
      health: store.getHealth(),
      config: store.getConfig(),
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json(store.getState());
  });

  app.get('/api/suggest', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    try {
      const suggestions = await searchService.suggest(q);
      res.json({ suggestions });
    } catch {
      res.json({ suggestions: [] });
    }
  });

  app.get('/api/search', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const karaoke = req.query.karaoke !== '0' && req.query.karaoke !== 'false';
    try {
      const result = await searchService.search(q, karaoke);
      store.setLastSearchProvider(result.provider);
      res.json(result);
    } catch (err) {
      console.error('[api/search] Error:', err);
      res.json({
        provider: 'cache',
        results: cacheService.searchOffline(q),
      });
    }
  });

  app.get('/api/recommendations', async (req, res) => {
    const rawCat =
      typeof req.query.category === 'string'
        ? req.query.category.trim().toLowerCase()
        : 'popular';
    const category = ALLOWED_RECOMMENDATION_CATEGORIES.has(rawCat)
      ? rawCat
      : 'popular';
    const parsedPage = Number.parseInt(
      typeof req.query.page === 'string' ? req.query.page : '0',
      10,
    );
    const page =
      Number.isFinite(parsedPage) && parsedPage >= 0 && parsedPage <= 50
        ? parsedPage
        : 0;
    try {
      const result = await searchService.getRecommendations(category, page);
      res.json(result);
    } catch (err) {
      console.error('[api/recommendations] Error:', err);
      res.json({
        category,
        page,
        hasMore: false,
        provider: 'cache',
        results: cacheService.searchOffline('').slice(0, 12),
      });
    }
  });

  app.get('/api/related', async (req, res) => {
    const videoId =
      typeof req.query.videoId === 'string' ? req.query.videoId.trim() : '';
    if (!isValidVideoId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId' });
      return;
    }
    const title = stripControlChars(req.query.title, 150);
    const author = stripControlChars(req.query.author, 100);
    try {
      const result = await searchService.getRelated(videoId, { title, author });
      res.json(result);
    } catch (err) {
      console.error('[api/related] Error:', err);
      res.json({
        provider: 'cache',
        results: cacheService.searchOffline(author || title).slice(0, 8),
      });
    }
  });

  app.get('/api/cache', (_req, res) => {
    res.json({
      ...cacheService.getStats(),
      clearOnExit: CLEAR_CACHE_ON_EXIT,
    });
  });

  app.delete('/api/cache', async (_req, res) => {
    try {
      const protectedIds = store.getAllActiveVideoIds();
      const result = await cacheService.purgeUnused(protectedIds);
      res.json(result);
    } catch (err) {
      console.error('[api/cache] Delete error:', err);
      res.status(500).json({ error: 'Failed to purge cache' });
    }
  });

  app.delete('/api/cache/:videoId', async (req, res) => {
    const videoId = req.params.videoId;
    if (!isValidVideoId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId' });
      return;
    }
    const protectedIds = store.getAllActiveVideoIds();
    if (protectedIds.has(videoId)) {
      res.status(409).json({ error: 'Cannot delete a song currently playing or queued' });
      return;
    }
    try {
      const deleted = await cacheService.deleteVideo(videoId);
      res.json({ deleted });
    } catch (err) {
      console.error('[api/cache/:videoId] Delete error:', err);
      res.status(500).json({ error: 'Failed to delete cached song' });
    }
  });

  // Media serving with strict videoId validation and Byte Range Seeking
  app.get('/media/:filename', async (req, res) => {
    const filename = req.params.filename;
    const match = /^([a-zA-Z0-9_-]{11})\.mp4$/.exec(filename);
    if (!match) {
      res.status(400).json({ error: 'Invalid media identifier' });
      return;
    }

    const videoId = match[1];
    if (!isValidVideoId(videoId)) {
      res.status(400).json({ error: 'Invalid videoId' });
      return;
    }

    const hasFile = await cacheService.hasValidFile(videoId);
    if (!hasFile) {
      res.status(404).json({ error: 'Media not found' });
      return;
    }

    const filePath = cacheService.getVideoFilePath(videoId);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(filePath, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: 'Media stream error' });
      }
    });
  });

  // Serve built React frontend from client/dist when present
  if (fs.existsSync(CLIENT_DIST_DIR)) {
    app.use(express.static(CLIENT_DIST_DIR));
    app.get(['/', '/tv', '/tv/*'], (_req, res) => {
      res.sendFile(path.join(CLIENT_DIST_DIR, 'index.html'));
    });
  } else {
    app.get(['/', '/tv'], (_req, res) => {
      res
        .status(200)
        .type('text/plain')
        .send(
          'Frontend not built yet. Run `npm run dev` (Vite at http://127.0.0.1:5173) or `npm run build` then `npm start`.',
        );
    });
  }

  // --- Socket.io Contract ---

  io.on('connection', (socket) => {
    socket.emit('state:sync', store.getState());

    socket.on('state:request', () => {
      socket.emit('state:sync', store.getState());
    });

    socket.on(
      'queue:add',
      (payload: { song?: SearchResult; priority?: boolean }) => {
        if (!payload?.song || !isValidVideoId(payload.song.videoId)) return;
        const verifiedDirect = searchService.isVerifiedDirect(
          payload.song.videoId,
        );
        store.addSong(
          { ...payload.song, isDirect: verifiedDirect },
          Boolean(payload.priority),
        );
      },
    );

    socket.on('queue:remove', (payload: { uid?: string }) => {
      if (!payload?.uid || typeof payload.uid !== 'string') return;
      store.removeSong(payload.uid);
    });

    socket.on('queue:clear', () => {
      store.clearQueue();
    });

    socket.on(
      'queue:reorder',
      (payload: { fromIndex?: number; toIndex?: number }) => {
        if (
          typeof payload?.fromIndex !== 'number' ||
          typeof payload?.toIndex !== 'number'
        ) {
          return;
        }
        store.reorderQueue(payload.fromIndex, payload.toIndex);
      },
    );

    socket.on('player:control', (payload: PlayerControlPayload) => {
      if (!payload || typeof payload.type !== 'string') return;
      if (payload.type === 'skip') {
        store.skipCurrent();
        return;
      }
      if (payload.type === 'stop') {
        store.stopCurrent();
        return;
      }
      const allowed = new Set([
        'play',
        'pause',
        'toggle',
        'restart',
        'seek',
        'volume',
      ]);
      if (!allowed.has(payload.type)) return;

      let safeValue: number | undefined;
      if (payload.type === 'volume') {
        safeValue = sanitizeFiniteNumber(payload.value, 0, 100);
        if (safeValue === undefined) return;
      } else if (payload.type === 'seek') {
        safeValue = sanitizeFiniteNumber(payload.value, 0, 86400);
        if (safeValue === undefined) return;
      }

      io.emit('player:command', {
        type: payload.type,
        value: safeValue,
      });
    });

    socket.on('config:update', (payload: ConfigUpdatePayload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.resetCircuit) {
        downloadService.clearFailedCache();
      }
      store.updateConfig(payload);
    });

    socket.on('tv:ended', (payload: { uid?: string }) => {
      if (!payload?.uid || typeof payload.uid !== 'string') return;
      store.onTvEnded(payload.uid);
    });

    socket.on(
      'tv:error',
      (payload: {
        uid?: string;
        mode?: PlaybackMode;
        code?: number;
        message?: string;
      }) => {
        if (!payload?.uid || typeof payload.uid !== 'string') return;
        const mode: PlaybackMode =
          payload.mode === 'iframe' ? 'iframe' : 'local';
        store.onTvError(payload.uid, mode, payload.code, payload.message);
      },
    );

    socket.on('tv:telemetry', (payload: PlayerTelemetry) => {
      if (!payload || typeof payload !== 'object') return;
      const currentTime = sanitizeFiniteNumber(payload.currentTime, 0, 86400) ?? 0;
      const duration = sanitizeFiniteNumber(payload.duration, 0, 86400) ?? 0;
      const volume = sanitizeFiniteNumber(payload.volume, 0, 100) ?? 0;
      socket.broadcast.emit('player:telemetry', {
        uid: typeof payload.uid === 'string' ? payload.uid.slice(0, 64) : null,
        currentTime,
        duration,
        paused: Boolean(payload.paused),
        volume,
        mode:
          payload.mode === 'local' || payload.mode === 'iframe'
            ? payload.mode
            : null,
      });
    });
  });

  // Bind strictly to 127.0.0.1
  await new Promise<void>((resolve) => {
    server.listen(PORT, HOST, () => {
      console.log(
        `[server] Localhost Karaoke running at http://${HOST}:${PORT}`,
      );
      resolve();
    });
  });

  // Graceful shutdown: kill all child processes and clean up partial files
  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[server] Received ${signal}, shutting down cleanly...`);

    const forceTimer = setTimeout(() => {
      console.warn('[server] Force exit after timeout');
      process.exit(1);
    }, 5000);
    forceTimer.unref();

    try {
      await downloadService.shutdown();
      if (CLEAR_CACHE_ON_EXIT) {
        const cleared = await cacheService.clearAll();
        console.log(
          `[server] Cleared cache on exit (${cleared.deletedCount} files, ${cleared.freedMB} MB freed)`,
        );
      }
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } catch (err) {
      console.error('[server] Shutdown error:', err);
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
}

void bootstrap();
