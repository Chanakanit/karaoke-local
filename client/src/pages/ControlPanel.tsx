import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  HardDrive,
  Loader2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Shuffle,
  SkipForward,
  Square,
  Trash2,
  Tv,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  getLastSyncedState,
  getLastTelemetry,
  getSocket,
} from '@/lib/socket';
import {
  cn,
  formatBytesToMB,
  formatTime,
  getProviderLabel,
  getStatusMeta,
} from '@/lib/utils';
import type {
  CacheStatsResponse,
  CookiesBrowser,
  HealthResponse,
  PlayerTelemetry,
  QueueItem,
  SearchProvider,
  SearchResult,
  StateSyncPayload,
} from '@/types';

const ADD_COOLDOWN_MS = 800;

interface RecommendationCategory {
  id: string;
  label: string;
}

const RECOMMENDATION_CATEGORIES: readonly RecommendationCategory[] = [
  { id: 'popular', label: 'ฮิตตลอดกาล' },
  { id: 'rock', label: 'ร็อกไทย' },
  { id: 'pop', label: 'ป๊อป / อินดี้' },
  { id: 'lukthung', label: 'ลูกทุ่ง' },
  { id: 'inter', label: 'สากล' },
  { id: 'random', label: 'สุ่มเพลง' },
] as const;

interface CachedRecCategory {
  provider: SearchProvider;
  results: SearchResult[];
  page: number;
  hasMore: boolean;
}

export default function ControlPanel() {
  const socket = useMemo(() => getSocket(), []);

  // Core synchronized state (hydrated immediately if state:sync arrived before mount)
  const [connected, setConnected] = useState(socket.connected);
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
  const [telemetry, setTelemetry] = useState<PlayerTelemetry>(
    () =>
      getLastTelemetry() ?? {
        uid: null,
        currentTime: 0,
        duration: 0,
        paused: true,
        volume: 100,
        mode: null,
      },
  );

  // Health & Offline cache
  const [healthOpen, setHealthOpen] = useState(false);
  const [healthInfo, setHealthInfo] = useState<HealthResponse | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStatsResponse>({
    totalSizeMB: 0,
    maxSizeMB: 1000,
    items: [],
    clearOnExit: true,
  });
  const [cacheFilter, setCacheFilter] = useState('');
  const [purgingCache, setPurgingCache] = useState(false);

  // Search & Autocomplete
  const [activeTab, setActiveTab] = useState<'search' | 'offline'>('search');
  const [query, setQuery] = useState('');
  const [karaokeAuto, setKaraokeAuto] = useState(true);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(-1);
  const [searching, setSearching] = useState(false);
  const [searchProvider, setSearchProvider] = useState<SearchProvider | null>(
    null,
  );
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [hasSearched, setHasSearched] = useState(false);

  // Recommended karaoke songs with Infinite Scroll pagination
  const [recCategory, setRecCategory] = useState<string>(
    RECOMMENDATION_CATEGORIES[0].id,
  );
  const [recResults, setRecResults] = useState<SearchResult[]>([]);
  const [recProvider, setRecProvider] = useState<SearchProvider | null>(null);
  const [recPage, setRecPage] = useState(0);
  const [recHasMore, setRecHasMore] = useState(true);
  const [loadingRecs, setLoadingRecs] = useState(true);
  const [loadingMoreRecs, setLoadingMoreRecs] = useState(false);
  const recCacheRef = useRef<Record<string, CachedRecCategory>>({});
  const recScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const recLoadingRef = useRef(false);
  const recAbortRef = useRef<AbortController | null>(null);
  const recReqSeqRef = useRef(0);

  // Up Next related karaoke cards (shown in Queue panel when queue is empty)
  const [lastPlayedSong, setLastPlayedSong] = useState<QueueItem | null>(null);
  const [relatedSongs, setRelatedSongs] = useState<SearchResult[]>([]);
  const [loadingRelated, setLoadingRelated] = useState(false);
  const relatedCacheRef = useRef<Record<string, SearchResult[]>>({});

  // Local UI feedback
  const [cooldownMap, setCooldownMap] = useState<Record<string, boolean>>({});
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [isSeeking, setIsSeeking] = useState(false);
  const [seekPreview, setSeekPreview] = useState(0);
  const [lastNonZeroVolume, setLastNonZeroVolume] = useState(100);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const volumeRef = useRef(100);
  const currentSongRef = useRef<QueueItem | null>(null);

  volumeRef.current = telemetry.volume;
  currentSongRef.current = state.currentSong;

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        const data = (await res.json()) as HealthResponse;
        setHealthInfo(data);
      }
    } catch {
      // ignore transient offline
    }
  }, []);

  const fetchCache = useCallback(async () => {
    try {
      const res = await fetch('/api/cache');
      if (res.ok) {
        const data = (await res.json()) as CacheStatsResponse;
        setCacheStats(data);
      }
    } catch {
      // ignore
    }
  }, []);

  // Socket subscriptions
  useEffect(() => {
    const onConnect = () => {
      setConnected(true);
      socket.emit('state:request');
      void fetchHealth();
      void fetchCache();
    };
    const onDisconnect = () => setConnected(false);
    const onStateSync = (payload: StateSyncPayload) => {
      setConnected(true);
      setState(payload);
      if (payload.currentSong?.status === 'ready') {
        void fetchCache();
      }
    };
    const onTelemetry = (payload: PlayerTelemetry) => {
      setTelemetry(payload);
      if (payload.volume > 0) {
        setLastNonZeroVolume(payload.volume);
      }
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('state:sync', onStateSync);
    socket.on('player:telemetry', onTelemetry);
    setConnected(socket.connected);

    // Hydrate from module-level cache in case initial state:sync arrived before effect ran
    const cachedState = getLastSyncedState();
    if (cachedState) {
      setConnected(true);
      setState(cachedState);
    }
    const cachedTelemetry = getLastTelemetry();
    if (cachedTelemetry) {
      setTelemetry(cachedTelemetry);
    }

    if (socket.connected) {
      socket.emit('state:request');
    }

    void fetchHealth();
    void fetchCache();

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('state:sync', onStateSync);
      socket.off('player:telemetry', onTelemetry);
    };
  }, [socket, fetchHealth, fetchCache]);

  // Close autocomplete dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        searchBoxRef.current &&
        !searchBoxRef.current.contains(e.target as Node)
      ) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Autocomplete with 250ms debounce
  useEffect(() => {
    const trimmed = query.trim();
    if (
      !trimmed ||
      trimmed.length < 2 ||
      /^https?:\/\//i.test(trimmed) ||
      /^(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(trimmed)
    ) {
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/suggest?q=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal },
        );
        if (res.ok) {
          const data = (await res.json()) as { suggestions?: string[] };
          const list = Array.isArray(data.suggestions) ? data.suggestions : [];
          setSuggestions(list);
          setActiveSuggestionIdx(-1);
          setShowSuggestions(list.length > 0);
        }
      } catch {
        // aborted or offline
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  // Fetch paginated recommendations (initial load OR append for Infinite Scroll) with stale-request cancellation
  const fetchRecommendationsPage = useCallback(
    async (categoryId: string, page: number, append: boolean) => {
      if (recLoadingRef.current && append) return;

      const isRandom = categoryId === 'random';
      if (!append) {
        recAbortRef.current?.abort();
        recReqSeqRef.current += 1;
      }
      const reqSeq = recReqSeqRef.current;

      if (!append && !isRandom) {
        const cached = recCacheRef.current[categoryId];
        if (cached) {
          setRecResults(cached.results);
          setRecProvider(cached.provider);
          setRecPage(cached.page);
          setRecHasMore(cached.hasMore);
          setLoadingRecs(false);
          setLoadingMoreRecs(false);
          recLoadingRef.current = false;
          return;
        }
      }

      const controller = new AbortController();
      recAbortRef.current = controller;
      recLoadingRef.current = true;
      if (append) setLoadingMoreRecs(true);
      else setLoadingRecs(true);

      try {
        const res = await fetch(
          `/api/recommendations?category=${encodeURIComponent(categoryId)}&page=${page}`,
          { signal: controller.signal },
        );
        if (reqSeq !== recReqSeqRef.current || controller.signal.aborted) {
          return;
        }
        if (res.ok) {
          const data = (await res.json()) as {
            provider: SearchProvider;
            results: SearchResult[];
            page: number;
            hasMore: boolean;
          };
          if (reqSeq !== recReqSeqRef.current || controller.signal.aborted) {
            return;
          }
          const incoming = Array.isArray(data.results) ? data.results : [];
          const hasMore = Boolean(data.hasMore) && incoming.length > 0;
          setRecProvider(data.provider);
          setRecPage(data.page);
          setRecHasMore(hasMore);

          setRecResults((prev) => {
            const base = append ? prev : [];
            const seen = new Set(base.map((item) => item.videoId));
            const merged = [...base];
            for (const item of incoming) {
              if (!seen.has(item.videoId)) {
                seen.add(item.videoId);
                merged.push(item);
              }
            }
            if (!isRandom && merged.length > 0 && data.provider !== 'cache') {
              recCacheRef.current[categoryId] = {
                provider: data.provider,
                results: merged,
                page: data.page,
                hasMore,
              };
            }
            return merged;
          });
        }
      } catch {
        if (reqSeq === recReqSeqRef.current && !controller.signal.aborted && !append) {
          setRecResults([]);
          setRecHasMore(false);
        }
      } finally {
        if (reqSeq === recReqSeqRef.current) {
          recLoadingRef.current = false;
          setLoadingRecs(false);
          setLoadingMoreRecs(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void fetchRecommendationsPage(recCategory, 0, false);
  }, [recCategory, fetchRecommendationsPage]);

  // Infinite Scroll observer for Recommended Songs grid
  useEffect(() => {
    if (hasSearched || activeTab !== 'search' || !recHasMore || loadingRecs) {
      return;
    }
    const sentinel = loadMoreSentinelRef.current;
    const root = recScrollContainerRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (
          entries[0]?.isIntersecting &&
          !recLoadingRef.current &&
          recHasMore
        ) {
          void fetchRecommendationsPage(recCategory, recPage + 1, true);
        }
      },
      { root, rootMargin: '220px' },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    hasSearched,
    activeTab,
    recCategory,
    recPage,
    recHasMore,
    loadingRecs,
    fetchRecommendationsPage,
  ]);

  // Remember the last played song so Up Next cards stay available even after playback finishes
  useEffect(() => {
    if (state.currentSong) {
      setLastPlayedSong(state.currentSong);
    }
  }, [state.currentSong]);

  const relatedSeedSong = state.currentSong ?? lastPlayedSong;

  // Fetch YouTube-style Up Next related karaoke songs whenever queue is empty
  useEffect(() => {
    if (state.queue.length > 0 || !relatedSeedSong) return;

    const vid = relatedSeedSong.videoId;
    const cached = relatedCacheRef.current[vid];
    if (cached) {
      setRelatedSongs(cached);
      setLoadingRelated(false);
      return;
    }

    const controller = new AbortController();
    setLoadingRelated(true);
    void (async () => {
      try {
        const params = new URLSearchParams({
          videoId: vid,
          title: relatedSeedSong.title,
          author: relatedSeedSong.author,
        });
        const res = await fetch(`/api/related?${params.toString()}`, {
          signal: controller.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as { results?: SearchResult[] };
          const list = Array.isArray(data.results) ? data.results : [];
          relatedCacheRef.current[vid] = list;
          setRelatedSongs(list);
        }
      } catch {
        // aborted or offline
      } finally {
        if (!controller.signal.aborted) {
          setLoadingRelated(false);
        }
      }
    })();

    return () => controller.abort();
  }, [
    state.queue.length,
    relatedSeedSong?.videoId,
    relatedSeedSong?.title,
    relatedSeedSong?.author,
  ]);

  // Search execution
  const runSearch = useCallback(
    async (rawText: string) => {
      const q = rawText.trim();
      if (!q) return;
      setShowSuggestions(false);
      setSearching(true);
      setHasSearched(true);
      try {
        const res = await fetch(
          `/api/search?q=${encodeURIComponent(q)}&karaoke=${karaokeAuto ? '1' : '0'}`,
        );
        if (res.ok) {
          const data = (await res.json()) as {
            provider: SearchProvider;
            results: SearchResult[];
          };
          setSearchProvider(data.provider);
          setSearchResults(Array.isArray(data.results) ? data.results : []);
        }
      } catch {
        showToast('ค้นหาไม่สำเร็จ — ลองเปิดแท็บคลัง Offline');
      } finally {
        setSearching(false);
      }
    },
    [karaokeAuto, showToast],
  );

  // Add to queue with 800ms per-videoId cooldown to prevent double-clicks
  const handleAddSong = useCallback(
    (song: SearchResult, priority = false) => {
      if (cooldownMap[song.videoId]) return;

      setCooldownMap((prev) => ({ ...prev, [song.videoId]: true }));
      socket.emit('queue:add', { song, priority });
      showToast(priority ? `แทรกคิว: ${song.title}` : `เพิ่มเข้าคิว: ${song.title}`);

      window.setTimeout(() => {
        setCooldownMap((prev) => {
          const next = { ...prev };
          delete next[song.videoId];
          return next;
        });
      }, ADD_COOLDOWN_MS);
    },
    [cooldownMap, socket, showToast],
  );

  const sendControl = useCallback(
    (
      type:
        | 'play'
        | 'pause'
        | 'toggle'
        | 'restart'
        | 'seek'
        | 'volume'
        | 'skip'
        | 'stop',
      value?: number,
    ) => {
      socket.emit('player:control', { type, value });
      if (type === 'volume' && typeof value === 'number') {
        setTelemetry((prev) => ({ ...prev, volume: value }));
        if (value > 0) setLastNonZeroVolume(value);
      }
      if (type === 'stop') {
        showToast('หยุดเล่นและเอาเพลงออกจาก Now Playing แล้ว');
      }
    },
    [socket, showToast],
  );

  // Keyboard shortcuts (disabled while focused inside input/textarea/select/contentEditable)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase();
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable ||
        target?.getAttribute('role') === 'combobox'
      ) {
        return;
      }

      if (e.key === '/') {
        e.preventDefault();
        setActiveTab('search');
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }

      if (e.code === 'Space' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        if (!currentSongRef.current) return;
        e.preventDefault();
        sendControl('toggle');
        return;
      }

      if (e.shiftKey && (e.key === 'N' || e.key === 'n')) {
        if (!currentSongRef.current) return;
        e.preventDefault();
        sendControl('skip');
        showToast('ข้ามเพลงปัจจุบัน');
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const nextVol = Math.min(100, Math.round(volumeRef.current + 5));
        sendControl('volume', nextVol);
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextVol = Math.max(0, Math.round(volumeRef.current - 5));
        sendControl('volume', nextVol);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sendControl, showToast]);

  const handleOpenTv = () => {
    window.open('/tv', 'karaoke-tv', 'noopener,noreferrer');
  };

  const handleForceIframeChange = (checked: boolean) => {
    socket.emit('config:update', { forceIframeMode: checked });
    showToast(
      checked ? 'เปิด Force IFrame Mode' : 'ปิด Force IFrame Mode (ใช้ Local MP4)',
    );
  };

  const handleCookiesChange = (value: string) => {
    const browser = (value === 'none' ? '' : value) as CookiesBrowser;
    socket.emit('config:update', { cookiesBrowser: browser });
    showToast(
      browser ? `ตั้ง Cookies Browser: ${browser}` : 'ปิดการใช้ Cookies Browser',
    );
  };

  const handleResetCircuit = () => {
    socket.emit('config:update', { resetCircuit: true });
    showToast('รีเซ็ต Circuit Breaker แล้ว');
  };

  const handlePurgeCache = async () => {
    setPurgingCache(true);
    try {
      const res = await fetch('/api/cache', { method: 'DELETE' });
      if (res.ok) {
        const data = (await res.json()) as {
          deletedCount: number;
          freedMB: number;
        };
        await fetchCache();
        showToast(
          data.deletedCount > 0
            ? `ลบแคชแล้ว ${data.deletedCount} เพลง (คืนพื้นที่ ${data.freedMB} MB)`
            : 'ไม่มีไฟล์แคชที่ลบได้ (กด "หยุด" หรือลบออกจากคิวก่อน)',
        );
      }
    } finally {
      setPurgingCache(false);
    }
  };

  const handleDeleteCachedSong = async (videoId: string, title: string) => {
    try {
      const res = await fetch(`/api/cache/${encodeURIComponent(videoId)}`, {
        method: 'DELETE',
      });
      if (res.status === 409) {
        showToast('เพลงนี้กำลังเล่นหรืออยู่ในคิว — กดหยุด/ลบจากคิวก่อน');
        return;
      }
      if (res.ok) {
        await fetchCache();
        showToast(`ลบแคชแล้ว: ${title}`);
      }
    } catch {
      showToast('ลบไฟล์แคชไม่สำเร็จ');
    }
  };

  const handleClearQueue = () => {
    socket.emit('queue:clear');
    showToast('ล้างคิวเพลงทั้งหมดแล้ว');
  };

  const isCircuitOpen =
    state.health.circuitOpenUntil !== null &&
    state.health.circuitOpenUntil > Date.now();
  const hasFailures = state.health.ytDlpFailures > 0 || isCircuitOpen;

  const binariesOk = Boolean(
    healthInfo?.binaries.ytDlp && healthInfo?.binaries.ffmpeg,
  );
  const healthDotColor = !connected
    ? 'bg-[#DC2626]'
    : isCircuitOpen || !binariesOk
      ? 'bg-[#D97706]'
      : 'bg-[#16A34A]';

  const filteredCacheItems = useMemo(() => {
    const f = cacheFilter.trim().toLowerCase();
    if (!f) return cacheStats.items;
    return cacheStats.items.filter(
      (i) =>
        i.title.toLowerCase().includes(f) ||
        i.author.toLowerCase().includes(f) ||
        i.videoId.toLowerCase().includes(f),
    );
  }, [cacheStats.items, cacheFilter]);

  const cacheUsagePct = Math.min(
    100,
    Math.round(
      (cacheStats.totalSizeMB / Math.max(1, cacheStats.maxSizeMB)) * 100,
    ),
  );
  const isCacheOverLimit = cacheStats.totalSizeMB >= cacheStats.maxSizeMB;

  const displayedTime = isSeeking ? seekPreview : telemetry.currentTime;
  const currentDuration = telemetry.duration > 0 ? telemetry.duration : 0;
  const currentStatusMeta = state.currentSong
    ? getStatusMeta(state.currentSong.status)
    : null;
  const activeVideoIds = useMemo(() => {
    const ids = new Set<string>();
    if (state.currentSong) ids.add(state.currentSong.videoId);
    for (const q of state.queue) ids.add(q.videoId);
    return ids;
  }, [state.currentSong, state.queue]);

  const activeProvider = hasSearched ? searchProvider : recProvider;
  const providerMeta = getProviderLabel(activeProvider);

  return (
    <TooltipProvider delayDuration={150}>
      <div className="flex h-screen flex-col overflow-hidden bg-[#F7F7F5] text-[#141413]">
        {/* Header Bar — Restrained White Studio Console */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[#E6E5E0] bg-white px-5 py-2.5">
          <div className="flex items-center gap-3">
            <div className="flex items-baseline gap-2">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-[#FA4616]" />
                <h1 className="text-[15px] font-semibold tracking-[-0.02em] text-[#141413]">
                  Karaoke
                </h1>
              </div>
              <a
                href="https://chanakanit.vercel.app/"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] font-normal text-[#9A9891] transition-colors hover:text-[#FA4616]"
              >
                by chanakanit
              </a>
            </div>

            <span className="h-4 w-px bg-[#E6E5E0]" />

            <Tooltip open={healthOpen} onOpenChange={setHealthOpen}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="System Health"
                  onClick={() => setHealthOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs text-[#6E6C66] transition-colors hover:bg-[#F2F2EE] hover:text-[#141413] cursor-pointer"
                >
                  <span
                    className={cn('h-2 w-2 rounded-full', healthDotColor)}
                  />
                  <span className="font-medium">
                    {!connected
                      ? 'Disconnected'
                      : isCircuitOpen
                        ? 'Circuit Open'
                        : 'Ready'}
                  </span>
                </button>
              </TooltipTrigger>
              <TooltipContent align="start" className="w-60 space-y-2">
                <div className="text-[11px] font-semibold tracking-wide text-[#6E6C66] uppercase">
                  System Health
                </div>
                <div className="grid grid-cols-2 gap-y-1.5 text-xs tabular-nums">
                  <span className="text-[#6E6C66]">Socket</span>
                  <span className="text-right font-medium text-[#141413]">
                    {connected ? 'Connected' : 'Offline'}
                  </span>
                  <span className="text-[#6E6C66]">Node.js</span>
                  <span className="text-right font-mono text-[#141413]">
                    {healthInfo?.binaries.node ?? '-'}
                  </span>
                  <span className="text-[#6E6C66]">yt-dlp</span>
                  <span className="text-right font-mono text-[#141413]">
                    {healthInfo?.binaries.ytDlp ?? 'Missing'}
                  </span>
                  <span className="text-[#6E6C66]">ffmpeg</span>
                  <span className="text-right font-medium text-[#141413]">
                    {healthInfo?.binaries.ffmpeg ? 'OK' : 'Missing'}
                  </span>
                  <span className="text-[#6E6C66]">yt-dlp fails</span>
                  <span className="text-right font-mono text-[#141413]">
                    {state.health.ytDlpFailures} / 3
                  </span>
                  <span className="text-[#6E6C66]">Search Tier</span>
                  <span className="text-right font-medium text-[#141413]">
                    {state.health.lastSearchProvider ?? '-'}
                  </span>
                </div>
                <div className="border-t border-[#EFEFEA] pt-1.5 text-[11px] text-[#9A9891]">
                  Built by{' '}
                  <a
                    href="https://chanakanit.vercel.app/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-[#141413] underline-offset-2 hover:text-[#FA4616] hover:underline"
                  >
                    chanakanit.vercel.app
                  </a>
                </div>
              </TooltipContent>
            </Tooltip>
          </div>

          {/* Right Controls: Grouped Ops Strip + Primary TV CTA */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex flex-wrap items-center gap-1 rounded-lg border border-[#E6E5E0] bg-[#F7F7F5] px-1.5 py-1">
              {/* Force IFrame Toggle */}
              <label
                htmlFor="force-iframe-switch"
                className="flex h-7 items-center gap-2 rounded-md px-2 text-xs transition-colors hover:bg-[#ECECE7] cursor-pointer select-none"
              >
                <span
                  className={cn(
                    'font-medium',
                    state.config.forceIframeMode
                      ? 'text-[#0369A1]'
                      : 'text-[#6E6C66]',
                  )}
                >
                  Force IFrame
                </span>
                <Switch
                  id="force-iframe-switch"
                  checked={state.config.forceIframeMode}
                  onCheckedChange={handleForceIframeChange}
                  aria-label="Force IFrame Mode"
                />
              </label>

              <span className="h-4 w-px bg-[#E2E1DB]" />

              {/* Cookies Browser Dropdown */}
              <Select
                value={state.config.cookiesBrowser || 'none'}
                onValueChange={handleCookiesChange}
              >
                <SelectTrigger
                  className="w-auto min-w-[136px] shrink-0 whitespace-nowrap"
                  aria-label="Cookies Browser"
                >
                  <SelectValue placeholder="Cookies: ปิด" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Cookies: ปิด</SelectItem>
                  <SelectItem value="chrome">Cookies: Chrome</SelectItem>
                  <SelectItem value="brave">Cookies: Brave</SelectItem>
                  <SelectItem value="firefox">Cookies: Firefox</SelectItem>
                  <SelectItem value="safari">Cookies: Safari</SelectItem>
                  <SelectItem value="edge">Cookies: Edge</SelectItem>
                </SelectContent>
              </Select>

              <span className="h-4 w-px bg-[#E2E1DB]" />

              {/* Reset Circuit Button */}
              <Button
                variant={hasFailures ? 'destructive' : 'ghost'}
                size="sm"
                className="h-7 px-2"
                onClick={handleResetCircuit}
                title="รีเซ็ตตัวนับความล้มเหลวของ yt-dlp Circuit Breaker"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                <span>Reset Circuit</span>
                {state.health.ytDlpFailures > 0 && (
                  <span className="rounded bg-[#DC2626]/15 px-1 font-mono text-[10px] tabular-nums text-[#B91C1C]">
                    {state.health.ytDlpFailures}
                  </span>
                )}
              </Button>

              <span className="h-4 w-px bg-[#E2E1DB]" />

              {/* Purge Cache Button */}
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2"
                disabled={purgingCache}
                onClick={handlePurgeCache}
                title="ลบไฟล์แคชที่ไม่ได้อยู่ในคิวปัจจุบัน"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>ล้างแคช</span>
                <span className="font-mono text-[10px] tabular-nums text-[#6E6C66]">
                  {cacheStats.totalSizeMB.toFixed(0)}MB
                </span>
              </Button>
            </div>

            {/* Single Primary CTA */}
            <Button
              variant="accent"
              size="default"
              className="h-9 px-3.5 font-medium"
              onClick={handleOpenTv}
            >
              <Tv className="h-3.5 w-3.5" />
              <span>เปิดจอทีวี (/tv)</span>
            </Button>
          </div>
        </header>

        {/* Main 60/40 Split Workspace */}
        <main className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[3fr_2fr]">
          {/* LEFT 60%: Clean White Search & Offline Library Sheet */}
          <section className="flex min-h-0 flex-col border-b border-[#E6E5E0] bg-white lg:border-r lg:border-b-0">
            <Tabs
              value={activeTab}
              onValueChange={(v) => {
                setActiveTab(v as 'search' | 'offline');
                if (v === 'offline') void fetchCache();
              }}
              className="flex min-h-0 flex-1 flex-col"
            >
              {/* Tabs Sub-bar */}
              <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#EFEFEA] px-5 py-3">
                <TabsList>
                  <TabsTrigger value="search">
                    <Search className="h-3.5 w-3.5" />
                    <span>ค้นหาเพลง</span>
                  </TabsTrigger>
                  <TabsTrigger value="offline">
                    <HardDrive className="h-3.5 w-3.5" />
                    <span>คลัง Offline</span>
                    <span className="ml-0.5 font-mono text-[10px] tabular-nums text-[#6E6C66]">
                      {cacheStats.items.length}
                    </span>
                  </TabsTrigger>
                </TabsList>

                {activeTab === 'search' && activeProvider && (
                  <Badge className={cn('text-[11px]', providerMeta.tone)}>
                    {providerMeta.label}
                  </Badge>
                )}

                {activeTab === 'offline' && (
                  <div className="flex items-center gap-2.5 text-xs">
                    <span
                      className={cn(
                        'font-mono tabular-nums',
                        isCacheOverLimit ? 'text-[#DC2626]' : 'text-[#6E6C66]',
                      )}
                    >
                      {cacheStats.totalSizeMB.toFixed(1)} / {cacheStats.maxSizeMB} MB
                    </span>
                    <div className="h-1.5 w-20 overflow-hidden rounded-full bg-[#ECECE7]">
                      <div
                        className={cn(
                          'h-full transition-all',
                          isCacheOverLimit ? 'bg-[#DC2626]' : 'bg-[#141413]',
                        )}
                        style={{ width: `${cacheUsagePct}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* TAB 1: SEARCH */}
              <TabsContent
                value="search"
                className="flex min-h-0 flex-1 flex-col"
              >
                <div className="shrink-0 space-y-2.5 border-b border-[#EFEFEA] px-5 py-4">
                  <div ref={searchBoxRef} className="relative">
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void runSearch(query);
                      }}
                      className="flex items-center gap-2"
                    >
                      <div className="relative flex-1">
                        <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#9A9891]" />
                        <Input
                          id="song-search-input"
                          name="songSearch"
                          ref={searchInputRef}
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                          onFocus={() => {
                            if (suggestions.length > 0) {
                              setShowSuggestions(true);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (!showSuggestions || suggestions.length === 0)
                              return;
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              setActiveSuggestionIdx((idx) =>
                                idx < suggestions.length - 1 ? idx + 1 : 0,
                              );
                            } else if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              setActiveSuggestionIdx((idx) =>
                                idx > 0 ? idx - 1 : suggestions.length - 1,
                              );
                            } else if (
                              e.key === 'Enter' &&
                              activeSuggestionIdx >= 0
                            ) {
                              e.preventDefault();
                              const chosen = suggestions[activeSuggestionIdx];
                              setQuery(chosen);
                              setShowSuggestions(false);
                              void runSearch(chosen);
                            } else if (e.key === 'Escape') {
                              setShowSuggestions(false);
                            }
                          }}
                          placeholder="ชื่อเพลง ศิลปิน หรือวางลิงก์ YouTube..."
                          className="h-10 rounded-lg bg-[#FAFAF8] pl-10 pr-9 text-sm focus-visible:bg-white"
                        />
                        {query.length > 0 ? (
                          <button
                            type="button"
                            aria-label="Clear search"
                            onClick={() => {
                              setQuery('');
                              setSuggestions([]);
                              setShowSuggestions(false);
                              setHasSearched(false);
                              setSearchResults([]);
                              setSearchProvider(null);
                              searchInputRef.current?.focus();
                            }}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[#9A9891] hover:bg-[#F2F2EE] hover:text-[#141413] cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        ) : (
                          <kbd className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 rounded border border-[#E6E5E0] bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#9A9891] sm:inline">
                            /
                          </kbd>
                        )}
                      </div>
                      <Button
                        type="submit"
                        variant="default"
                        disabled={searching || !query.trim()}
                        className="h-10 rounded-lg px-4 text-sm"
                      >
                        {searching ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <span>ค้นหา</span>
                        )}
                      </Button>
                    </form>

                    {/* Autocomplete Dropdown */}
                    {showSuggestions && suggestions.length > 0 && (
                      <ul
                        role="listbox"
                        className="absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-lg border border-[#E6E5E0] bg-white py-1 shadow-[0_12px_32px_rgba(0,0,0,0.08)]"
                      >
                        {suggestions.map((item, idx) => (
                          <li key={item}>
                            <button
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                setQuery(item);
                                setShowSuggestions(false);
                                void runSearch(item);
                              }}
                              className={cn(
                                'flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-sm transition-colors cursor-pointer',
                                idx === activeSuggestionIdx
                                  ? 'bg-[#F5F5F2] text-[#141413]'
                                  : 'text-[#141413]/90 hover:bg-[#FAFAF8]',
                              )}
                            >
                              <Search className="h-3.5 w-3.5 shrink-0 text-[#9A9891]" />
                              <span className="truncate">{item}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* Auto-karaoke toggle + subtle shortcut reference */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <label
                      htmlFor="auto-karaoke-switch"
                      className="flex items-center gap-2 text-[#6E6C66] cursor-pointer select-none"
                    >
                      <Switch
                        id="auto-karaoke-switch"
                        checked={karaokeAuto}
                        onCheckedChange={setKaraokeAuto}
                      />
                      <span>เติมคำว่า &ldquo;คาราโอเกะ&rdquo; อัตโนมัติ</span>
                    </label>
                    <div className="hidden items-center gap-3 text-[11px] text-[#9A9891] sm:flex">
                      <span>Space เล่น/พัก</span>
                      <span>Shift+N ข้าม</span>
                      <span>↑↓ เสียง</span>
                    </div>
                  </div>
                </div>

                {/* Results / 2-Column Big-Image Recommendations with Infinite Scroll */}
                <div
                  ref={recScrollContainerRef}
                  className="min-h-0 flex-1 overflow-y-auto"
                >
                  {hasSearched ? (
                    searching ? (
                      <div className="flex h-48 items-center justify-center gap-2 text-sm text-[#6E6C66]">
                        <Loader2 className="h-4 w-4 animate-spin text-[#FA4616]" />
                        <span>กำลังค้นหา...</span>
                      </div>
                    ) : searchResults.length === 0 ? (
                      <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 text-center">
                        <p className="text-sm font-medium text-[#141413]">
                          ไม่พบเพลงที่ตรงกับคำค้น
                        </p>
                        <p className="mt-1 text-xs text-[#9A9891]">
                          ลองเปลี่ยนคำค้น หรือปิดการเติมคำว่า &ldquo;คาราโอเกะ&rdquo;
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            setQuery('');
                            setHasSearched(false);
                            setSearchResults([]);
                            setSearchProvider(null);
                          }}
                          className="mt-3 text-xs font-medium text-[#FA4616] hover:underline cursor-pointer"
                        >
                          กลับไปดูเพลงแนะนำ
                        </button>
                      </div>
                    ) : (
                      <div className="divide-y divide-[#EFEFEA]">
                        {searchResults.map((song) => {
                          const cooling = Boolean(cooldownMap[song.videoId]);
                          return (
                            <div
                              key={song.videoId}
                              className="group flex items-center gap-4 px-5 py-3 transition-colors hover:bg-[#FAFAF8]"
                            >
                              <div className="relative aspect-video w-36 shrink-0 overflow-hidden rounded-lg bg-[#EFEFEA]">
                                <img
                                  src={song.thumbnail}
                                  alt={song.title}
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                                <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] tabular-nums leading-none text-white">
                                  {song.duration}
                                </span>
                              </div>

                              <div className="min-w-0 flex-1">
                                <p
                                  className="line-clamp-2 text-sm font-medium leading-snug text-[#141413]"
                                  title={song.title}
                                >
                                  {song.title}
                                </p>
                                <p className="mt-1 truncate text-xs text-[#6E6C66]">
                                  {song.author}
                                </p>
                              </div>

                              <div className="flex shrink-0 items-center gap-1.5">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={cooling}
                                  onClick={() => handleAddSong(song, true)}
                                  title="แทรกเป็นคิวถัดไปทันที"
                                >
                                  <Zap className="h-3 w-3 text-[#FA4616]" />
                                  <span className="hidden sm:inline">แทรกคิว</span>
                                </Button>
                                <Button
                                  size="sm"
                                  variant={cooling ? 'secondary' : 'default'}
                                  disabled={cooling}
                                  onClick={() => handleAddSong(song, false)}
                                  title="ต่อท้ายคิว"
                                >
                                  {cooling ? (
                                    <Check className="h-3.5 w-3.5 text-[#16A34A]" />
                                  ) : (
                                    <Plus className="h-3.5 w-3.5" />
                                  )}
                                  <span>{cooling ? 'เพิ่มแล้ว' : 'ต่อคิว'}</span>
                                </Button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )
                  ) : (
                    <div>
                      {/* Recommended Songs Header & Category Filter Strip */}
                      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-[#EFEFEA] bg-white/95 px-5 py-2.5 backdrop-blur-sm">
                        <span className="text-[11px] font-semibold tracking-[0.06em] text-[#6E6C66] uppercase">
                          เพลงแนะนำ
                        </span>
                        <div className="flex flex-wrap items-center gap-1">
                          {RECOMMENDATION_CATEGORIES.map((cat) => {
                            const active = recCategory === cat.id;
                            const isRandomCat = cat.id === 'random';
                            return (
                              <button
                                key={cat.id}
                                type="button"
                                onClick={() => {
                                  recScrollContainerRef.current?.scrollTo({
                                    top: 0,
                                    behavior: 'smooth',
                                  });
                                  if (isRandomCat && active) {
                                    void fetchRecommendationsPage(
                                      'random',
                                      0,
                                      false,
                                    );
                                  } else {
                                    setRecCategory(cat.id);
                                  }
                                }}
                                title={
                                  isRandomCat
                                    ? 'กดซ้ำเพื่อสุ่มเพลงชุดใหม่ได้เรื่อยๆ'
                                    : undefined
                                }
                                className={cn(
                                  'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer',
                                  active
                                    ? isRandomCat
                                      ? 'bg-[#FA4616] text-white hover:bg-[#E03A0E]'
                                      : 'bg-[#141413] text-white'
                                    : 'text-[#6E6C66] hover:bg-[#F2F2EE] hover:text-[#141413]',
                                )}
                              >
                                {isRandomCat && (
                                  <Shuffle className="h-3 w-3" />
                                )}
                                <span>
                                  {isRandomCat && active
                                    ? 'สุ่มอีก'
                                    : cat.label}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {loadingRecs ? (
                        <div className="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2">
                          {Array.from({ length: 6 }).map((_, idx) => (
                            <div
                              key={idx}
                              className="overflow-hidden rounded-xl border border-[#EFEFEA] bg-white"
                            >
                              <div className="aspect-video w-full animate-pulse bg-[#F2F2EE]" />
                              <div className="space-y-2 p-3">
                                <div className="h-4 w-4/5 animate-pulse rounded bg-[#F2F2EE]" />
                                <div className="h-3 w-1/2 animate-pulse rounded bg-[#F5F5F2]" />
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : recResults.length === 0 ? (
                        <div className="flex h-48 flex-col items-center justify-center px-6 text-center">
                          <p className="text-sm font-medium text-[#141413]">
                            โหลดเพลงแนะนำไม่สำเร็จ
                          </p>
                          <p className="mt-1 text-xs text-[#9A9891]">
                            ลองพิมพ์ค้นหาด้านบน หรือเปิดแท็บคลัง Offline
                          </p>
                        </div>
                      ) : (
                        <div className="p-5">
                          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                            {recResults.map((song) => {
                              const cooling = Boolean(cooldownMap[song.videoId]);
                              return (
                                <article
                                  key={song.videoId}
                                  className="group flex flex-col overflow-hidden rounded-xl border border-[#E6E5E0] bg-white transition-all hover:border-[#D4D3CC] hover:shadow-[0_6px_20px_rgba(0,0,0,0.05)]"
                                >
                                  <div className="relative aspect-video w-full overflow-hidden bg-[#EFEFEA]">
                                    <img
                                      src={song.thumbnail}
                                      alt={song.title}
                                      loading="lazy"
                                      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                                    />
                                    <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] tabular-nums leading-none text-white">
                                      {song.duration}
                                    </span>
                                  </div>

                                  <div className="flex flex-1 flex-col justify-between gap-2.5 p-3">
                                    <div className="min-w-0">
                                      <p
                                        className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-[#141413]"
                                        title={song.title}
                                      >
                                        {song.title}
                                      </p>
                                      <p className="mt-0.5 truncate text-xs text-[#6E6C66]">
                                        {song.author}
                                      </p>
                                    </div>

                                    <div className="flex items-center justify-end gap-1.5 pt-1">
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        disabled={cooling}
                                        onClick={() => handleAddSong(song, true)}
                                        title="แทรกเป็นคิวถัดไปทันที"
                                      >
                                        <Zap className="h-3 w-3 text-[#FA4616]" />
                                        <span>แทรกคิว</span>
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant={cooling ? 'secondary' : 'default'}
                                        disabled={cooling}
                                        onClick={() =>
                                          handleAddSong(song, false)
                                        }
                                        title="ต่อท้ายคิว"
                                      >
                                        {cooling ? (
                                          <Check className="h-3.5 w-3.5 text-[#16A34A]" />
                                        ) : (
                                          <Plus className="h-3.5 w-3.5" />
                                        )}
                                        <span>
                                          {cooling ? 'เพิ่มแล้ว' : 'ต่อคิว'}
                                        </span>
                                      </Button>
                                    </div>
                                  </div>
                                </article>
                              );
                            })}
                          </div>

                          {/* Infinite Scroll Sentinel */}
                          <div
                            ref={loadMoreSentinelRef}
                            className="flex items-center justify-center py-5"
                          >
                            {loadingMoreRecs ? (
                              <div className="flex items-center gap-2 text-xs text-[#6E6C66]">
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#FA4616]" />
                                <span>กำลังโหลดเพลงเพิ่ม...</span>
                              </div>
                            ) : recHasMore ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  void fetchRecommendationsPage(
                                    recCategory,
                                    recPage + 1,
                                    true,
                                  )
                                }
                              >
                                โหลดเพลงเพิ่ม
                              </Button>
                            ) : (
                              <span className="text-[11px] text-[#9A9891]">
                                แสดงครบแล้ว ({recResults.length} เพลง)
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </TabsContent>

              {/* TAB 2: OFFLINE CACHED LIBRARY */}
              <TabsContent
                value="offline"
                className="flex min-h-0 flex-1 flex-col"
              >
                <div className="shrink-0 space-y-2 border-b border-[#EFEFEA] px-5 py-3">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#9A9891]" />
                    <Input
                      id="offline-filter-input"
                      name="offlineFilter"
                      value={cacheFilter}
                      onChange={(e) => setCacheFilter(e.target.value)}
                      placeholder="กรองเพลงที่แคชไว้บนเครื่อง..."
                      className="h-9 bg-[#FAFAF8] pl-9 text-xs focus-visible:bg-white"
                    />
                  </div>
                  {cacheStats.clearOnExit && (
                    <p className="text-[11px] text-[#9A9891]">
                      แคชจะถูกล้างอัตโนมัติเมื่อปิดเซิร์ฟเวอร์ และจำกัดไม่เกิน{' '}
                      {cacheStats.maxSizeMB} MB ระหว่างใช้งาน
                    </p>
                  )}
                  {isCacheOverLimit && (
                    <div className="mt-2.5 flex items-center gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-1.5 text-xs text-[#B91C1C]">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        ขนาดแคชเกิน {cacheStats.maxSizeMB} MB — กด &ldquo;ล้างแคช&rdquo; ด้านบนเพื่อคืนพื้นที่
                      </span>
                    </div>
                  )}
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto">
                  {filteredCacheItems.length === 0 ? (
                    <div className="flex h-48 flex-col items-center justify-center px-6 text-center">
                      <p className="text-sm font-medium text-[#141413]">
                        {cacheStats.items.length === 0
                          ? 'ยังไม่มีเพลงในคลัง Offline'
                          : 'ไม่พบเพลงที่ตรงกับคำกรอง'}
                      </p>
                      <p className="mt-1 text-xs text-[#9A9891]">
                        เพลงที่ดาวน์โหลดสำเร็จจะถูกเก็บไว้ที่นี่เพื่อร้องซ้ำได้ทันที
                      </p>
                    </div>
                  ) : (
                    <div className="divide-y divide-[#EFEFEA]">
                      {filteredCacheItems.map((item) => {
                        const cooling = Boolean(cooldownMap[item.videoId]);
                        const inUse = activeVideoIds.has(item.videoId);
                        return (
                          <div
                            key={item.videoId}
                            className="flex items-center gap-3.5 px-5 py-3 transition-colors hover:bg-[#FAFAF8]"
                          >
                            <div className="relative h-12 w-20 shrink-0 overflow-hidden rounded-md bg-[#EFEFEA]">
                              <img
                                src={item.thumbnail}
                                alt={item.title}
                                loading="lazy"
                                className="h-full w-full object-cover"
                              />
                              <span className="absolute bottom-1 right-1 rounded bg-black/75 px-1 py-0.5 font-mono text-[10px] tabular-nums leading-none text-white">
                                {item.duration}
                              </span>
                            </div>

                            <div className="min-w-0 flex-1">
                              <p className="truncate text-[13.5px] font-medium text-[#141413]">
                                {item.title}
                              </p>
                              <div className="mt-0.5 flex items-center gap-2 text-xs text-[#6E6C66]">
                                <span className="truncate">{item.author}</span>
                                <span className="text-[#D4D3CC]">•</span>
                                <span className="font-mono tabular-nums text-[#15803D]">
                                  {formatBytesToMB(item.sizeBytes)}
                                </span>
                                {inUse && (
                                  <>
                                    <span className="text-[#D4D3CC]">•</span>
                                    <span className="text-[11px] text-[#FA4616]">
                                      กำลังใช้งาน
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={cooling}
                                onClick={() => handleAddSong(item, true)}
                              >
                                <Zap className="h-3 w-3 text-[#FA4616]" />
                                <span>แทรกคิว</span>
                              </Button>
                              <Button
                                size="sm"
                                variant="default"
                                disabled={cooling}
                                onClick={() => handleAddSong(item, false)}
                              >
                                <Plus className="h-3.5 w-3.5" />
                                <span>ต่อคิว</span>
                              </Button>
                              <Button
                                size="icon-sm"
                                variant="ghost"
                                disabled={inUse}
                                onClick={() =>
                                  void handleDeleteCachedSong(
                                    item.videoId,
                                    item.title,
                                  )
                                }
                                title={
                                  inUse
                                    ? 'หยุดเล่นหรือลบออกจากคิวก่อนลบไฟล์'
                                    : 'ลบไฟล์แคชเพลงนี้'
                                }
                                aria-label="Delete cached song"
                                className="hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </TabsContent>
            </Tabs>
          </section>

          {/* RIGHT 40%: Tactile Studio Deck (Now Playing + Queue) */}
          <section className="flex min-h-0 flex-col bg-[#F7F7F5]">
            {/* Now Playing Card */}
            <div className="shrink-0 p-4 pb-3">
              <div className="rounded-xl border border-[#E6E5E0] bg-white p-4 shadow-[0_1px_3px_rgba(0,0,0,0.03)]">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold tracking-[0.06em] text-[#9A9891] uppercase">
                    Now Playing
                  </span>
                  {state.currentSong && currentStatusMeta && (
                    <div className="flex items-center gap-2">
                      <span className="rounded bg-[#F2F2EE] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#6E6C66]">
                        {state.currentSong.status === 'downloading' &&
                        telemetry.mode === 'iframe'
                          ? 'IFrame → MP4'
                          : state.currentSong.playbackMode === 'iframe'
                            ? 'IFrame'
                            : 'MP4'}
                      </span>
                      <Badge className={currentStatusMeta.badgeClass}>
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            currentStatusMeta.dotClass,
                          )}
                        />
                        <span>{currentStatusMeta.label}</span>
                      </Badge>
                    </div>
                  )}
                </div>

                {state.currentSong ? (
                  <div className="space-y-3.5">
                    <div className="flex items-center gap-3.5">
                      <div className="relative h-14 w-24 shrink-0 overflow-hidden rounded-md bg-[#EFEFEA] ring-1 ring-black/5">
                        <img
                          src={state.currentSong.thumbnail}
                          alt={state.currentSong.title}
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h2
                          className="line-clamp-2 text-[14.5px] font-semibold leading-snug tracking-[-0.01em] text-[#141413]"
                          title={state.currentSong.title}
                        >
                          {state.currentSong.title}
                        </h2>
                        <p className="mt-0.5 truncate text-xs text-[#6E6C66]">
                          {state.currentSong.author}
                        </p>
                      </div>
                    </div>

                    {state.currentSong.status === 'error' && (
                      <div className="flex items-center gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-1.5 text-xs text-[#B91C1C]">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">
                          {state.currentSong.errorReason || 'เล่นเพลงไม่สำเร็จ'}
                        </span>
                      </div>
                    )}

                    {/* Seek Timeline */}
                    <div className="space-y-1">
                      <Slider
                        value={[
                          currentDuration > 0
                            ? Math.min(displayedTime, currentDuration)
                            : 0,
                        ]}
                        max={currentDuration > 0 ? currentDuration : 100}
                        step={1}
                        disabled={currentDuration <= 0}
                        aria-label="Seek timeline"
                        onValueChange={(vals) => {
                          setIsSeeking(true);
                          setSeekPreview(vals[0] ?? 0);
                        }}
                        onValueCommit={(vals) => {
                          const target = vals[0] ?? 0;
                          setIsSeeking(false);
                          sendControl('seek', target);
                        }}
                      />
                      <div className="flex items-center justify-between font-mono text-[11px] tabular-nums text-[#9A9891]">
                        <span>{formatTime(displayedTime)}</span>
                        <span>
                          {currentDuration > 0
                            ? formatTime(currentDuration)
                            : state.currentSong.duration}
                        </span>
                      </div>
                    </div>

                    {/* Transport & Volume */}
                    <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[#F2F2EE] pt-3">
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="outline"
                          size="icon"
                          onClick={() => sendControl('restart')}
                          title="เริ่มเพลงใหม่"
                          aria-label="Restart"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </Button>

                        <Button
                          variant="default"
                          size="default"
                          className="h-8 min-w-[82px]"
                          onClick={() => sendControl('toggle')}
                          title="เล่น / พัก (Space)"
                          aria-label={telemetry.paused ? 'Play' : 'Pause'}
                        >
                          {telemetry.paused ? (
                            <>
                              <Play className="h-3.5 w-3.5 fill-current" />
                              <span>เล่น</span>
                            </>
                          ) : (
                            <>
                              <Pause className="h-3.5 w-3.5 fill-current" />
                              <span>พัก</span>
                            </>
                          )}
                        </Button>

                        <Button
                          variant="outline"
                          size="default"
                          className="h-8"
                          onClick={() => sendControl('skip')}
                          title="ข้ามไปเพลงถัดไป (Shift+N)"
                          aria-label="Skip"
                        >
                          <SkipForward className="h-3.5 w-3.5" />
                          <span>ข้าม</span>
                        </Button>

                        <Button
                          variant="outline"
                          size="icon"
                          onClick={() => sendControl('stop')}
                          title="หยุดเล่นและเอาเพลงออกจาก Now Playing"
                          aria-label="Stop and eject current song"
                          className="hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                        >
                          <Square className="h-3 w-3 fill-current" />
                        </Button>
                      </div>

                      {/* Volume */}
                      <div className="flex w-36 items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            sendControl(
                              'volume',
                              telemetry.volume > 0 ? 0 : lastNonZeroVolume || 100,
                            )
                          }
                          aria-label="Mute toggle"
                          className="text-[#6E6C66] transition-colors hover:text-[#141413] cursor-pointer"
                        >
                          {telemetry.volume <= 0 ? (
                            <VolumeX className="h-4 w-4 text-[#DC2626]" />
                          ) : (
                            <Volume2 className="h-4 w-4" />
                          )}
                        </button>
                        <Slider
                          value={[telemetry.volume]}
                          max={100}
                          step={1}
                          aria-label="Volume"
                          onValueChange={(vals) =>
                            sendControl('volume', vals[0] ?? 100)
                          }
                        />
                        <span className="w-8 text-right font-mono text-[11px] tabular-nums text-[#6E6C66]">
                          {Math.round(telemetry.volume)}%
                        </span>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex h-[116px] flex-col items-center justify-center text-center">
                    <p className="text-sm font-medium text-[#141413]">
                      ยังไม่มีเพลงที่กำลังเล่น
                    </p>
                    <p className="mt-1 text-xs text-[#9A9891]">
                      เพิ่มเพลงจากด้านซ้ายเพื่อเริ่มร้องทันที
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Upcoming Queue */}
            <div className="flex min-h-0 flex-1 flex-col px-4 pb-4">
              <div className="mb-2 flex shrink-0 items-center justify-between px-1">
                <span className="text-[11px] font-semibold tracking-[0.06em] text-[#6E6C66] uppercase">
                  คิวเพลงถัดไป
                </span>
                <div className="flex items-center gap-2">
                  {state.queue.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearQueue}
                      className="text-[11px] font-medium text-[#6E6C66] transition-colors hover:text-[#DC2626] cursor-pointer"
                    >
                      ล้างคิว
                    </button>
                  )}
                  <span className="font-mono text-[11px] tabular-nums text-[#9A9891]">
                    {state.queue.length} เพลง
                  </span>
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-[#E6E5E0] bg-white shadow-[0_1px_2px_rgba(0,0,0,0.02)]">
                {state.queue.length === 0 ? (
                  relatedSeedSong && (loadingRelated || relatedSongs.length > 0) ? (
                    <div className="p-3">
                      <div className="mb-2.5 flex items-center justify-between gap-2 px-0.5">
                        <p className="text-[11px] font-semibold tracking-[0.04em] text-[#141413]">
                          แนะนำเพลงถัดไป (Up Next)
                        </p>
                      </div>

                      {loadingRelated ? (
                        <div className="grid grid-cols-2 gap-2.5">
                          {Array.from({ length: 4 }).map((_, idx) => (
                            <div key={idx} className="space-y-1.5">
                              <div className="aspect-video w-full animate-pulse rounded-lg bg-[#F2F2EE]" />
                              <div className="h-3 w-4/5 animate-pulse rounded bg-[#F2F2EE]" />
                              <div className="h-2.5 w-1/2 animate-pulse rounded bg-[#F5F5F2]" />
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-2.5">
                          {relatedSongs.slice(0, 6).map((song) => {
                            const cooling = Boolean(cooldownMap[song.videoId]);
                            return (
                              <button
                                key={song.videoId}
                                type="button"
                                disabled={cooling}
                                onClick={() => handleAddSong(song, false)}
                                title={`เพิ่มเข้าคิว: ${song.title}`}
                                className="group flex flex-col overflow-hidden rounded-lg border border-[#EFEFEA] bg-[#FAFAF8] text-left transition-all hover:border-[#D4D3CC] hover:bg-white hover:shadow-[0_2px_8px_rgba(0,0,0,0.05)] disabled:opacity-50 cursor-pointer"
                              >
                                <div className="relative aspect-video w-full overflow-hidden bg-[#EFEFEA]">
                                  <img
                                    src={song.thumbnail}
                                    alt={song.title}
                                    loading="lazy"
                                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                                  />
                                  <span className="absolute bottom-1 right-1 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] tabular-nums leading-none text-white">
                                    {song.duration}
                                  </span>
                                  <span className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors group-hover:bg-black/25">
                                    <span className="inline-flex translate-y-1 items-center gap-1 rounded-full bg-[#141413]/90 px-2.5 py-1 text-[10px] font-medium text-white opacity-0 shadow-sm transition-all group-hover:translate-y-0 group-hover:opacity-100">
                                      <Plus className="h-3 w-3" />
                                      <span>{state.currentSong ? 'ต่อคิว' : 'ร้องเลย'}</span>
                                    </span>
                                  </span>
                                </div>
                                <div className="flex flex-1 flex-col justify-between p-2">
                                  <p className="line-clamp-2 text-[11.5px] font-medium leading-snug text-[#141413]">
                                    {song.title}
                                  </p>
                                  <p className="mt-1 truncate text-[10.5px] text-[#6E6C66]">
                                    {song.author}
                                  </p>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex h-full min-h-[140px] flex-col items-center justify-center px-6 text-center">
                      <p className="text-xs font-medium text-[#6E6C66]">
                        คิวว่างอยู่
                      </p>
                      <p className="mt-1 text-[11px] text-[#9A9891]">
                        ระบบ Pre-fetch เพลงปัจจุบัน + 2 คิวถัดไปอัตโนมัติ
                      </p>
                    </div>
                  )
                ) : (
                  <div className="divide-y divide-[#EFEFEA]">
                    {state.queue.map((item, idx) => {
                      const statusMeta = getStatusMeta(item.status);
                      return (
                        <div
                          key={item.uid}
                          className="flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-[#FAFAF8]"
                        >
                          <span
                            className={cn(
                              'w-5 shrink-0 text-center font-mono text-xs tabular-nums',
                              idx === 0
                                ? 'font-semibold text-[#FA4616]'
                                : 'text-[#9A9891]',
                            )}
                          >
                            {String(idx + 1).padStart(2, '0')}
                          </span>

                          <div className="relative h-10 w-16 shrink-0 overflow-hidden rounded bg-[#EFEFEA]">
                            <img
                              src={item.thumbnail}
                              alt={item.title}
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          </div>

                          <div className="min-w-0 flex-1">
                            <p
                              className="truncate text-xs font-medium text-[#141413]"
                              title={item.title}
                            >
                              {item.title}
                            </p>
                            <div className="mt-1 flex items-center gap-2 text-[11px]">
                              <span
                                className={cn(
                                  'inline-flex items-center gap-1.5 font-medium',
                                  statusMeta.textClass,
                                )}
                              >
                                <span
                                  className={cn(
                                    'h-1.5 w-1.5 rounded-full',
                                    statusMeta.dotClass,
                                  )}
                                />
                                <span>{statusMeta.label}</span>
                              </span>
                              <span className="text-[#D4D3CC]">•</span>
                              <span className="font-mono tabular-nums text-[#9A9891]">
                                {item.duration}
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-0.5">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              disabled={idx === 0}
                              onClick={() =>
                                socket.emit('queue:reorder', {
                                  fromIndex: idx,
                                  toIndex: idx - 1,
                                })
                              }
                              title="เลื่อนขึ้น"
                              aria-label="Move up"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              disabled={idx === state.queue.length - 1}
                              onClick={() =>
                                socket.emit('queue:reorder', {
                                  fromIndex: idx,
                                  toIndex: idx + 1,
                                })
                              }
                              title="เลื่อนลง"
                              aria-label="Move down"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() =>
                                socket.emit('queue:remove', { uid: item.uid })
                              }
                              title="ลบออกจากคิว"
                              aria-label="Remove from queue"
                              className="hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </section>
        </main>

        {/* Minimal crisp studio toast */}
        {toastMsg && (
          <div
            role="status"
            className="pointer-events-none fixed bottom-4 left-5 z-50 rounded-lg border border-[#E6E5E0] bg-[#141413] px-3.5 py-2 text-xs font-medium text-white shadow-[0_8px_24px_rgba(0,0,0,0.16)]"
          >
            {toastMsg}
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}
