import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collection, doc, onSnapshot, query, where } from 'firebase/firestore';
import {
  Check,
  Disc3,
  Film,
  HardDrive,
  Laptop,
  ListMusic,
  Lock,
  Menu,
  MessageCircle,
  Mic2,
  Music,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Search,
  ShieldCheck,
  Smartphone,
  Usb,
  X,
} from 'lucide-react';
import { db } from './lib/firebase';
import { formatDuration, formatTrackNumber } from './lib/format';
import { saveVisitorToken, TAB_ID, visitorFetch } from './lib/visitor';
import type { CatalogTrack, VisitorTrackStatus } from './types/catalog';
import { TrackCard } from './components/TrackCard';
import { AdminPanel } from './components/AdminPanel';
import heroBoothImg from './assets/images/hero_dj_booth_1795526803555.jpg';
import fallbackCoverImg from './assets/images/fallback_vinyl_cover_1795526805057.jpg';

const CATALOG_PAGE_SIZE = 60;

type ViewMode = 'catalog' | 'admin';
type FilterMode = 'all' | 'available' | 'consumed';
type PendriveCapacity = '16GB' | '32GB' | '64GB' | '128GB' | 'DISPOSITIVO';

const PENDRIVE_PRICING: Record<
  '16GB' | '32GB',
  { label: string; basePrice: number; customAddon: number }
> = {
  '16GB': { label: '16 GB', basePrice: 25000, customAddon: 5000 },
  '32GB': { label: '32 GB', basePrice: 30000, customAddon: 8000 },
};

const ORDER_OPTION_LABELS: Record<PendriveCapacity, { label: string; subtitle: string }> = {
  '16GB': { label: 'Pendrive 16 GB', subtitle: '$25.000' },
  '32GB': { label: 'Pendrive 32 GB', subtitle: '$30.000' },
  '64GB': { label: 'Pendrive 64 GB', subtitle: 'Consultar precio' },
  '128GB': { label: 'Pendrive 128 GB', subtitle: 'Consultar precio' },
  DISPOSITIVO: {
    label: 'Notebook / Disco externo / Celular',
    subtitle: 'Grabación a medida',
  },
};

function formatPesos(amount: number): string {
  return `$${amount.toLocaleString('es-AR')}`;
}

function hasCloudAudioRef(ref?: string | null): boolean {
  if (!ref) return false;
  return (
    ref.startsWith('mega:https://mega.nz/') ||
    ref.startsWith('s3:') ||
    ref.startsWith('gdrive:')
  );
}

export default function App() {
  const [view, setView] = useState<ViewMode>(() =>
    window.location.hash === '#admin' || window.location.pathname === '/admin' ? 'admin' : 'catalog'
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Catalog data from Cloud Firestore + file readiness from Express server
  const [tracks, setTracks] = useState<CatalogTrack[]>([]);
  const [globalCoverUrl, setGlobalCoverUrl] = useState<string>('');
  const [whatsappNumber, setWhatsappNumber] = useState<string>('5493816381907');
  const [estimatedTracklist, setEstimatedTracklist] = useState<string>('');
  const [showAllIndexTracks, setShowAllIndexTracks] = useState(false);

  const [orderModalOpen, setOrderModalOpen] = useState(false);
  const [orderCapacity, setOrderCapacity] = useState<PendriveCapacity>('16GB');
  const [orderCustom, setOrderCustom] = useState(false);
  const [tracksLoaded, setTracksLoaded] = useState(false);
  const [publicFilesLoaded, setPublicFilesLoaded] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [publicFiles, setPublicFiles] = useState<
    Record<string, { audioReady: boolean; durationSeconds: number }>
  >({});
  const [visitorStatuses, setVisitorStatuses] = useState<Record<string, VisitorTrackStatus>>({});

  // Search, filter & pagination (handles 500+ tracks smoothly)
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [page, setPage] = useState(1);

  // Controlled Single-Listen Audio Engine
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [activeTrackId, setActiveTrackId] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadingTrackId, setLoadingTrackId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.95);
  const [trackErrors, setTrackErrors] = useState<Record<string, string>>({});
  const pendingResumeRef = useRef<number>(0);

  // Sync URL hash cleanly without full-page reload
  const navigateTo = useCallback((nextView: ViewMode, anchor?: string) => {
    setView(nextView);
    setMobileMenuOpen(false);
    if (nextView === 'admin') {
      window.history.replaceState(null, '', '#admin');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      window.history.replaceState(null, '', anchor ? `#${anchor}` : '#');
      if (anchor) {
        setTimeout(() => {
          document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth' });
        }, 50);
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setView(window.location.hash === '#admin' ? 'admin' : 'catalog');
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Load public catalog tracks in real-time from Cloud Firestore
  useEffect(() => {
    if (view === 'admin') return;

    const q = query(collection(db, 'tracks'), where('isActive', '==', true));
    const unsub = onSnapshot(
      q,
      (snapshot) => {
        const items: CatalogTrack[] = snapshot.docs.map((d) => d.data() as CatalogTrack);
        items.sort((a, b) => a.orderIndex - b.orderIndex || a.trackNumber - b.trackNumber);
        setTracks(items);
        setTracksLoaded(true);
        setCatalogError(null);
      },
      (error) => {
        setTracksLoaded(true);
        setCatalogError('No se pudo cargar el catálogo en este momento.');
        console.error('Tracks snapshot error:', error);
      }
    );

    const unsubSettings = onSnapshot(
      doc(db, 'settings', 'catalog'),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as { globalCoverUrl?: string };
          if (typeof data.globalCoverUrl === 'string') {
            setGlobalCoverUrl(data.globalCoverUrl);
          }
        }
      },
      (error) => {
        console.error('Settings snapshot error:', error);
      }
    );

    return () => {
      unsub();
      unsubSettings();
    };
  }, [view]);

  // Load server file readiness, settings, and visitor listen statuses
  const refreshVisitorAndFiles = useCallback(async () => {
    const fetchPublicFilesWithRetry = async () => {
      const delays = [0, 800, 1800];
      for (let i = 0; i < delays.length; i++) {
        if (delays[i] > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, delays[i]));
        }
        try {
          const res = await fetch('/api/tracks/public-files', {
            cache: 'no-store',
            credentials: 'include',
          });
          const ct = res.headers.get('content-type') || '';
          if (res.ok && ct.includes('application/json')) {
            const data = (await res.json()) as {
              files?: Record<string, { audioReady: boolean; durationSeconds: number }>;
            };
            if (data.files) {
              setPublicFiles(data.files);
              return;
            }
          }
        } catch {
          // retry on transient mobile/network failure
        }
      }
    };

    try {
      const [statusRes, , settingsRes] = await Promise.all([
        visitorFetch('/api/visitor/status').catch(() => null),
        fetchPublicFilesWithRetry(),
        fetch('/api/catalog/settings', { cache: 'no-store', credentials: 'include' }).catch(() => null),
      ]);

      if (statusRes && statusRes.ok) {
        const statusData = (await statusRes.json()) as {
          visitorToken?: string;
          trackStatuses?: Record<string, VisitorTrackStatus>;
        };
        if (statusData.visitorToken) saveVisitorToken(statusData.visitorToken);
        if (statusData.trackStatuses) setVisitorStatuses(statusData.trackStatuses);
      }

      if (settingsRes && settingsRes.ok) {
        const settingsData = (await settingsRes.json()) as {
          globalCoverUrl?: string;
          whatsappNumber?: string;
          estimatedTracklist?: string;
        };
        if (settingsData.globalCoverUrl) {
          setGlobalCoverUrl(settingsData.globalCoverUrl);
        }
        if (typeof settingsData.whatsappNumber === 'string' && settingsData.whatsappNumber) {
          setWhatsappNumber(settingsData.whatsappNumber);
        }
        if (typeof settingsData.estimatedTracklist === 'string') {
          setEstimatedTracklist(settingsData.estimatedTracklist);
        }
      }
    } finally {
      setPublicFilesLoaded(true);
    }
  }, []);

  const tracksSignature = useMemo(() => tracks.map((t) => t.id).join(','), [tracks]);

  useEffect(() => {
    if (view === 'catalog') {
      void refreshVisitorAndFiles();
    }
  }, [view, tracksSignature, refreshVisitorAndFiles]);

  // Send heartbeat to server while active
  const sendHeartbeat = useCallback(
    async (trackId: string, sessionId: string, pos: number, playing: boolean, ended = false) => {
      try {
        const res = await visitorFetch(`/api/tracks/${encodeURIComponent(trackId)}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId,
            tabId: TAB_ID,
            currentTime: pos,
            isPlaying: playing,
            ended,
          }),
          keepalive: ended,
        });

        const data = (await res.json()) as {
          status?: string;
          accumulatedPlaySeconds?: number;
          message?: string;
        };

        if (res.status === 409 || data.status === 'superseded') {
          if (audioRef.current) audioRef.current.pause();
          setIsPlaying(false);
          setTrackErrors((prev) => ({
            ...prev,
            [trackId]: data.message || 'La reproducción fue tomada por otra pestaña.',
          }));
          return;
        }

        if (data.status === 'completed') {
          if (audioRef.current) {
            audioRef.current.pause();
            audioRef.current.removeAttribute('src');
            audioRef.current.load();
          }
          setIsPlaying(false);
          setActiveTrackId(null);
          setActiveSessionId(null);
          setVisitorStatuses((prev) => ({
            ...prev,
            [trackId]: {
              status: 'completed',
              accumulatedPlaySeconds: data.accumulatedPlaySeconds || 0,
              resumePositionSeconds: pos,
            },
          }));
        } else if (data.status === 'in_progress') {
          setVisitorStatuses((prev) => ({
            ...prev,
            [trackId]: {
              status: 'in_progress',
              accumulatedPlaySeconds: data.accumulatedPlaySeconds || 0,
              resumePositionSeconds: pos,
            },
          }));
        }
      } catch {
        // ignore transient network drop
      }
    },
    []
  );

  // Periodic heartbeat every 3 seconds during playback
  useEffect(() => {
    if (!activeTrackId || !activeSessionId || !isPlaying) return;
    const interval = window.setInterval(() => {
      const pos = audioRef.current?.currentTime || 0;
      void sendHeartbeat(activeTrackId, activeSessionId, pos, true, false);
    }, 3000);
    return () => window.clearInterval(interval);
  }, [activeTrackId, activeSessionId, isPlaying, sendHeartbeat]);

  // Save position on page close/hide
  useEffect(() => {
    const onPageHide = () => {
      if (activeTrackId && activeSessionId && audioRef.current) {
        void sendHeartbeat(
          activeTrackId,
          activeSessionId,
          audioRef.current.currentTime || 0,
          false,
          false
        );
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [activeTrackId, activeSessionId, sendHeartbeat]);

  // Stop audio if switching to Admin view
  useEffect(() => {
    if (view === 'admin' && audioRef.current) {
      audioRef.current.pause();
      setIsPlaying(false);
    }
  }, [view]);

  const handleRequestPlay = async (track: CatalogTrack) => {
    setTrackErrors((prev) => {
      const next = { ...prev };
      delete next[track.id];
      return next;
    });

    // Unlock mobile/iOS HTML5 <audio> synchronously inside user tap before async fetch
    const audioEl = audioRef.current;
    if (audioEl && !audioEl.src.includes('/api/stream/')) {
      try {
        const silentUri =
          'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
        audioEl.src = silentUri;
        audioEl.muted = true;
        void audioEl
          .play()
          .then(() => {
            if (audioEl.src === silentUri) {
              audioEl.pause();
              audioEl.muted = false;
            }
          })
          .catch(() => {
            audioEl.muted = false;
          });
      } catch {
        // ignore gesture-unlock fallback
      }
    }

    // Save current playing track state before switching
    if (activeTrackId && activeSessionId && activeTrackId !== track.id && audioRef.current) {
      audioRef.current.pause();
      await sendHeartbeat(
        activeTrackId,
        activeSessionId,
        audioRef.current.currentTime || 0,
        false,
        false
      );
    }

    setLoadingTrackId(track.id);
    try {
      const res = await visitorFetch(`/api/tracks/${encodeURIComponent(track.id)}/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId: TAB_ID }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        setTrackErrors((prev) => ({
          ...prev,
          [track.id]:
            'No se pudo conectar con el servidor de audio. Abrí el enlace en Chrome o Safari e intentá de nuevo.',
        }));
        return;
      }

      const data = (await res.json()) as {
        allowed?: boolean;
        code?: string;
        message?: string;
        sessionId?: string;
        streamUrl?: string;
        resumePositionSeconds?: number;
        accumulatedPlaySeconds?: number;
        durationSeconds?: number;
      };

      if (!res.ok || !data.allowed || !data.streamUrl || !data.sessionId) {
        if (data.code === 'LISTEN_CONSUMED') {
          setVisitorStatuses((prev) => ({
            ...prev,
            [track.id]: {
              status: 'completed',
              accumulatedPlaySeconds: track.durationSeconds,
              resumePositionSeconds: track.durationSeconds,
            },
          }));
        } else {
          setTrackErrors((prev) => ({
            ...prev,
            [track.id]: data.message || 'No se pudo autorizar la reproducción.',
          }));
        }
        return;
      }

      setActiveTrackId(track.id);
      setActiveSessionId(data.sessionId);
      setDuration(data.durationSeconds || track.durationSeconds);
      const resumeAt = Number(data.resumePositionSeconds || 0);
      pendingResumeRef.current = resumeAt;
      setCurrentTime(resumeAt);

      if (audioRef.current) {
        audioRef.current.muted = false;
        audioRef.current.src = data.streamUrl;
        audioRef.current.volume = volume;
        audioRef.current.load();
        try {
          await audioRef.current.play();
          setIsPlaying(true);
        } catch {
          setIsPlaying(false);
        }
      }
    } catch {
      setTrackErrors((prev) => ({
        ...prev,
        [track.id]: 'Error de red al solicitar autorización de reproducción.',
      }));
    } finally {
      setLoadingTrackId(null);
    }
  };

  const handleTogglePlayPause = async () => {
    const audio = audioRef.current;
    if (!audio || !activeTrackId || !activeSessionId) return;
    if (audio.paused) {
      try {
        await audio.play();
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    } else {
      audio.pause();
      setIsPlaying(false);
      void sendHeartbeat(activeTrackId, activeSessionId, audio.currentTime || 0, false, false);
    }
  };

  const handleSeek = (targetSeconds: number) => {
    const audio = audioRef.current;
    if (!audio || !activeTrackId || !activeSessionId) return;
    const clamped = Math.max(0, Math.min(targetSeconds, duration || audio.duration || targetSeconds));
    audio.currentTime = clamped;
    setCurrentTime(clamped);
    void sendHeartbeat(activeTrackId, activeSessionId, clamped, !audio.paused, false);
  };

  const handleVolumeChange = (nextVol: number) => {
    const clamped = Math.max(0, Math.min(1, nextVol));
    setVolume(clamped);
    if (audioRef.current) {
      audioRef.current.volume = clamped;
    }
  };

  const handleJumpToTrack = (track: CatalogTrack) => {
    const idx = filteredTracks.findIndex((t) => t.id === track.id);
    if (idx === -1) {
      setSearchQuery('');
      setFilterMode('all');
      const fullIdx = playableTracks.findIndex((t) => t.id === track.id);
      if (fullIdx >= 0) {
        setPage(Math.floor(fullIdx / CATALOG_PAGE_SIZE) + 1);
      }
    } else {
      setPage(Math.floor(idx / CATALOG_PAGE_SIZE) + 1);
    }
    setTimeout(() => {
      const target =
        document.getElementById(`track-${track.id}`) || document.getElementById('catalog');
      target?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }, 80);
  };

  const hasAnyCloudTracks = useMemo(
    () => tracks.some((t) => hasCloudAudioRef(t.firebaseAudioPath)),
    [tracks]
  );
  const showInitialLoading = !tracksLoaded || (!publicFilesLoaded && !hasAnyCloudTracks);

  const playableTracks = useMemo(() => {
    if (!tracksLoaded) return [];
    if (!publicFilesLoaded) {
      return tracks.filter((t) => hasCloudAudioRef(t.firebaseAudioPath));
    }
    return tracks.filter(
      (t) => Boolean(publicFiles[t.id]?.audioReady) || hasCloudAudioRef(t.firebaseAudioPath)
    );
  }, [tracks, tracksLoaded, publicFiles, publicFilesLoaded]);

  const filteredTracks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return playableTracks.filter((t) => {
      const matchesQuery =
        !q ||
        t.title.toLowerCase().includes(q) ||
        String(t.trackNumber).includes(q);
      if (!matchesQuery) return false;
      const isConsumed = visitorStatuses[t.id]?.status === 'completed';
      if (filterMode === 'available') return !isConsumed;
      if (filterMode === 'consumed') return isConsumed;
      return true;
    });
  }, [playableTracks, searchQuery, filterMode, visitorStatuses]);

  const totalPages = Math.max(1, Math.ceil(filteredTracks.length / CATALOG_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedTracks = filteredTracks.slice(
    (safePage - 1) * CATALOG_PAGE_SIZE,
    safePage * CATALOG_PAGE_SIZE
  );

  const activeTrack = useMemo(
    () => (activeTrackId ? tracks.find((t) => t.id === activeTrackId) || null : null),
    [tracks, activeTrackId]
  );

  const activeProgressPct =
    duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  const visibleIndexTracks = showAllIndexTracks ? playableTracks : playableTracks.slice(0, 18);

  const openOrderModal = (capacity: PendriveCapacity = '16GB', custom = false) => {
    setOrderCapacity(capacity);
    setOrderCustom(custom);
    setOrderModalOpen(true);
  };

  const isFixedPricePlan = orderCapacity === '16GB' || orderCapacity === '32GB';
  const selectedFixedPlan = isFixedPricePlan ? PENDRIVE_PRICING[orderCapacity] : null;
  const orderTotalPrice = selectedFixedPlan
    ? selectedFixedPlan.basePrice + (orderCustom ? selectedFixedPlan.customAddon : 0)
    : null;
  const whatsappCleanDigits = whatsappNumber.replace(/[^\d]/g, '');
  const whatsappOrderText = encodeURIComponent(
    selectedFixedPlan && orderTotalPrice !== null
      ? `Hola DJ Angelo! Quiero pedir un Pendrive de ${selectedFixedPlan.label} ${
          orderCustom ? 'personalizado a mi gusto' : 'grabado estándar'
        } (${formatPesos(orderTotalPrice)}).`
      : orderCapacity === 'DISPOSITIVO'
      ? 'Hola DJ Angelo! Quiero consultar el precio para grabar música, películas, karaoke o videoclips en mi notebook / disco externo / celular.'
      : `Hola DJ Angelo! Quiero consultar el precio de un Pendrive de ${
          orderCapacity === '64GB' ? '64 GB' : '128 GB'
        } (música, películas, karaoke, videoclips).`
  );
  const whatsappHref = whatsappCleanDigits
    ? `https://wa.me/${whatsappCleanDigits}?text=${whatsappOrderText}`
    : '';

  if (view === 'admin') {
    return <AdminPanel onBackToCatalog={() => navigateTo('catalog')} />;
  }

  return (
    <div className={`min-h-screen bg-[#08080A] text-[#FAFAFA] flex flex-col ${activeTrack ? 'pb-20' : ''}`}>
      {/* Hidden Controlled Audio Engine (no download UI, no native controls exposed) */}
      <audio
        ref={audioRef}
        preload="metadata"
        controlsList="nodownload"
        onLoadedMetadata={() => {
          const audio = audioRef.current;
          if (!audio || !audio.src.includes('/api/stream/')) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setDuration(audio.duration);
          }
          if (pendingResumeRef.current > 0 && pendingResumeRef.current < (audio.duration || Infinity)) {
            audio.currentTime = pendingResumeRef.current;
            pendingResumeRef.current = 0;
          }
        }}
        onTimeUpdate={() => {
          const audio = audioRef.current;
          if (audio && audio.src.includes('/api/stream/')) {
            setCurrentTime(audio.currentTime);
          }
        }}
        onPlay={() => {
          if (audioRef.current?.src.includes('/api/stream/')) setIsPlaying(true);
        }}
        onPause={() => {
          if (audioRef.current?.src.includes('/api/stream/')) setIsPlaying(false);
        }}
        onEnded={() => {
          if (!audioRef.current?.src.includes('/api/stream/')) return;
          if (activeTrackId && activeSessionId) {
            const finalPos = audioRef.current?.duration || duration || currentTime;
            void sendHeartbeat(activeTrackId, activeSessionId, finalPos, false, true);
          }
        }}
        onError={() => {
          if (!audioRef.current?.src.includes('/api/stream/')) return;
          setIsPlaying(false);
          if (activeTrackId) {
            setTrackErrors((prev) => ({
              ...prev,
              [activeTrackId]: 'No se pudo cargar o reproducir el audio. Volvé a presionar reproducir.',
            }));
          }
        }}
      />

      {/* Top Navigation Bar: Strict 3-Zone Contract */}
      <header className="sticky top-0 z-40 bg-[#08080A]/92 backdrop-blur-md border-b border-white/[0.08]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element Brand Wordmark */}
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              navigateTo('catalog');
            }}
            className="font-display text-2xl font-extrabold tracking-wider text-white whitespace-nowrap shrink-0"
          >
            DJ ANGELO
          </a>

          {/* Zone 2: Clean single-line nav links */}
          <nav
            aria-label="Navegación principal"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-zinc-300"
          >
            <a
              href="#catalog"
              onClick={(e) => {
                e.preventDefault();
                navigateTo('catalog', 'catalog');
              }}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Canciones
            </a>
            <a
              href="#pendrives"
              onClick={(e) => {
                e.preventDefault();
                navigateTo('catalog', 'pendrives');
              }}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Pendrives y precios
            </a>
            <a
              href="#listado"
              onClick={(e) => {
                e.preventDefault();
                navigateTo('catalog', 'listado');
              }}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Listado
            </a>
            <button
              type="button"
              onClick={() => navigateTo('admin')}
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Administración
            </button>
          </nav>

          {/* Zone 3: 1 Primary Action + Mobile Menu Trigger */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => openOrderModal()}
              className="hidden sm:inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-bold text-white bg-[#E11D2E] hover:bg-[#C81625] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <MessageCircle className="w-4 h-4" aria-hidden="true" />
              <span>Pedir pendrive</span>
            </button>
            <button
              type="button"
              onClick={() => setMobileMenuOpen((o) => !o)}
              aria-label={mobileMenuOpen ? 'Cerrar menú' : 'Abrir menú'}
              className="md:hidden h-10 w-10 rounded-lg bg-white/5 hover:bg-white/10 text-white flex items-center justify-center"
            >
              {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {/* Mobile Menu Drawer */}
        {mobileMenuOpen && (
          <div className="md:hidden border-t border-white/10 bg-[#0C0C0F] px-4 py-4 flex flex-col gap-3 text-sm">
            <button
              type="button"
              onClick={() => navigateTo('catalog', 'catalog')}
              className="text-left py-2 text-zinc-200 hover:text-white font-medium"
            >
              Escuchar canciones
            </button>
            <button
              type="button"
              onClick={() => navigateTo('catalog', 'pendrives')}
              className="text-left py-2 text-zinc-200 hover:text-white font-medium"
            >
              Pendrives y precios
            </button>
            <button
              type="button"
              onClick={() => navigateTo('catalog', 'listado')}
              className="text-left py-2 text-zinc-200 hover:text-white font-medium"
            >
              Listado de canciones
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileMenuOpen(false);
                openOrderModal();
              }}
              className="text-left py-2.5 px-3 rounded-lg bg-[#E11D2E] text-white font-bold inline-flex items-center gap-2"
            >
              <MessageCircle className="w-4 h-4" />
              <span>Pedir pendrive</span>
            </button>
            <button
              type="button"
              onClick={() => navigateTo('admin')}
              className="text-left py-2 text-zinc-400 hover:text-white font-medium"
            >
              Panel de administración
            </button>
          </div>
        )}
      </header>

      <main id="top" className="flex-1">
        {/* 1. PRIMERO LA MÚSICA: REPRODUCTOR INMEDIATO AL ABRIR LA PÁGINA */}
        <section id="catalog" className="max-w-7xl mx-auto px-4 sm:px-6 pt-6 pb-12 sm:pt-8 sm:pb-14 space-y-6">
          {/* Compact Top Title + Quick Action Strip (keeps songs immediately visible above the fold) */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-5 border-b border-white/[0.08]">
            <div className="space-y-1.5 max-w-2xl">
              <h1 className="font-display text-3xl sm:text-4xl lg:text-[42px] font-extrabold text-white tracking-tight leading-none">
                Escuchá la música · Pendrives DJ ANGELO
              </h1>
              <p className="text-sm sm:text-base text-zinc-300 leading-snug">
                Tocá <strong className="text-white">Escuchar enganchado</strong> en cualquier tema para reproducirlo al instante. Abajo podés ver los precios y pedir tu pendrive.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => openOrderModal()}
                className="min-h-[48px] px-6 py-3 text-sm sm:text-base font-bold text-white bg-[#E11D2E] hover:bg-[#C81625] rounded-xl led-red-glow transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap"
              >
                <MessageCircle className="w-5 h-5" aria-hidden="true" />
                <span>Pedir pendrive</span>
              </button>
              <a
                href="#pendrives"
                onClick={(e) => {
                  e.preventDefault();
                  navigateTo('catalog', 'pendrives');
                }}
                className="min-h-[48px] px-4 py-3 text-sm font-semibold text-zinc-200 bg-white/[0.07] hover:bg-white/[0.12] border border-white/10 rounded-xl transition-colors inline-flex items-center justify-center whitespace-nowrap"
              >
                Ver precios
              </a>
            </div>
          </div>

          {/* Search, Count & Availability Filter Bar */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <p className="text-sm text-zinc-400">
              {showInitialLoading
                ? 'Cargando canciones del catálogo...'
                : playableTracks.length > 0
                  ? `${playableTracks.length} ${
                      playableTracks.length === 1 ? 'enganchado listo' : 'enganchados listos'
                    } para reproducir · 1 escucha completa por pista`
                  : tracks.length > 0
                    ? `${tracks.length} temas en catálogo · Audios no disponibles temporalmente`
                    : 'Todavía no hay canciones cargadas'}
            </p>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 w-full lg:w-auto">
              <div className="relative flex-1 sm:w-72">
                <Search
                  className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  aria-label="Buscar enganchado por nombre o número"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Buscar canción o número..."
                  className="w-full pl-10 pr-4 py-2.5 rounded-lg bg-[#111116] border border-white/10 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#E11D2E]"
                />
              </div>

              <div
                role="tablist"
                aria-label="Filtrar enganchados"
                className="flex items-center gap-1 p-1 bg-[#111116] border border-white/10 rounded-lg"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterMode === 'all'}
                  onClick={() => {
                    setFilterMode('all');
                    setPage(1);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    filterMode === 'all'
                      ? 'bg-white text-[#08080A]'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Todos
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterMode === 'available'}
                  onClick={() => {
                    setFilterMode('available');
                    setPage(1);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    filterMode === 'available'
                      ? 'bg-white text-[#08080A]'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Disponibles
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterMode === 'consumed'}
                  onClick={() => {
                    setFilterMode('consumed');
                    setPage(1);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    filterMode === 'consumed'
                      ? 'bg-white text-[#08080A]'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Escuchados
                </button>
              </div>
            </div>
          </div>

          {catalogError && (
            <div className="p-4 rounded-xl bg-[#E11D2E]/10 border border-[#E11D2E]/30 text-sm text-[#FCA5A5]">
              {catalogError}
            </div>
          )}

          {/* Grid or Empty / Unavailable State */}
          {showInitialLoading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
              {Array.from({ length: 6 }).map((_, idx) => (
                <div
                  key={idx}
                  className="bg-[#111116] border border-white/[0.06] rounded-xl p-5 space-y-4 animate-pulse"
                >
                  <div className="flex items-start gap-3.5">
                    <div className="w-14 h-14 rounded-lg bg-white/[0.05] shrink-0" />
                    <div className="flex-1 space-y-2 pt-0.5">
                      <div className="h-3 w-28 bg-white/[0.06] rounded" />
                      <div className="h-4 w-3/4 bg-white/[0.08] rounded" />
                      <div className="h-3 w-36 bg-white/[0.05] rounded" />
                    </div>
                  </div>
                  <div className="h-11 w-full bg-white/[0.06] rounded-lg" />
                </div>
              ))}
            </div>
          ) : tracks.length > 0 && playableTracks.length === 0 ? (
            <div className="bg-[#111116] border border-white/10 rounded-xl p-8 sm:p-10 text-center space-y-5">
              <Disc3 className="w-10 h-10 text-[#E11D2E] mx-auto" aria-hidden="true" />
              <div className="max-w-lg mx-auto space-y-2">
                <h2 className="font-display text-2xl font-bold text-white">
                  Los audios de las {tracks.length} canciones todavía no están disponibles
                </h2>
                <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
                  Mientras tanto, podés consultar los precios de los pendrives abajo, ver el listado completo de temas o pedir el tuyo directo por WhatsApp.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => openOrderModal()}
                  className="min-h-[48px] px-6 py-3 rounded-xl bg-[#E11D2E] hover:bg-[#C81625] text-white text-sm sm:text-base font-bold inline-flex items-center gap-2 transition-colors"
                >
                  <MessageCircle className="w-5 h-5" aria-hidden="true" />
                  <span>Pedir pendrive por WhatsApp</span>
                </button>
                <a
                  href="#listado"
                  onClick={(e) => {
                    e.preventDefault();
                    navigateTo('catalog', 'listado');
                  }}
                  className="min-h-[48px] px-5 py-3 rounded-xl bg-white/10 hover:bg-white/15 text-white text-sm font-semibold inline-flex items-center transition-colors"
                >
                  Ver listado de {tracks.length} temas
                </a>
              </div>
            </div>
          ) : paginatedTracks.length === 0 ? (
            <div className="bg-[#111116] border border-white/[0.08] rounded-xl p-12 text-center space-y-4">
              <Disc3 className="w-10 h-10 text-zinc-500 mx-auto" aria-hidden="true" />
              <div className="max-w-md mx-auto space-y-1.5">
                <h2 className="text-lg font-semibold text-white">
                  {tracks.length === 0
                    ? 'Aún no hay enganchados cargados en los pendrives'
                    : 'No encontramos enganchados con ese criterio'}
                </h2>
                <p className="text-sm text-zinc-400 leading-relaxed">
                  {tracks.length === 0
                    ? 'Cuando DJ Angelo publique la música que contienen los pendrives desde el panel privado, aparecerá automáticamente aquí con su reproductor.'
                    : 'Probá con otro nombre o cambiá el filtro de disponibilidad.'}
                </p>
              </div>
              {tracks.length === 0 && (
                <button
                  type="button"
                  onClick={() => navigateTo('admin')}
                  className="px-5 py-2.5 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-white text-sm font-semibold transition-colors"
                >
                  Ir al panel de administración
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
                {paginatedTracks.map((track) => (
                  <TrackCard
                    key={track.id}
                    track={track}
                    globalCoverUrl={globalCoverUrl}
                    visitorStatus={visitorStatuses[track.id]}
                    audioReady={
                      Boolean(publicFiles[track.id]?.audioReady) ||
                      hasCloudAudioRef(track.firebaseAudioPath)
                    }
                    isCurrentTrack={activeTrackId === track.id}
                    isPlaying={activeTrackId === track.id && isPlaying}
                    isLoading={loadingTrackId === track.id}
                    currentTime={activeTrackId === track.id ? currentTime : 0}
                    duration={activeTrackId === track.id ? duration : track.durationSeconds}
                    volume={volume}
                    errorMessage={trackErrors[track.id] || null}
                    onRequestPlay={handleRequestPlay}
                    onTogglePlayPause={handleTogglePlayPause}
                    onSeek={handleSeek}
                    onVolumeChange={handleVolumeChange}
                  />
                ))}
              </div>

              {totalPages > 1 && (
                <div className="flex items-center justify-between pt-4 border-t border-white/[0.08] text-sm text-zinc-400">
                  <span className="font-mono-tabular text-xs">
                    Página {safePage} de {totalPages} · {filteredTracks.length} enganchados
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={safePage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="px-4 py-2 rounded-lg bg-[#111116] border border-white/10 hover:border-white/25 disabled:opacity-40 text-xs font-medium text-white transition-colors"
                    >
                      Anterior
                    </button>
                    <button
                      type="button"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      className="px-4 py-2 rounded-lg bg-[#111116] border border-white/10 hover:border-white/25 disabled:opacity-40 text-xs font-medium text-white transition-colors"
                    >
                      Siguiente
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </section>

        {/* 2. ABAJO DE LA MÚSICA: TODA LA INFO DE PENDRIVES, PRECIOS Y GRABACIONES */}
        <section id="pendrives" className="border-t border-white/[0.08] bg-[#0C0C0F]">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-10">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
              <div className="lg:col-span-7 space-y-3">
                <p className="text-xs font-semibold text-[#E11D2E]">
                  Categoría Pendrives y Grabaciones · DJ Angelo · Tucumán
                </p>
                <h2 className="font-display text-3xl sm:text-4xl font-bold text-white tracking-tight">
                  Elegí tu pendrive o grabá en tu propio dispositivo
                </h2>
                <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
                  Esta es la categoría de los pendrives y la música que llevan grabada por DJ Angelo. Contamos con pendrives de 16 GB, 32 GB, 64 GB y 128 GB; si los querés personalizados a tu gusto, se suma el adicional correspondiente.
                </p>
              </div>
              <div className="lg:col-span-5">
                <div className="relative h-44 sm:h-52 rounded-xl overflow-hidden border border-white/10">
                  <img
                    src={heroBoothImg}
                    alt="Cabina profesional de DJ Angelo con iluminación LED roja"
                    className="w-full h-full object-cover object-center"
                  />
                  <div
                    aria-hidden="true"
                    className="absolute inset-0 bg-gradient-to-t from-[#08080A]/80 via-transparent to-transparent"
                  />
                  <p className="absolute bottom-3 left-4 text-xs font-semibold text-white">
                    Grabados profesionalmente por DJ Angelo
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {/* 16 GB Card */}
              <div className="bg-[#111116] border border-white/10 rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-6">
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      <div className="w-11 h-11 rounded-lg bg-[#E11D2E]/15 border border-[#E11D2E]/35 flex items-center justify-center text-[#E11D2E]">
                        <Usb className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div>
                        <h3 className="font-display text-2xl font-bold text-white">
                          Pendrive 16 GB
                        </h3>
                        <p className="text-xs text-zinc-400">Ya grabado por DJ Angelo</p>
                      </div>
                    </div>
                    <p className="font-mono-tabular text-2xl sm:text-3xl font-bold text-white">
                      $25.000
                    </p>
                  </div>

                  <ul className="space-y-2 text-sm text-zinc-300">
                    <li className="flex items-start gap-2">
                      <Check className="w-4 h-4 text-[#E11D2E] shrink-0 mt-0.5" aria-hidden="true" />
                      <span>Grabado profesionalmente por DJ Angelo, listo para auto, parlante o fiesta.</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <Check className="w-4 h-4 text-[#E11D2E] shrink-0 mt-0.5" aria-hidden="true" />
                      <span>
                        <strong className="text-white">Personalizado a tu gusto:</strong> +$5.000 adicionales (Total <span className="font-mono-tabular text-white font-semibold">$30.000</span>).
                      </span>
                    </li>
                  </ul>
                </div>

                <button
                  type="button"
                  onClick={() => openOrderModal('16GB', false)}
                  className="w-full min-h-[52px] px-6 py-3.5 rounded-xl bg-[#E11D2E] hover:bg-[#C81625] text-white font-bold text-base inline-flex items-center justify-center gap-2.5 transition-colors"
                >
                  <MessageCircle className="w-5 h-5" aria-hidden="true" />
                  <span>Pedir pendrive 16 GB</span>
                </button>
              </div>

              {/* 32 GB Card */}
              <div className="bg-[#111116] border border-[#E11D2E]/45 led-red-glow rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-6">
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      <div className="w-11 h-11 rounded-lg bg-[#E11D2E] flex items-center justify-center text-white">
                        <Usb className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div>
                        <h3 className="font-display text-2xl font-bold text-white">
                          Pendrive 32 GB
                        </h3>
                        <p className="text-xs text-zinc-300">Mayor capacidad · Ya grabado por DJ Angelo</p>
                      </div>
                    </div>
                    <p className="font-mono-tabular text-2xl sm:text-3xl font-bold text-white">
                      $30.000
                    </p>
                  </div>

                  <ul className="space-y-2 text-sm text-zinc-300">
                    <li className="flex items-start gap-2">
                      <Check className="w-4 h-4 text-[#E11D2E] shrink-0 mt-0.5" aria-hidden="true" />
                      <span>El doble de música y enganchados ya grabados en alta calidad por DJ Angelo.</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <Check className="w-4 h-4 text-[#E11D2E] shrink-0 mt-0.5" aria-hidden="true" />
                      <span>
                        <strong className="text-white">Personalizado a tu gusto:</strong> +$8.000 adicionales (Total <span className="font-mono-tabular text-white font-semibold">$38.000</span>).
                      </span>
                    </li>
                  </ul>
                </div>

                <button
                  type="button"
                  onClick={() => openOrderModal('32GB', false)}
                  className="w-full min-h-[52px] px-6 py-3.5 rounded-xl bg-[#E11D2E] hover:bg-[#C81625] text-white font-bold text-base inline-flex items-center justify-center gap-2.5 transition-colors"
                >
                  <MessageCircle className="w-5 h-5" aria-hidden="true" />
                  <span>Pedir pendrive 32 GB</span>
                </button>
              </div>
            </div>

            {/* 64 / 128 GB + Multi-Device & Multi-Media Recording Services */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="bg-[#111116] border border-white/10 rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-5">
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-white/5 border border-white/10 flex items-center justify-center text-[#E11D2E] shrink-0">
                        <HardDrive className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div>
                        <h3 className="font-display text-2xl font-bold text-white">
                          Pendrives de 64 GB y 128 GB
                        </h3>
                        <p className="text-xs text-zinc-400">
                          Gran capacidad · Consultar precio por WhatsApp
                        </p>
                      </div>
                    </div>
                    <span className="font-mono-tabular text-xs font-semibold text-[#FCA5A5] whitespace-nowrap shrink-0 pt-1">
                      Consultar precio
                    </span>
                  </div>
                  <p className="text-sm text-zinc-300 leading-relaxed">
                    Si necesitás mucho más espacio para combinar miles de canciones, videoclips, karaoke y películas en un solo lugar, también trabajamos pendrives de <strong className="text-white">64 GB</strong> y <strong className="text-white">128 GB</strong>. Para estas capacidades, consultá el precio directo por WhatsApp según lo que quieras grabar.
                  </p>
                </div>

                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() => openOrderModal('64GB', true)}
                    className="flex-1 min-w-[180px] min-h-[48px] px-5 py-3 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    <MessageCircle className="w-4 h-4 text-[#E11D2E]" aria-hidden="true" />
                    <span>Consultar precio · 64 GB</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openOrderModal('128GB', true)}
                    className="flex-1 min-w-[180px] min-h-[48px] px-5 py-3 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    <MessageCircle className="w-4 h-4 text-[#E11D2E]" aria-hidden="true" />
                    <span>Consultar precio · 128 GB</span>
                  </button>
                </div>
              </div>

              <div className="bg-[#111116] border border-white/10 rounded-xl p-6 sm:p-7 flex flex-col justify-between gap-5">
                <div className="space-y-3">
                  <h3 className="font-display text-2xl font-bold text-white">
                    Grabaciones en todo tipo de dispositivos
                  </h3>
                  <p className="text-sm text-zinc-300 leading-relaxed">
                    Además de pendrives, hacemos grabaciones en <strong className="text-white">notebooks, discos externos, celulares</strong> y todos los artefactos que se puedan grabar. Contamos con contenido variado:
                  </p>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-2 pt-1 text-xs sm:text-sm text-zinc-200">
                    <div className="flex items-center gap-2 py-1 border-b border-white/[0.06]">
                      <Music className="w-4 h-4 text-[#E11D2E] shrink-0" aria-hidden="true" />
                      <span>Música y enganchados</span>
                    </div>
                    <div className="flex items-center gap-2 py-1 border-b border-white/[0.06]">
                      <Film className="w-4 h-4 text-[#E11D2E] shrink-0" aria-hidden="true" />
                      <span>Películas y videoclips</span>
                    </div>
                    <div className="flex items-center gap-2 py-1 border-b border-white/[0.06]">
                      <Mic2 className="w-4 h-4 text-[#E11D2E] shrink-0" aria-hidden="true" />
                      <span>Karaoke y más</span>
                    </div>
                    <div className="flex items-center gap-2 py-1 border-b border-white/[0.06]">
                      <Laptop className="w-4 h-4 text-[#E11D2E] shrink-0" aria-hidden="true" />
                      <Smartphone className="w-4 h-4 text-[#E11D2E] shrink-0 -ml-1" aria-hidden="true" />
                      <span>Notebooks / Celulares</span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => openOrderModal('DISPOSITIVO', true)}
                  className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors"
                >
                  <MessageCircle className="w-4 h-4 text-[#E11D2E]" aria-hidden="true" />
                  <span>Consultar grabación en tu dispositivo</span>
                </button>
              </div>
            </div>

            {/* Big Prominent Bottom CTA */}
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={() => openOrderModal()}
                className="min-h-[58px] px-10 py-4 rounded-xl bg-[#E11D2E] hover:bg-[#C81625] text-white font-bold text-base sm:text-lg led-red-glow inline-flex items-center justify-center gap-3 transition-colors"
              >
                <MessageCircle className="w-5 h-5" aria-hidden="true" />
                <span>Pedir pendrive</span>
              </button>
            </div>
          </div>
        </section>

        {/* 3. LISTADO ESTIMADO DE LAS CANCIONES QUE CONTIENE EL PENDRIVE */}
        <section id="listado" className="border-t border-white/[0.08] bg-[#08080A]">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-10 sm:py-14 space-y-6">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div className="space-y-1.5 max-w-2xl">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#E11D2E]">
                  <ListMusic className="w-4 h-4" aria-hidden="true" />
                  <span>Contenido del pendrive</span>
                </div>
                <h2 className="font-display text-3xl sm:text-4xl font-bold text-white tracking-tight">
                  Listado estimado de las canciones que contiene el pendrive
                </h2>
                <p className="text-sm text-zinc-400 leading-relaxed">
                  Repertorio incluido en los pendrives grabados por DJ Angelo. Tocá cualquier tema del listado para saltar a su reproductor arriba.
                </p>
              </div>
              <div className="flex items-center gap-3 text-xs text-zinc-400 font-mono-tabular shrink-0">
                <span>16 GB</span>
                <span aria-hidden="true">·</span>
                <span>32 GB</span>
                <span aria-hidden="true">·</span>
                <span>64 GB</span>
                <span aria-hidden="true">·</span>
                <span>128 GB</span>
              </div>
            </div>

            {estimatedTracklist.trim() && (
              <div className="bg-[#111116] border border-white/[0.08] rounded-xl p-5 text-sm text-zinc-200 leading-relaxed whitespace-pre-line">
                {estimatedTracklist}
              </div>
            )}

            <div className="bg-[#111116] border border-white/[0.08] rounded-xl overflow-hidden">
              {!tracksLoaded || !publicFilesLoaded ? (
                <div className="p-6 text-sm text-zinc-400">Cargando listado de canciones...</div>
              ) : playableTracks.length === 0 ? (
                <div className="p-6 text-sm text-zinc-400">
                  Aún no hay enganchados disponibles en el listado. Apenas DJ Angelo suba sus mezclas confirmadas en la nube, aparecerán ordenadas aquí y en el reproductor.
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:gap-px bg-white/[0.06]">
                    {visibleIndexTracks.map((track) => {
                      const isConsumed = visitorStatuses[track.id]?.status === 'completed';
                      const isActive = activeTrackId === track.id;
                      return (
                        <button
                          key={track.id}
                          type="button"
                          onClick={() => handleJumpToTrack(track)}
                          className={`w-full text-left px-4 py-3 bg-[#111116] hover:bg-[#17171F] transition-colors flex items-center justify-between gap-3 ${
                            isActive ? 'text-white' : 'text-zinc-200'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <span
                              className={`font-mono-tabular text-xs font-semibold w-7 shrink-0 ${
                                isActive ? 'text-[#E11D2E]' : 'text-zinc-500'
                              }`}
                            >
                              {formatTrackNumber(track.trackNumber)}
                            </span>
                            <span className="text-sm font-medium truncate">
                              {track.title}
                            </span>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0 text-xs font-mono-tabular text-zinc-400">
                            {isConsumed && (
                              <Lock className="w-3.5 h-3.5 text-[#E11D2E]" aria-hidden="true" />
                            )}
                            <span>
                              {track.durationSeconds > 0
                                ? formatDuration(track.durationSeconds)
                                : 'MP3'}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {playableTracks.length > 18 && (
                    <div className="px-4 py-3 border-t border-white/[0.08] bg-[#0E0E13] flex items-center justify-between text-xs text-zinc-400">
                      <span className="font-mono-tabular">
                        Mostrando {visibleIndexTracks.length} de {playableTracks.length} enganchados
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowAllIndexTracks((v) => !v)}
                        className="text-white font-semibold hover:text-[#E11D2E] transition-colors"
                      >
                        {showAllIndexTracks
                          ? 'Ver listado compacto'
                          : `Ver los ${playableTracks.length} temas completos`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </section>

        {/* Previa y Tucumán Identity Section */}
        <section id="how-it-works" className="border-t border-white/[0.08] bg-[#0C0C0F]">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-12 sm:py-16 grid grid-cols-1 lg:grid-cols-2 gap-12">
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-xs font-medium text-[#E11D2E]">
                <Lock className="w-4 h-4" aria-hidden="true" />
                <span>Previa antes de comprar</span>
              </div>
              <h2 className="font-display text-3xl font-bold text-white tracking-tight">
                Escuchá cada enganchado que lleva tu pendrive
              </h2>
              <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
                Cada enganchado de la lista forma parte de la música grabada en nuestros pendrives de 16, 32, 64 y 128 GB. Podés escuchar una vez completa cada previa desde el navegador para comprobar la calidad y el estilo de las mezclas antes de hacer tu pedido.
              </p>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Control de previa en el servidor mediante cookies firmadas y registro por navegador/dispositivo para proteger las mezclas completas hasta que recibas tu pendrive.
              </p>
            </div>

            <div id="tucuman" className="space-y-3 lg:pl-8">
              <div className="flex items-center gap-2 text-xs font-medium text-zinc-400">
                <ShieldCheck className="w-4 h-4 text-[#E11D2E]" aria-hidden="true" />
                <span>San Miguel de Tucumán</span>
              </div>
              <h2 className="font-display text-3xl font-bold text-white tracking-tight">
                Pendrives y grabaciones en todos tus dispositivos
              </h2>
              <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
                Pendrive de 16 GB a <strong className="text-white">$25.000</strong> (+$5.000 personalizado) y de 32 GB a <strong className="text-white">$30.000</strong> (+$8.000 personalizado), además de opciones de <strong className="text-white">64 GB y 128 GB (consultar precio)</strong>. También grabamos música, películas, karaoke y videoclips en <strong className="text-white">notebooks, discos externos, celulares</strong> y cualquier dispositivo compatible.
              </p>
              <div className="pt-2 flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  onClick={() => openOrderModal()}
                  className="min-h-[48px] px-6 py-3 rounded-xl bg-[#E11D2E] hover:bg-[#C81625] text-white font-bold text-sm sm:text-base inline-flex items-center gap-2 transition-colors"
                >
                  <MessageCircle className="w-4 h-4" aria-hidden="true" />
                  <span>Pedir pendrive</span>
                </button>
                <button
                  type="button"
                  onClick={() => navigateTo('admin')}
                  className="text-sm font-medium text-zinc-300 underline decoration-[#E11D2E] underline-offset-4 hover:text-white transition-colors"
                >
                  Acceso al panel de administración
                </button>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Docked Sticky Now-Playing Mini Deck (only visible when a track is loaded) */}
      {activeTrack && (
        <div
          aria-label="Reproductor activo"
          className="fixed bottom-0 inset-x-0 z-40 bg-[#0E0E13]/95 backdrop-blur-md border-t border-white/15"
        >
          <div className="h-[2px] w-full bg-white/10">
            <div
              className="h-full bg-[#E11D2E] transition-all duration-150"
              style={{ width: `${activeProgressPct}%` }}
            />
          </div>
          <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <img
                src={globalCoverUrl || activeTrack.coverUrl || fallbackCoverImg}
                alt={activeTrack.title}
                referrerPolicy="no-referrer"
                onError={(e) => {
                  e.currentTarget.src = fallbackCoverImg;
                }}
                className="w-10 h-10 rounded object-cover border border-white/10 shrink-0"
              />
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-semibold text-white truncate">
                  {activeTrack.title}
                </p>
                <p className="text-[11px] font-mono-tabular text-zinc-400">
                  {formatDuration(currentTime)} / {formatDuration(duration)}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleSeek(Math.max(0, currentTime - 15))}
                aria-label="Retroceder 15 segundos"
                className="hidden sm:inline-flex h-9 px-2.5 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-200 items-center gap-1 text-xs font-mono-tabular"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>15</span>
              </button>
              <button
                type="button"
                onClick={() => void handleTogglePlayPause()}
                aria-label={isPlaying ? 'Pausar' : 'Reproducir'}
                className="h-10 w-10 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-white flex items-center justify-center transition-colors"
              >
                {isPlaying ? (
                  <Pause className="w-4 h-4 fill-current" aria-hidden="true" />
                ) : (
                  <Play className="w-4 h-4 fill-current ml-0.5" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                onClick={() => handleSeek(Math.min(duration, currentTime + 15))}
                aria-label="Adelantar 15 segundos"
                className="hidden sm:inline-flex h-9 px-2.5 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-200 items-center gap-1 text-xs font-mono-tabular"
              >
                <span>15</span>
                <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pendrive WhatsApp Order Modal */}
      {orderModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="max-w-lg w-full bg-[#131318] border border-white/15 rounded-2xl p-6 sm:p-7 space-y-5 shadow-2xl max-h-[92vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <p className="text-xs font-semibold text-[#E11D2E]">
                  Pedido directo · DJ Angelo
                </p>
                <h3 className="font-display text-2xl sm:text-3xl font-bold text-white">
                  Pedir pendrive
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setOrderModalOpen(false)}
                aria-label="Cerrar"
                className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                1. Elegí la capacidad o tipo de grabación
              </p>
              <div className="grid grid-cols-2 gap-2.5">
                {(['16GB', '32GB', '64GB', '128GB'] as PendriveCapacity[]).map((cap) => {
                  const cfg = ORDER_OPTION_LABELS[cap];
                  const selected = orderCapacity === cap;
                  return (
                    <button
                      key={cap}
                      type="button"
                      onClick={() => setOrderCapacity(cap)}
                      className={`p-3.5 rounded-xl border text-left transition-all ${
                        selected
                          ? 'bg-[#E11D2E]/15 border-[#E11D2E] text-white'
                          : 'bg-[#08080A] border-white/10 text-zinc-300 hover:border-white/25'
                      }`}
                    >
                      <p className="font-display text-lg font-bold">{cfg.label}</p>
                      <p className="font-mono-tabular text-xs font-semibold text-zinc-200 mt-0.5">
                        {cfg.subtitle}
                      </p>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => setOrderCapacity('DISPOSITIVO')}
                className={`w-full p-3.5 rounded-xl border text-left transition-all ${
                  orderCapacity === 'DISPOSITIVO'
                    ? 'bg-[#E11D2E]/15 border-[#E11D2E] text-white'
                    : 'bg-[#08080A] border-white/10 text-zinc-300 hover:border-white/25'
                }`}
              >
                <p className="font-display text-base font-bold">
                  {ORDER_OPTION_LABELS.DISPOSITIVO.label}
                </p>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Grabación de música, películas, karaoke, videoclips y más en cualquier artefacto compatible.
                </p>
              </button>
            </div>

            {selectedFixedPlan ? (
              <div className="space-y-2.5">
                <p className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  2. ¿Lo querés personalizado a tu gusto?
                </p>
                <label
                  className={`flex items-start gap-3 p-4 rounded-xl border cursor-pointer transition-colors ${
                    orderCustom
                      ? 'bg-[#E11D2E]/10 border-[#E11D2E]/60'
                      : 'bg-[#08080A] border-white/10 hover:border-white/20'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={orderCustom}
                    onChange={(e) => setOrderCustom(e.target.checked)}
                    className="mt-1 w-4 h-4 accent-[#E11D2E]"
                  />
                  <div className="space-y-0.5 text-sm">
                    <p className="font-semibold text-white">
                      Sí, quiero pendrive personalizado (+{formatPesos(selectedFixedPlan.customAddon)})
                    </p>
                    <p className="text-xs text-zinc-400">
                      Adicional de {formatPesos(selectedFixedPlan.customAddon)} para armarlo a tu gusto (16 GB: +$5.000 · 32 GB: +$8.000).
                    </p>
                  </div>
                </label>
              </div>
            ) : (
              <div className="p-3.5 rounded-xl bg-[#08080A] border border-white/10 text-xs text-zinc-300 leading-relaxed">
                Podés pedir música, películas, karaoke, videoclips y contenido a tu gusto en pendrives de 64/128 GB o directamente en tu notebook, disco externo o celular.
              </div>
            )}

            <div className="p-4 rounded-xl bg-[#08080A] border border-white/10 flex items-center justify-between gap-4">
              <div>
                <p className="text-xs text-zinc-400">
                  {orderTotalPrice !== null ? 'Total estimado' : 'Opción seleccionada'}
                </p>
                <p className="text-xs text-zinc-300">
                  {selectedFixedPlan
                    ? `Pendrive ${selectedFixedPlan.label} ${orderCustom ? 'personalizado' : 'grabado'}`
                    : ORDER_OPTION_LABELS[orderCapacity].label}
                </p>
              </div>
              <p className="font-mono-tabular text-xl sm:text-2xl font-bold text-white">
                {orderTotalPrice !== null ? formatPesos(orderTotalPrice) : 'A consultar'}
              </p>
            </div>

            {whatsappHref ? (
              <a
                href={whatsappHref}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full min-h-[54px] px-6 py-3.5 rounded-xl bg-[#E11D2E] hover:bg-[#C81625] text-white font-bold text-base inline-flex items-center justify-center gap-2.5 led-red-glow transition-colors"
              >
                <MessageCircle className="w-5 h-5" aria-hidden="true" />
                <span>
                  {orderTotalPrice !== null
                    ? `Enviar pedido por WhatsApp (${formatPesos(orderTotalPrice)})`
                    : 'Consultar por WhatsApp'}
                </span>
              </a>
            ) : (
              <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 leading-relaxed">
                El número de WhatsApp de DJ Angelo todavía no fue cargado. Cargalo en el Panel de Administración (<strong>Configuración</strong>).
              </div>
            )}
          </div>
        </div>
      )}

      {/* Clean Footer */}
      <footer className="border-t border-white/[0.08] bg-[#08080A]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-zinc-500">
          <p>© {new Date().getFullYear()} DJ ANGELO · Pendrives Musicales · Tucumán, Argentina</p>
          <div className="flex items-center gap-6">
            <a
              href="#listado"
              onClick={(e) => {
                e.preventDefault();
                navigateTo('catalog', 'listado');
              }}
              className="hover:text-zinc-300 transition-colors"
            >
              Listado
            </a>
            <a
              href="#catalog"
              onClick={(e) => {
                e.preventDefault();
                navigateTo('catalog', 'catalog');
              }}
              className="hover:text-zinc-300 transition-colors"
            >
              Reproductor
            </a>
            <a
              href="#pendrives"
              onClick={(e) => {
                e.preventDefault();
                navigateTo('catalog', 'pendrives');
              }}
              className="hover:text-zinc-300 transition-colors"
            >
              Pendrives
            </a>
            <button
              type="button"
              onClick={() => navigateTo('admin')}
              className="hover:text-zinc-300 transition-colors"
            >
              Administración
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
