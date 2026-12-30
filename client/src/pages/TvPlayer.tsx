import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Loader2,
  Maximize2,
  Play,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getLastSyncedState, getSocket } from '@/lib/socket';
import { loadYouTubeIframeApi, type YTPlayerInstance } from '@/lib/youtubeApi';
import { cn } from '@/lib/utils';
import type {
  PlaybackMode,
  PlayerCommand,
  QueueItem,
  SearchResult,
  StateSyncPayload,
} from '@/types';

const HUD_DIM_DELAY_MS = 6000;
const ERROR_AUTO_SKIP_SECONDS = 3;

interface WebkitDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface WebkitElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

function getFullscreenElement(): Element | null {
  const doc = document as WebkitDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

export default function TvPlayer() {
  const socket = useMemo(() => getSocket(), []);

  const [unlocked, setUnlocked] = useState(false);
  const [state, setState] = useState<StateSyncPayload>(
    () =>
      getLastSyncedState() ?? {
        currentSong: null,
        queue: [],
        config: { forceIframeMode: false, cookiesBrowser: '' },
        health: {
          lastSearchProvider: null,
          ytDlpFailures: 0,
          circuitOpenUntil: null,
        },
      },
  );
  const [activeMode, setActiveMode] = useState<PlaybackMode | null>(null);
  const [hudDimmed, setHudDimmed] = useState(false);
  const [errorCountdown, setErrorCountdown] = useState<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() =>
    Boolean(getFullscreenElement()),
  );
  const [lastPlayedSong, setLastPlayedSong] = useState<QueueItem | null>(null);
  const [upNextCards, setUpNextCards] = useState<SearchResult[]>([]);
  const [dismissedUpNext, setDismissedUpNext] = useState(false);
  const [instantIframeFailedUid, setInstantIframeFailedUid] = useState<
    string | null
  >(null);
  const [switchedToast, setSwitchedToast] = useState(false);
  const relatedCacheRef = useRef<Record<string, SearchResult[]>>({});
  const switchedToastTimerRef = useRef<number | null>(null);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const ytHostRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const ytReadyRef = useRef(false);

  const currentSongRef = useRef<QueueItem | null>(null);
  const activePlaybackRef = useRef<{ uid: string; mode: PlaybackMode } | null>(
    null,
  );
  const volumeRef = useRef<number>(100);
  const loadGenRef = useRef<number>(0);

  currentSongRef.current = state.currentSong;

  /**
   * STRICT DUAL-ENGINE MUTUAL EXCLUSION:
   * Clears activePlaybackRef FIRST and stops BOTH <video> and YT.Player before starting any engine.
   */
  const stopAllEngines = useCallback(() => {
    activePlaybackRef.current = null;
    setActiveMode(null);

    const video = localVideoRef.current;
    if (video) {
      try {
        video.pause();
        video.muted = false;
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
    }

    const yt = ytPlayerRef.current;
    if (yt && ytReadyRef.current) {
      try {
        yt.stopVideo();
      } catch {
        // ignore
      }
    }
  }, []);

  const enterFullscreen = useCallback(() => {
    const el = document.documentElement as WebkitElement;
    if (typeof el.requestFullscreen === 'function') {
      void el.requestFullscreen().catch(() => {});
    } else if (typeof el.webkitRequestFullscreen === 'function') {
      try {
        void el.webkitRequestFullscreen();
      } catch {
        // ignore
      }
    }
  }, []);

  const exitFullscreen = useCallback(() => {
    const doc = document as WebkitDocument;
    if (typeof doc.exitFullscreen === 'function') {
      void doc.exitFullscreen().catch(() => {});
    } else if (typeof doc.webkitExitFullscreen === 'function') {
      try {
        void doc.webkitExitFullscreen();
      } catch {
        // ignore
      }
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (!getFullscreenElement()) {
      enterFullscreen();
    } else {
      exitFullscreen();
    }
  }, [enterFullscreen, exitFullscreen]);

  // Track fullscreen state reliably across Chrome, Firefox, and Safari/WebKit
  useEffect(() => {
    const syncFullscreen = () => {
      setIsFullscreen(Boolean(getFullscreenElement()));
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    document.addEventListener('webkitfullscreenchange', syncFullscreen);
    syncFullscreen();
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      document.removeEventListener('webkitfullscreenchange', syncFullscreen);
    };
  }, []);

  // Keyboard shortcut 'F' (works on BOTH English 'F' and Thai 'ด' layout via e.code === 'KeyF')
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code === 'KeyF' || e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleFullscreen]);

  // Socket state sync
  useEffect(() => {
    const onStateSync = (payload: StateSyncPayload) => {
      setState(payload);
    };
    const onConnect = () => {
      socket.emit('state:request');
    };
    socket.on('state:sync', onStateSync);
    socket.on('connect', onConnect);

    const cachedState = getLastSyncedState();
    if (cachedState) {
      setState(cachedState);
    }
    if (socket.connected) {
      socket.emit('state:request');
    }

    return () => {
      socket.off('state:sync', onStateSync);
      socket.off('connect', onConnect);
    };
  }, [socket]);

  // Pre-fetch YouTube-style Up Next cards silently whenever a song plays with no upcoming queue
  useEffect(() => {
    const song = state.currentSong;
    if (!song) return;

    setLastPlayedSong(song);
    setDismissedUpNext(false);

    if (state.queue.length > 0) return;

    const cached = relatedCacheRef.current[song.videoId];
    if (cached) {
      setUpNextCards(cached);
      return;
    }

    const controller = new AbortController();
    void (async () => {
      try {
        const params = new URLSearchParams({
          videoId: song.videoId,
          title: song.title,
          author: song.author,
        });
        const res = await fetch(`/api/related?${params.toString()}`, {
          signal: controller.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as { results?: SearchResult[] };
          const list = Array.isArray(data.results) ? data.results : [];
          relatedCacheRef.current[song.videoId] = list;
          setUpNextCards(list);
        }
      } catch {
        // aborted or offline
      }
    })();

    return () => controller.abort();
  }, [
    state.currentSong?.videoId,
    state.currentSong?.title,
    state.currentSong?.author,
    state.queue.length,
  ]);

  // Top-right HUD auto-dim to opacity 0.45 after 6 seconds on every song change
  useEffect(() => {
    setHudDimmed(false);
    if (!state.currentSong) return;
    const timer = window.setTimeout(() => {
      setHudDimmed(true);
    }, HUD_DIM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [state.currentSong?.uid, state.queue[0]?.uid, state.queue.length]);

  // Error auto-skip countdown (3 seconds)
  useEffect(() => {
    const song = state.currentSong;
    if (!song || song.status !== 'error') {
      setErrorCountdown(null);
      return;
    }

    stopAllEngines();
    setErrorCountdown(ERROR_AUTO_SKIP_SECONDS);

    let remaining = ERROR_AUTO_SKIP_SECONDS;
    const interval = window.setInterval(() => {
      remaining -= 1;
      setErrorCountdown(Math.max(0, remaining));
      if (remaining <= 0) {
        window.clearInterval(interval);
        socket.emit('tv:ended', { uid: song.uid });
      }
    }, 1000);

    return () => window.clearInterval(interval);
  }, [state.currentSong?.uid, state.currentSong?.status, socket, stopAllEngines]);

  // Start Local <video> Engine (fresh start from 0:00)
  const startLocalEngine = useCallback(
    (song: QueueItem) => {
      stopAllEngines();
      const video = localVideoRef.current;
      if (!video) return;

      activePlaybackRef.current = { uid: song.uid, mode: 'local' };
      setActiveMode('local');

      video.muted = false;
      video.src = `/media/${song.videoId}.mp4`;
      video.volume = Math.min(1, Math.max(0, volumeRef.current / 100));
      video.currentTime = 0;
      void video.play().catch((err: unknown) => {
        console.warn('[tv] Local video play failed:', err);
      });
    },
    [stopAllEngines],
  );

  /**
   * Smart Pre-Buffered Seamless Handoff (Instant IFrame -> Local MP4):
   * Pre-loads & seeks hidden muted <video> to the live YT.Player timestamp,
   * then atomically stops YT.Player and reveals unmuted <video> with zero double audio.
   */
  const handoffIframeToLocal = useCallback(async (song: QueueItem) => {
    const gen = ++loadGenRef.current;
    const video = localVideoRef.current;
    const yt = ytPlayerRef.current;

    if (!video || !yt || !ytReadyRef.current) {
      startLocalEngine(song);
      return;
    }

    try {
      // 1. Pre-load hidden & muted while YT.Player keeps playing smoothly
      video.pause();
      video.muted = true;
      video.preload = 'auto';
      video.src = `/media/${song.videoId}.mp4`;
      video.load();

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          video.removeEventListener('loadedmetadata', onMeta);
          video.removeEventListener('error', onErr);
          if (err) reject(err);
          else resolve();
        };
        const onMeta = () => finish();
        const onErr = () => finish(new Error('Local pre-buffer failed'));
        const timer = window.setTimeout(
          () => finish(new Error('Local metadata timeout')),
          4000,
        );
        if (video.readyState >= 1) {
          finish();
        } else {
          video.addEventListener('loadedmetadata', onMeta, { once: true });
          video.addEventListener('error', onErr, { once: true });
        }
      });

      if (
        gen !== loadGenRef.current ||
        currentSongRef.current?.uid !== song.uid ||
        activePlaybackRef.current?.mode !== 'iframe'
      ) {
        return;
      }

      // 2. Sync to live YT.Player playback position (+ slight buffer lead if actively playing)
      let ytTime = 0;
      let ytState = -1;
      try {
        ytTime = yt.getCurrentTime() || 0;
        ytState = yt.getPlayerState();
      } catch {
        // ignore
      }
      const isPlaying = ytState === 1 || ytState === 3;
      const maxSeek =
        Number.isFinite(video.duration) && video.duration > 2
          ? video.duration - 1.5
          : Math.max(0, ytTime);
      const targetTime = Math.min(
        maxSeek,
        Math.max(0, ytTime + (isPlaying ? 0.18 : 0)),
      );

      if (targetTime > 0.2) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            video.removeEventListener('seeked', done);
            resolve();
          };
          const timer = window.setTimeout(done, 2500);
          video.addEventListener('seeked', done, { once: true });
          video.currentTime = targetTime;
        });
      }

      // Wait briefly until buffered enough to play without stall
      if (video.readyState < 3) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            video.removeEventListener('canplay', done);
            resolve();
          };
          const timer = window.setTimeout(done, 2000);
          video.addEventListener('canplay', done, { once: true });
        });
      }

      if (
        gen !== loadGenRef.current ||
        currentSongRef.current?.uid !== song.uid ||
        activePlaybackRef.current?.mode !== 'iframe'
      ) {
        return;
      }

      // Re-check live YT state right at the atomic swap moment
      let finalState = ytState;
      try {
        finalState = yt.getPlayerState();
      } catch {
        // ignore
      }
      const shouldPlay = finalState === 1 || finalState === 3;

      // 3. ATOMIC MUTUAL-EXCLUSION HANDOFF: silence YT.Player FIRST, then unmute & show <video>
      try {
        yt.stopVideo();
      } catch {
        // ignore
      }

      activePlaybackRef.current = { uid: song.uid, mode: 'local' };
      setActiveMode('local');
      video.volume = Math.min(1, Math.max(0, volumeRef.current / 100));
      video.muted = false;

      if (shouldPlay) {
        void video.play().catch((err: unknown) => {
          console.warn('[tv] Handoff play failed:', err);
        });
      }

      setSwitchedToast(true);
      if (switchedToastTimerRef.current) {
        window.clearTimeout(switchedToastTimerRef.current);
      }
      switchedToastTimerRef.current = window.setTimeout(() => {
        setSwitchedToast(false);
      }, 3000);
    } catch (err) {
      // If pre-buffer fails, leave YT.Player running cleanly without interrupting the singer
      console.warn('[tv] Pre-buffer handoff skipped, staying on IFrame:', err);
      if (activePlaybackRef.current?.mode === 'iframe') {
        try {
          video.pause();
          video.muted = false;
          video.removeAttribute('src');
          video.load();
        } catch {
          // ignore
        }
      }
    }
  }, [startLocalEngine]);

  // Start YouTube IFrame Engine (Tier 2 Fallback)
  const startIframeEngine = useCallback(
    async (song: QueueItem) => {
      const gen = ++loadGenRef.current;
      stopAllEngines();

      activePlaybackRef.current = { uid: song.uid, mode: 'iframe' };
      setActiveMode('iframe');

      try {
        const YT = await loadYouTubeIframeApi(8000);
        if (
          gen !== loadGenRef.current ||
          activePlaybackRef.current?.uid !== song.uid ||
          activePlaybackRef.current?.mode !== 'iframe'
        ) {
          return;
        }

        if (ytPlayerRef.current && ytReadyRef.current) {
          ytPlayerRef.current.setVolume(volumeRef.current);
          ytPlayerRef.current.loadVideoById(song.videoId, 0);
          return;
        }

        if (!ytHostRef.current) return;
        ytHostRef.current.innerHTML = '';
        const mountEl = document.createElement('div');
        mountEl.className = 'h-full w-full';
        ytHostRef.current.appendChild(mountEl);

        ytReadyRef.current = false;
        ytPlayerRef.current = new YT.Player(mountEl, {
          width: '100%',
          height: '100%',
          videoId: song.videoId,
          playerVars: {
            autoplay: 1,
            controls: 1,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (ev) => {
              ytReadyRef.current = true;
              if (
                activePlaybackRef.current?.mode !== 'iframe' ||
                activePlaybackRef.current?.uid !== currentSongRef.current?.uid
              ) {
                try {
                  ev.target.stopVideo();
                } catch {
                  // ignore
                }
                return;
              }
              ev.target.setVolume(volumeRef.current);
              ev.target.playVideo();
            },
            onStateChange: (ev) => {
              if (
                ev.data === 0 &&
                activePlaybackRef.current?.mode === 'iframe' &&
                activePlaybackRef.current?.uid
              ) {
                socket.emit('tv:ended', {
                  uid: activePlaybackRef.current.uid,
                });
              }
            },
            onError: (ev) => {
              const cur = currentSongRef.current;
              if (
                activePlaybackRef.current?.mode === 'iframe' &&
                activePlaybackRef.current?.uid
              ) {
                const failedUid = activePlaybackRef.current.uid;
                // SMART MODE: if MP4 is still downloading in background, DO NOT auto-skip!
                // Wait cleanly on loading screen until yt-dlp finishes downloading Local MP4.
                if (
                  cur &&
                  cur.uid === failedUid &&
                  (cur.status === 'pending' || cur.status === 'downloading')
                ) {
                  stopAllEngines();
                  setInstantIframeFailedUid(failedUid);
                  return;
                }
                socket.emit('tv:error', {
                  uid: failedUid,
                  mode: 'iframe',
                  code: ev.data,
                });
              }
            },
          },
        });
      } catch (err) {
        const cur = currentSongRef.current;
        if (
          gen === loadGenRef.current &&
          activePlaybackRef.current?.uid === song.uid
        ) {
          if (
            cur &&
            cur.uid === song.uid &&
            (cur.status === 'pending' || cur.status === 'downloading')
          ) {
            stopAllEngines();
            setInstantIframeFailedUid(song.uid);
            return;
          }
          socket.emit('tv:error', {
            uid: song.uid,
            mode: 'iframe',
            message:
              (err as Error).message || 'ไม่สามารถโหลด YouTube IFrame API ได้',
          });
        }
      }
    },
    [socket, stopAllEngines],
  );

  // Playback state machine driven by currentSong + unlocked (with Smart Instant IFrame -> Local MP4)
  useEffect(() => {
    const song = state.currentSong;

    if (!unlocked) {
      stopAllEngines();
      return;
    }

    if (!song) {
      loadGenRef.current += 1;
      setInstantIframeFailedUid(null);
      setSwitchedToast(false);
      stopAllEngines();
      return;
    }

    if (song.status === 'error') {
      loadGenRef.current += 1;
      stopAllEngines();
      return;
    }

    // While MP4 is pending/downloading (and Force IFrame is OFF):
    // Start YouTube IFrame immediately so singers don't wait 10s, unless IFrame already failed for this uid.
    if (song.status === 'pending' || song.status === 'downloading') {
      if (instantIframeFailedUid === song.uid) {
        if (activePlaybackRef.current) {
          loadGenRef.current += 1;
          stopAllEngines();
        }
        return;
      }

      if (
        activePlaybackRef.current?.uid === song.uid &&
        activePlaybackRef.current?.mode === 'iframe'
      ) {
        return;
      }

      void startIframeEngine(song);
      return;
    }

    // If yt-dlp failed (fallback_iframe) AND instant IFrame had already failed for this same uid -> report error
    if (
      song.status === 'fallback_iframe' &&
      instantIframeFailedUid === song.uid
    ) {
      socket.emit('tv:error', {
        uid: song.uid,
        mode: 'iframe',
        message: 'ไม่สามารถโหลด MP4 และ YouTube ไม่อนุญาตให้เล่นแบบฝัง',
      });
      return;
    }

    const desiredMode: PlaybackMode =
      song.status === 'ready' && song.playbackMode === 'local'
        ? 'local'
        : 'iframe';

    if (
      activePlaybackRef.current?.uid === song.uid &&
      activePlaybackRef.current?.mode === desiredMode
    ) {
      return;
    }

    if (desiredMode === 'local') {
      // Seamless handoff if the exact same song is currently playing in Smart Instant IFrame mode!
      if (
        activePlaybackRef.current?.uid === song.uid &&
        activePlaybackRef.current?.mode === 'iframe'
      ) {
        void handoffIframeToLocal(song);
      } else {
        loadGenRef.current += 1;
        startLocalEngine(song);
      }
    } else {
      void startIframeEngine(song);
    }
  }, [
    unlocked,
    state.currentSong?.uid,
    state.currentSong?.status,
    state.currentSong?.playbackMode,
    instantIframeFailedUid,
    startLocalEngine,
    handoffIframeToLocal,
    startIframeEngine,
    stopAllEngines,
    socket,
  ]);

  // Remote commands from Control Panel routed strictly to active engine
  useEffect(() => {
    const onCommand = (cmd: PlayerCommand) => {
      const active = activePlaybackRef.current;

      if (cmd.type === 'volume' && typeof cmd.value === 'number') {
        const vol = Math.min(100, Math.max(0, cmd.value));
        volumeRef.current = vol;
        if (active?.mode === 'local' && localVideoRef.current) {
          localVideoRef.current.volume = vol / 100;
        } else if (
          active?.mode === 'iframe' &&
          ytPlayerRef.current &&
          ytReadyRef.current
        ) {
          try {
            ytPlayerRef.current.setVolume(vol);
          } catch {
            // ignore
          }
        }
        return;
      }

      if (!active) return;

      if (active.mode === 'local' && localVideoRef.current) {
        const video = localVideoRef.current;
        switch (cmd.type) {
          case 'play':
            void video.play().catch(() => {});
            break;
          case 'pause':
            video.pause();
            break;
          case 'toggle':
            if (video.paused) {
              void video.play().catch(() => {});
            } else {
              video.pause();
            }
            break;
          case 'restart':
            video.currentTime = 0;
            void video.play().catch(() => {});
            break;
          case 'seek':
            if (typeof cmd.value === 'number' && Number.isFinite(cmd.value)) {
              video.currentTime = Math.max(0, cmd.value);
            }
            break;
        }
      } else if (
        active.mode === 'iframe' &&
        ytPlayerRef.current &&
        ytReadyRef.current
      ) {
        const yt = ytPlayerRef.current;
        try {
          switch (cmd.type) {
            case 'play':
              yt.playVideo();
              break;
            case 'pause':
              yt.pauseVideo();
              break;
            case 'toggle': {
              const st = yt.getPlayerState();
              if (st === 1) yt.pauseVideo();
              else yt.playVideo();
              break;
            }
            case 'restart':
              yt.seekTo(0, true);
              yt.playVideo();
              break;
            case 'seek':
              if (typeof cmd.value === 'number' && Number.isFinite(cmd.value)) {
                yt.seekTo(Math.max(0, cmd.value), true);
              }
              break;
          }
        } catch {
          // ignore
        }
      }
    };

    socket.on('player:command', onCommand);
    return () => {
      socket.off('player:command', onCommand);
    };
  }, [socket]);

  // Emit tv:telemetry every 500ms
  useEffect(() => {
    const interval = window.setInterval(() => {
      const song = currentSongRef.current;
      const active = activePlaybackRef.current;

      if (!song) {
        socket.emit('tv:telemetry', {
          uid: null,
          currentTime: 0,
          duration: 0,
          paused: true,
          volume: volumeRef.current,
          mode: null,
        });
        return;
      }

      if (active?.mode === 'local' && localVideoRef.current) {
        const v = localVideoRef.current;
        socket.emit('tv:telemetry', {
          uid: song.uid,
          currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          paused: v.paused,
          volume: Math.round(v.volume * 100),
          mode: 'local',
        });
      } else if (
        active?.mode === 'iframe' &&
        ytPlayerRef.current &&
        ytReadyRef.current
      ) {
        try {
          const yt = ytPlayerRef.current;
          const st = yt.getPlayerState();
          socket.emit('tv:telemetry', {
            uid: song.uid,
            currentTime: yt.getCurrentTime() || 0,
            duration: yt.getDuration() || 0,
            paused: st !== 1 && st !== 3,
            volume: volumeRef.current,
            mode: 'iframe',
          });
        } catch {
          // ignore
        }
      } else {
        socket.emit('tv:telemetry', {
          uid: song.uid,
          currentTime: 0,
          duration: 0,
          paused: true,
          volume: volumeRef.current,
          mode: song.playbackMode,
        });
      }
    }, 500);

    return () => window.clearInterval(interval);
  }, [socket]);

  // Cleanup YT player and timers on unmount
  useEffect(() => {
    return () => {
      if (switchedToastTimerRef.current) {
        window.clearTimeout(switchedToastTimerRef.current);
        switchedToastTimerRef.current = null;
      }
      stopAllEngines();
      try {
        ytPlayerRef.current?.destroy();
      } catch {
        // ignore
      }
      ytPlayerRef.current = null;
    };
  }, [stopAllEngines]);

  const handleUnlockStart = () => {
    setUnlocked(true);
    enterFullscreen();
  };

  const currentSong = state.currentSong;
  const nextSong = state.queue[0] ?? null;
  // Only show full-screen loading overlay when Smart Instant IFrame couldn't play (e.g. Embed Disabled) and we're waiting for MP4
  const isLoadingSong =
    unlocked &&
    currentSong !== null &&
    (currentSong.status === 'pending' || currentSong.status === 'downloading') &&
    instantIframeFailedUid === currentSong.uid;
  const isBackgroundDownloading =
    unlocked &&
    currentSong !== null &&
    (currentSong.status === 'pending' || currentSong.status === 'downloading') &&
    activeMode === 'iframe';
  const isErrorSong =
    unlocked && currentSong !== null && currentSong.status === 'error';

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-black text-[#141413] select-none">
      {/* ENGINE 1: Local MP4 <video> (Ad-Free Tier 1) */}
      <video
        ref={localVideoRef}
        playsInline
        controls={false}
        onDoubleClick={toggleFullscreen}
        onEnded={() => {
          if (
            activePlaybackRef.current?.mode === 'local' &&
            activePlaybackRef.current?.uid
          ) {
            socket.emit('tv:ended', { uid: activePlaybackRef.current.uid });
          }
        }}
        onError={(e) => {
          const el = e.currentTarget;
          if (!el.getAttribute('src')) return;
          if (
            activePlaybackRef.current?.mode === 'local' &&
            activePlaybackRef.current?.uid
          ) {
            socket.emit('tv:error', {
              uid: activePlaybackRef.current.uid,
              mode: 'local',
              message: 'ไม่สามารถเล่นไฟล์ Local MP4 ได้',
            });
          }
        }}
        className={cn(
          'absolute inset-0 h-full w-full bg-black object-contain',
          activeMode === 'local' ? 'block z-10' : 'hidden',
        )}
      />

      {/* ENGINE 2: YouTube IFrame Container (Tier 2 Fallback) */}
      <div
        ref={ytHostRef}
        className={cn(
          'absolute inset-0 h-full w-full bg-black',
          activeMode === 'iframe' ? 'block z-10' : 'hidden',
        )}
      />

      {/* RE-ENTER FULLSCREEN BUTTON (Top-Left ONLY when windowed — disappears in fullscreen, never covers bottom lyrics) */}
      {unlocked && !isFullscreen && (
        <button
          type="button"
          onClick={enterFullscreen}
          aria-label="กลับเข้าสู่โหมดเต็มจอ"
          className="fixed top-4 left-4 z-30 inline-flex items-center gap-1.5 rounded-lg border border-black/10 bg-white/90 px-3 py-1.5 text-xs font-medium text-[#141413] shadow-[0_6px_20px_rgba(0,0,0,0.14)] backdrop-blur-md transition-all hover:bg-white hover:text-[#FA4616] cursor-pointer"
        >
          <Maximize2 className="h-3.5 w-3.5 text-[#FA4616]" />
          <span>เต็มจอ (F)</span>
        </button>
      )}

      {/* NON-INTRUSIVE TOP-RIGHT HUD ONLY (Frosted White Studio Glass — Never at bottom!) */}
      {unlocked && currentSong && (
        <aside
          data-testid="tv-hud"
          style={{ opacity: hudDimmed && !switchedToast ? 0.45 : 1 }}
          className="pointer-events-none fixed top-4 right-4 z-30 flex max-w-sm items-center gap-3 rounded-xl border border-black/10 bg-white/92 px-3.5 py-2.5 text-[#141413] shadow-[0_8px_24px_rgba(0,0,0,0.18)] backdrop-blur-md transition-opacity duration-700"
        >
          <span
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              switchedToast
                ? 'bg-[#16A34A]'
                : isBackgroundDownloading
                  ? 'bg-[#D97706] animate-pulse'
                  : 'bg-[#FA4616]',
            )}
          />
          <div className="min-w-0 leading-tight">
            <div className="flex items-center gap-2 text-[11px] tabular-nums text-[#6E6C66]">
              {switchedToast ? (
                <span className="font-medium text-[#15803D]">
                  สลับเป็น Local MP4 ไร้โฆษณาแล้ว
                </span>
              ) : isBackgroundDownloading ? (
                <span className="font-medium text-[#B45309]">
                  กำลังโหลด MP4 เบื้องหลัง...
                </span>
              ) : (
                <>
                  <span>เพลงถัดไป</span>
                  <span>•</span>
                  <span className="font-mono font-medium text-[#141413]">
                    คิวเหลือ {state.queue.length}
                  </span>
                </>
              )}
            </div>
            <p className="mt-0.5 truncate text-xs font-semibold text-[#141413]">
              {nextSong ? nextSong.title : 'ยังไม่มีเพลงในคิวถัดไป'}
            </p>
          </div>
        </aside>
      )}

      {/* IDLE / YOUTUBE-STYLE UP NEXT END SCREEN — Pure White Studio */}
      {unlocked && !currentSong && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center overflow-y-auto bg-[#F7F7F5] px-6 py-10">
          {lastPlayedSong && !dismissedUpNext && upNextCards.length > 0 ? (
            <div
              data-testid="tv-upnext-grid"
              className="w-full max-w-5xl space-y-5"
            >
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-[0.08em] text-[#6E6C66] uppercase">
                    <span className="h-2 w-2 rounded-full bg-[#FA4616]" />
                    <span>แนะนำเพลงถัดไป</span>
                  </div>
                  <h2 className="mt-1 truncate text-xl font-semibold tracking-[-0.02em] text-[#141413]">
                    ต่อจาก &ldquo;{lastPlayedSong.title}&rdquo;
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => setDismissedUpNext(true)}
                  className="text-xs text-[#6E6C66] hover:text-[#141413] cursor-pointer"
                >
                  กลับหน้า Standby
                </button>
              </div>

              <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
                {upNextCards.slice(0, 6).map((song) => (
                  <button
                    key={song.videoId}
                    type="button"
                    onClick={() =>
                      socket.emit('queue:add', { song, priority: false })
                    }
                    className="group flex flex-col overflow-hidden rounded-xl border border-[#E6E5E0] bg-white text-left shadow-[0_2px_8px_rgba(0,0,0,0.03)] transition-all hover:-translate-y-0.5 hover:border-[#FA4616] hover:shadow-[0_10px_24px_rgba(0,0,0,0.08)] cursor-pointer"
                  >
                    <div className="relative aspect-video w-full overflow-hidden bg-[#EFEFEA]">
                      <img
                        src={song.thumbnail}
                        alt={song.title}
                        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                      />
                      <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] tabular-nums leading-none text-white">
                        {song.duration}
                      </span>
                      <span className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors group-hover:bg-black/25">
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-[#FA4616] px-3.5 py-1.5 text-xs font-semibold text-white opacity-0 shadow-md transition-all group-hover:opacity-100">
                          <Play className="h-3.5 w-3.5 fill-current" />
                          <span>ร้องเพลงนี้</span>
                        </span>
                      </span>
                    </div>
                    <div className="flex flex-1 flex-col justify-between p-3">
                      <p className="line-clamp-2 text-sm font-semibold leading-snug text-[#141413]">
                        {song.title}
                      </p>
                      <p className="mt-1.5 truncate text-xs text-[#6E6C66]">
                        {song.author}
                      </p>
                    </div>
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-between pt-1 text-xs text-[#9A9891]">
                <span>
                  เลือกเพลงจากหน้าจอควบคุม หรือคลิกการ์ดบนหน้าจอนี้เพื่อร้องต่อทันที
                </span>
                <a
                  href="https://chanakanit.vercel.app/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="transition-colors hover:text-[#FA4616]"
                >
                  by chanakanit.vercel.app
                </a>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center text-center">
              <div className="mb-4 flex items-center gap-2 text-xs font-semibold tracking-[0.08em] text-[#6E6C66] uppercase">
                <span className="h-2 w-2 rounded-full bg-[#FA4616]" />
                <span>Karaoke Display</span>
              </div>
              <h1 className="text-3xl font-semibold tracking-[-0.025em] text-[#141413]">
                พร้อมร้องคาราโอเกะ
              </h1>
              <p className="mt-2 max-w-md text-sm text-[#6E6C66]">
                เลือกเพลงจากหน้าจอควบคุมเพื่อเริ่มเล่นบนหน้าจอนี้
              </p>
              <div className="mt-8 flex items-center gap-2 text-xs text-[#9A9891]">
                <span>กด</span>
                <kbd className="rounded border border-[#E6E5E0] bg-white px-2 py-0.5 font-mono text-[#141413] shadow-[0_1px_1px_rgba(0,0,0,0.03)]">
                  F
                </kbd>
                <span>เพื่อสลับโหมดเต็มจอ</span>
              </div>
              <a
                href="https://chanakanit.vercel.app/"
                target="_blank"
                rel="noopener noreferrer"
                className="fixed bottom-5 text-[11px] text-[#9A9891] transition-colors hover:text-[#FA4616]"
              >
                by chanakanit.vercel.app
              </a>
            </div>
          )}
        </div>
      )}

      {/* LOADING / DOWNLOADING OVERLAY — Crisp White Studio */}
      {isLoadingSong && currentSong && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-white/96 px-6 text-center backdrop-blur-sm">
          <Loader2 className="mb-4 h-8 w-8 animate-spin text-[#FA4616]" />
          <p className="text-xs font-semibold tracking-[0.08em] text-[#B45309] uppercase">
            กำลังเตรียมวิดีโอไร้โฆษณา
          </p>
          <h2 className="mt-2 max-w-2xl text-2xl font-semibold tracking-[-0.02em] text-[#141413]">
            {currentSong.title}
          </h2>
          <p className="mt-1 text-sm text-[#6E6C66]">{currentSong.author}</p>
        </div>
      )}

      {/* ERROR + 3s AUTO-SKIP OVERLAY — Crisp White Studio */}
      {isErrorSong && currentSong && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-white/96 px-6 text-center backdrop-blur-sm">
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full border border-[#FECACA] bg-[#FEF2F2] text-[#DC2626]">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <h2 className="max-w-xl text-xl font-semibold tracking-[-0.02em] text-[#141413]">
            ไม่สามารถเล่นเพลงนี้ได้
          </h2>
          <p className="mt-1.5 max-w-lg text-sm text-[#B91C1C]">
            {currentSong.errorReason || 'เกิดข้อผิดพลาดในการเล่นวิดีโอ'}
          </p>
          <p className="mt-3 text-sm text-[#6E6C66]">
            กำลังข้ามไปเพลงถัดไปอัตโนมัติใน{' '}
            <span className="font-mono font-semibold tabular-nums text-[#141413]">
              {errorCountdown ?? ERROR_AUTO_SKIP_SECONDS}
            </span>{' '}
            วินาที...
          </p>
          <a
            href={`https://www.youtube.com/watch?v=${currentSong.videoId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-5 inline-flex items-center gap-2 rounded-lg border border-[#E6E5E0] bg-white px-4 py-2 text-xs font-medium text-[#141413] shadow-[0_1px_2px_rgba(0,0,0,0.04)] hover:bg-[#F7F7F5]"
          >
            <ExternalLink className="h-3.5 w-3.5 text-[#FA4616]" />
            <span>เปิดบน YouTube โดยตรง</span>
          </a>
        </div>
      )}

      {/* AUTOPLAY UNLOCK & FULLSCREEN START GATE — Clean White Studio */}
      {!unlocked && (
        <div className="absolute inset-0 z-40 flex flex-col items-center justify-center bg-[#F7F7F5] px-6 text-center">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E5E0] bg-white p-8 shadow-[0_8px_30px_rgba(0,0,0,0.05)]">
            <div className="mb-4 inline-flex items-center gap-2 text-xs font-semibold tracking-[0.08em] text-[#6E6C66] uppercase">
              <span className="h-2 w-2 rounded-full bg-[#FA4616]" />
              <span>Karaoke TV Player</span>
            </div>
            <h1 className="text-2xl font-semibold tracking-[-0.025em] text-[#141413]">
              พร้อมเชื่อมต่อจอทีวี
            </h1>
            <p className="mt-2 text-balance text-sm text-[#6E6C66]">
              คลิกปุ่มด้านล่าง 1 ครั้ง เพื่อปลดล็อกเสียง Autoplay และขยายเต็มจอ
            </p>
            <Button
              variant="accent"
              size="lg"
              onClick={handleUnlockStart}
              className="mt-6 h-11 w-full rounded-lg text-sm font-semibold"
            >
              <Play className="h-4 w-4 fill-current" />
              <span>เริ่มคาราโอเกะ (เปิดเสียง &amp; เต็มจอ)</span>
            </Button>
            <button
              type="button"
              onClick={() => setUnlocked(true)}
              className="mt-3 text-xs text-[#6E6C66] underline-offset-4 hover:text-[#141413] hover:underline cursor-pointer"
            >
              เปิดเสียงแบบไม่ขยายเต็มจอ
            </button>
            <div className="mt-6 flex items-center justify-center gap-1.5 border-t border-[#EFEFEA] pt-4 text-[11px] text-[#9A9891]">
              <Maximize2 className="h-3 w-3" />
              <span>กดปุ่ม F ได้ตลอดเวลาเพื่อสลับ Fullscreen</span>
            </div>
          </div>
          <a
            href="https://chanakanit.vercel.app/"
            target="_blank"
            rel="noopener noreferrer"
            className="mt-5 text-[11px] text-[#9A9891] transition-colors hover:text-[#FA4616]"
          >
            Built by chanakanit.vercel.app
          </a>
        </div>
      )}
    </div>
  );
}
