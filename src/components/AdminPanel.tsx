import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  Cloud,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileAudio,
  ImagePlus,
  Link2,
  Loader2,
  LogOut,
  MessageCircle,
  Music,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  clearDriveToken,
  connectGoogleDrive,
  deleteDriveFileIfConnected,
  DRIVE_CONSENT_CONSOLE_URL,
  getAudioDurationFromFile,
  getCachedDriveEmail,
  getCachedDriveToken,
  getDriveStorageQuota,
  makeDriveAudioRef,
  parseDriveFileId,
  signOutDriveSession,
  uploadFileToGoogleDrive,
  type DriveStorageQuota,
} from '../lib/drive';
import {
  ADMIN_EMAIL,
  auth,
  db,
  handleFirestoreError,
  OperationType,
} from '../lib/firebase';
import { formatDuration, formatFileSize, formatTrackNumber } from '../lib/format';
import type { AdminStatsResponse, CatalogTrack } from '../types/catalog';
import fallbackCoverImg from '../assets/images/fallback_vinyl_cover_1795526805057.jpg';

const GoogleMark: React.FC<{ className?: string }> = ({ className = 'w-4 h-4 shrink-0' }) => (
  <svg viewBox="0 0 48 48" className={className} aria-hidden="true">
    <path
      fill="#EA4335"
      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
    />
    <path
      fill="#4285F4"
      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
    />
    <path
      fill="#FBBC05"
      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
    />
    <path
      fill="#34A853"
      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
    />
  </svg>
);

interface AdminPanelProps {
  onBackToCatalog: () => void;
}

type AdminTab = 'list' | 'upload' | 'guide';

interface UploadQueueItem {
  queueId: string;
  mode: 'create' | 'replace-audio';
  audioFile: File;
  coverFile: File | null;
  coverPreviewUrl: string | null;
  title: string;
  trackNumber: number;
  orderIndex: number;
  isActive: boolean;
  status: 'queued' | 'uploading' | 'done' | 'error';
  progressPercent: number;
  loadedBytes: number;
  errorMessage?: string;
  resumeUploadId?: string;
  resumeTrackId?: string;
}

const PAGE_SIZE = 25;
const UPLOAD_CONCURRENCY = 2;

function stripExtension(filename: string): string {
  return filename.replace(/\.[^/.]+$/, '');
}

function normalizeMatchKey(filename: string): string {
  return stripExtension(filename).trim().toLowerCase();
}

export const AdminPanel: React.FC<AdminPanelProps> = ({ onBackToCatalog }) => {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

  // Email/password login fields
  const [showPasswordLogin, setShowPasswordLogin] = useState(false);
  const [emailInput, setEmailInput] = useState(ADMIN_EMAIL);
  const [passwordInput, setPasswordInput] = useState('');

  // Catalog & stats state
  const [tracks, setTracks] = useState<CatalogTrack[]>([]);
  const [stats, setStats] = useState<AdminStatsResponse>({
    totalStarted: 0,
    totalCompleted: 0,
    statsByTrack: {},
  });
  const [statsLoaded, setStatsLoaded] = useState(false);
  const [activeTab, setActiveTab] = useState<AdminTab>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [bannerMessage, setBannerMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [copiedClientLink, setCopiedClientLink] = useState(false);

  const clientShareUrl = useMemo(() => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    if (origin.includes('://ais-dev-')) {
      return origin.replace('://ais-dev-', '://ais-pre-');
    }
    return origin;
  }, []);

  const handleCopyClientLink = async () => {
    if (!clientShareUrl) return;
    try {
      await navigator.clipboard.writeText(clientShareUrl);
      setCopiedClientLink(true);
      setTimeout(() => setCopiedClientLink(false), 2500);
    } catch {
      setBannerMessage({ type: 'ok', text: `Link para clientes: ${clientShareUrl}` });
    }
  };

  // Unified Global Cover state (1 image for all existing & future tracks)
  const [globalCoverUrl, setGlobalCoverUrl] = useState('');
  const [globalCoverFilename, setGlobalCoverFilename] = useState('');
  const [globalCoverFile, setGlobalCoverFile] = useState<File | null>(null);
  const [globalCoverPreview, setGlobalCoverPreview] = useState<string | null>(null);
  const [globalCoverLoadError, setGlobalCoverLoadError] = useState(false);
  const [uploadingGlobalCover, setUploadingGlobalCover] = useState(false);
  const [globalCoverProgress, setGlobalCoverProgress] = useState(0);
  const globalCoverInputRef = useRef<HTMLInputElement | null>(null);
  const reconnectAudioInputRef = useRef<HTMLInputElement | null>(null);

  // WhatsApp ordering configuration
  const [whatsappInput, setWhatsappInput] = useState('');
  const [savingWhatsapp, setSavingWhatsapp] = useState(false);

  // Estimated tracklist / repertoire notes
  const [tracklistInput, setTracklistInput] = useState('');
  const [savingTracklist, setSavingTracklist] = useState(false);

  // Multi-file high-speed upload queue state
  const [uploadQueue, setUploadQueue] = useState<UploadQueueItem[]>([]);
  const [batchIsActive, setBatchIsActive] = useState(true);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [transferMbps, setTransferMbps] = useState(0);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const coverInputRef = useRef<HTMLInputElement | null>(null);
  const uploadSpeedSampleRef = useRef<{ bytes: number; time: number }>({ bytes: 0, time: Date.now() });

  // Edit / Replace / Delete modals
  const [editingTrack, setEditingTrack] = useState<CatalogTrack | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editNumber, setEditNumber] = useState('1');
  const [editOrder, setEditOrder] = useState('1');
  const [savingEdit, setSavingEdit] = useState(false);

  const [replacingAudioTrack, setReplacingAudioTrack] = useState<CatalogTrack | null>(null);
  const [replaceAudioFile, setReplaceAudioFile] = useState<File | null>(null);
  const [replacingAudioLoading, setReplacingAudioLoading] = useState(false);
  const [replaceAudioProgress, setReplaceAudioProgress] = useState(0);

  const [replacingCoverTrack, setReplacingCoverTrack] = useState<CatalogTrack | null>(null);
  const [replaceCoverFile, setReplaceCoverFile] = useState<File | null>(null);
  const [replacingCoverLoading, setReplacingCoverLoading] = useState(false);
  const [replaceCoverProgress, setReplaceCoverProgress] = useState(0);

  const [deletingTrack, setDeletingTrack] = useState<CatalogTrack | null>(null);
  const [deletingLoading, setDeletingLoading] = useState(false);
  const [confirmDeleteMissingOpen, setConfirmDeleteMissingOpen] = useState(false);
  const [deletingMissingLoading, setDeletingMissingLoading] = useState(false);

  // MEGA 20 GB Free Cloud Session (non-Google, primary)
  const [megaEmailInput, setMegaEmailInput] = useState('');
  const [megaPasswordInput, setMegaPasswordInput] = useState('');
  const [mega2faInput, setMega2faInput] = useState('');
  const [showMega2fa, setShowMega2fa] = useState(false);
  const [connectingMega, setConnectingMega] = useState(false);
  const [disconnectingMega, setDisconnectingMega] = useState(false);
  const [megaError, setMegaError] = useState<string | null>(null);
  const [showS3Advanced, setShowS3Advanced] = useState(false);

  // Google Drive Cloud Session (optional legacy fallback, strictly in-memory token state)
  const [driveConnected, setDriveConnected] = useState<boolean>(() => Boolean(getCachedDriveToken()));
  const [driveEmail, setDriveEmail] = useState<string | null>(() => getCachedDriveEmail());
  const [driveQuota, setDriveQuota] = useState<DriveStorageQuota | null>(null);
  const [driveCustomEmail, setDriveCustomEmail] = useState('');
  const [showCustomDriveAccount, setShowCustomDriveAccount] = useState(false);
  const [showDrive403Help, setShowDrive403Help] = useState(false);
  const [showDriveFallback, setShowDriveFallback] = useState(false);
  const [connectingDrive, setConnectingDrive] = useState(false);
  const [refreshingCloud, setRefreshingCloud] = useState(false);

  const cloudStorage = stats.cloudStorage;
  const useS3Cloud = Boolean(cloudStorage?.s3Configured && cloudStorage?.s3Connected);
  const useMegaCloud = Boolean(cloudStorage?.megaConnected);
  const useServerCloud = useS3Cloud || useMegaCloud;

  const isAuthorizedAdmin = Boolean(
    user && user.email?.toLowerCase() === ADMIN_EMAIL && user.emailVerified
  );

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      setAuthReady(true);
      if (!currentUser) {
        clearDriveToken();
        setDriveConnected(false);
        setDriveEmail(null);
        setDriveQuota(null);
      }
    });
    return () => unsub();
  }, []);

  // Load tracks & unified global cover settings from Firestore when authorized admin is signed in
  useEffect(() => {
    if (!authReady || !isAuthorizedAdmin) {
      setTracks([]);
      return;
    }

    const unsub = onSnapshot(
      collection(db, 'tracks'),
      (snapshot) => {
        const items: CatalogTrack[] = snapshot.docs.map((d) => d.data() as CatalogTrack);
        items.sort((a, b) => a.orderIndex - b.orderIndex || a.trackNumber - b.trackNumber);
        setTracks(items);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'tracks');
      }
    );

    const unsubSettings = onSnapshot(
      doc(db, 'settings', 'catalog'),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as {
            globalCoverUrl?: string;
            globalCoverFilename?: string;
          };
          if (typeof data.globalCoverUrl === 'string') {
            setGlobalCoverUrl(data.globalCoverUrl);
          }
          if (typeof data.globalCoverFilename === 'string') {
            setGlobalCoverFilename(data.globalCoverFilename);
          }
        }
      },
      (error) => {
        console.error('Admin settings snapshot error:', error);
      }
    );

    void fetch('/api/catalog/settings')
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            globalCoverUrl?: string;
            globalCoverFilename?: string;
            whatsappNumber?: string;
            estimatedTracklist?: string;
          } | null
        ) => {
          if (data?.globalCoverUrl) {
            setGlobalCoverUrl(data.globalCoverUrl);
            setGlobalCoverFilename(data.globalCoverFilename || '');
          }
          if (typeof data?.whatsappNumber === 'string') {
            setWhatsappInput(data.whatsappNumber);
          }
          if (typeof data?.estimatedTracklist === 'string') {
            setTracklistInput(data.estimatedTracklist);
          }
        }
      )
      .catch(() => {});

    return () => {
      unsub();
      unsubSettings();
    };
  }, [authReady, isAuthorizedAdmin]);

  const nextSequenceDefaults = useMemo(() => {
    const maxTrackNum = tracks.length > 0 ? Math.max(...tracks.map((t) => t.trackNumber || 0)) : 0;
    const maxTrackOrder = tracks.length > 0 ? Math.max(...tracks.map((t) => t.orderIndex || 0)) : 0;
    const maxQueueNum =
      uploadQueue.length > 0 ? Math.max(...uploadQueue.map((q) => q.trackNumber || 0)) : 0;
    const maxQueueOrder =
      uploadQueue.length > 0 ? Math.max(...uploadQueue.map((q) => q.orderIndex || 0)) : 0;
    return {
      nextNumber: Math.max(maxTrackNum, maxQueueNum) + 1,
      nextOrder: Math.max(maxTrackOrder, maxQueueOrder) + 1,
    };
  }, [tracks, uploadQueue]);

  const missingAudioTracks = useMemo(() => {
    if (!statsLoaded) return [];
    return tracks.filter((t) => !stats.statsByTrack[t.id]?.audioReady);
  }, [statsLoaded, tracks, stats.statsByTrack]);

  const fetchAdminStats = async () => {
    if (!user || !isAuthorizedAdmin) return;
    try {
      const token = await user.getIdToken();
      const res = await fetch('/api/admin/stats', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = (await res.json()) as AdminStatsResponse;
        setStats(data);
        setStatsLoaded(true);
      }
    } catch {
      // ignore transient network errors
    }
  };

  useEffect(() => {
    if (isAuthorizedAdmin) {
      void fetchAdminStats();
    }
  }, [isAuthorizedAdmin, tracks.length]);

  const handleGoogleLogin = async () => {
    setAuthError(null);
    setAuthLoading(true);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth, provider);
    } catch (err) {
      setAuthError(
        err instanceof Error
          ? `No se pudo iniciar sesión con Google: ${err.message}`
          : 'Error al iniciar sesión con Google.'
      );
    } finally {
      setAuthLoading(false);
    }
  };

  const handleEmailPasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      await signInWithEmailAndPassword(auth, emailInput.trim(), passwordInput);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('operation-not-allowed') || msg.includes('auth/operation-not-allowed')) {
        setAuthError(
          'El método Correo/Contraseña aún no está activado en Firebase Console. Podés ingresar ahora mismo con tu cuenta de Google (djangelo19@gmail.com) o habilitar Email/Password en Authentication -> Sign-in method.'
        );
      } else {
        setAuthError(
          'Credenciales inválidas o correo no verificado. Verificá tu correo y contraseña o ingresá con Google.'
        );
      }
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLogout = async () => {
    await signOutDriveSession();
    setDriveConnected(false);
    setDriveEmail(null);
    setDriveQuota(null);
    await signOut(auth);
  };

  const refreshDriveQuota = async () => {
    const q = await getDriveStorageQuota();
    setDriveQuota(q);
  };

  const ensureDriveConnected = async (): Promise<boolean> => {
    if (getCachedDriveToken()) {
      setDriveConnected(true);
      setDriveEmail(getCachedDriveEmail());
      return true;
    }
    setConnectingDrive(true);
    setBannerMessage(null);
    try {
      // Do NOT force login_hint so Google displays all accounts (including ones with free space)
      const res = await connectGoogleDrive();
      setDriveConnected(true);
      setDriveEmail(res.email);
      void refreshDriveQuota();
      return true;
    } catch (err) {
      setDriveConnected(false);
      setShowDrive403Help(true);
      setBannerMessage({
        type: 'err',
        text:
          err instanceof Error
            ? err.message
            : 'Conectá Google Drive para guardar tus archivos en la nube.',
      });
      return false;
    } finally {
      setConnectingDrive(false);
    }
  };

  const handleConnectDriveClick = async (specificEmail?: string) => {
    setConnectingDrive(true);
    setBannerMessage(null);
    try {
      const res = await connectGoogleDrive(specificEmail);
      setDriveConnected(true);
      setDriveEmail(res.email);
      setShowCustomDriveAccount(false);
      setShowDrive403Help(false);
      setDriveCustomEmail('');
      const q = await getDriveStorageQuota();
      setDriveQuota(q);
      setBannerMessage({
        type: q && q.freeBytes < 100 * 1024 * 1024 ? 'err' : 'ok',
        text:
          q && q.freeBytes < 100 * 1024 * 1024
            ? `Conectaste "${res.email}", pero esta cuenta tiene muy poco espacio libre (${formatFileSize(
                q.freeBytes
              )}). Tocá "Cambiar cuenta Google Drive" y usá una de tus otras cuentas con espacio libre.`
            : `Nube Google Drive conectada con "${res.email}"${
                q ? ` (${formatFileSize(q.freeBytes)} libres)` : ''
              }. Todo lo que subas se guarda en la nube y ya podés borrarlo de tu computadora.`,
      });
    } catch (err) {
      setDriveConnected(Boolean(getCachedDriveToken()));
      setShowDrive403Help(true);
      setBannerMessage({
        type: 'err',
        text:
          err instanceof Error
            ? err.message
            : 'No se pudo conectar Google Drive.',
      });
    } finally {
      setConnectingDrive(false);
    }
  };

  const handleRefreshCloudStatus = async () => {
    setRefreshingCloud(true);
    try {
      await fetchAdminStats();
    } finally {
      setRefreshingCloud(false);
    }
  };

  const handleMegaConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !isAuthorizedAdmin) return;
    setMegaError(null);
    setBannerMessage(null);
    setConnectingMega(true);
    try {
      const token = await user.getIdToken();
      const res = await fetch('/api/admin/mega/connect', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: megaEmailInput.trim(),
          password: megaPasswordInput,
          ...(showMega2fa && mega2faInput.trim() ? { secondFactorCode: mega2faInput.trim() } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        email?: string;
        spaceUsed?: number;
        spaceTotal?: number;
        needs2fa?: boolean;
        error?: string;
      };
      if (!res.ok) {
        if (json.needs2fa) setShowMega2fa(true);
        throw new Error(json.error || 'No se pudo conectar con MEGA.');
      }

      setMegaPasswordInput('');
      setMega2faInput('');
      setShowMega2fa(false);
      await fetchAdminStats();
      const freeBytes =
        json.spaceTotal && json.spaceTotal > 0
          ? Math.max(0, json.spaceTotal - (json.spaceUsed || 0))
          : 0;
      setBannerMessage({
        type: 'ok',
        text: `Nube MEGA conectada (${json.email || megaEmailInput.trim()})${
          freeBytes > 0 ? ` · ${formatFileSize(freeBytes)} libres` : ''
        }. Ya podés subir tus MP3 y luego borrarlos de tu Windows 7.`,
      });
    } catch (err) {
      setMegaError(err instanceof Error ? err.message : 'No se pudo conectar con MEGA.');
    } finally {
      setConnectingMega(false);
    }
  };

  const handleMegaDisconnect = async () => {
    if (!user || !isAuthorizedAdmin) return;
    setDisconnectingMega(true);
    setBannerMessage(null);
    try {
      const token = await user.getIdToken();
      await fetch('/api/admin/mega/disconnect', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      await fetchAdminStats();
      setBannerMessage({
        type: 'ok',
        text: 'Sesión de MEGA desconectada. Tus canciones ya subidas siguen funcionando normalmente para tus clientes.',
      });
    } finally {
      setDisconnectingMega(false);
    }
  };

  const uploadFormWithProgress = (
    url: string,
    formData: FormData,
    idToken: string,
    onProgress: (pct: number) => void
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);
      xhr.timeout = 120000;
      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          onProgress(Math.min(94, Math.max(4, Math.round((evt.loaded / evt.total) * 94))));
        }
      };
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(data);
          } else {
            reject(new Error(typeof data.error === 'string' ? data.error : `Error HTTP ${xhr.status}`));
          }
        } catch {
          reject(new Error(`Respuesta inválida del servidor (${xhr.status}).`));
        }
      };
      xhr.onerror = () => reject(new Error('Error de red al subir la imagen.'));
      xhr.ontimeout = () => reject(new Error('Tiempo de espera agotado al subir la imagen.'));
      xhr.send(formData);
    });

  const uploadMp3ViaServerChunks = async (params: {
    trackId: string;
    audioFile: File;
    coverFile?: File | null;
    mode: 'create' | 'replace-audio';
    isActive: boolean;
    idToken: string;
    onProgressBytes?: (loaded: number, total: number) => void;
  }): Promise<{
    cloudRef: string;
    coverUrl: string;
    originalCoverFilename: string;
    durationSeconds: number;
    fileSizeBytes: number;
  }> => {
    const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB chunks
    const totalBytes = params.audioFile.size;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / CHUNK_SIZE));

    const initRes = await fetch('/api/admin/uploads/init', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        trackId: params.trackId,
        originalAudioFilename: params.audioFile.name,
        fileSizeBytes: totalBytes,
        totalChunks,
        mode: params.mode,
      }),
    });

    const initData = (await initRes.json().catch(() => ({}))) as {
      uploadId?: string;
      nextChunkIndex?: number;
      error?: string;
    };
    if (!initRes.ok || !initData.uploadId) {
      throw new Error(initData.error || 'No se pudo iniciar la subida a la nube.');
    }

    const uploadId = initData.uploadId;
    const nextChunk = Number(initData.nextChunkIndex || 0);

    for (let idx = nextChunk; idx < totalChunks; idx++) {
      const start = idx * CHUNK_SIZE;
      const end = Math.min(totalBytes, start + CHUNK_SIZE);
      const chunkSlice = params.audioFile.slice(start, end);

      let chunkOk = false;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const chunkRes = await fetch(
            `/api/admin/uploads/${encodeURIComponent(uploadId)}/chunk?chunkIndex=${idx}`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${params.idToken}`,
                'Content-Type': 'application/octet-stream',
              },
              body: chunkSlice,
            }
          );
          if (!chunkRes.ok) {
            const errJson = (await chunkRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(errJson.error || `Error HTTP ${chunkRes.status}`);
          }
          chunkOk = true;
          break;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error('Error enviando fragmento.');
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      }
      if (!chunkOk) {
        throw lastErr || new Error('Se cortó la conexión enviando el archivo.');
      }
      params.onProgressBytes?.(end, totalBytes);
    }

    const completeForm = new FormData();
    completeForm.append('isActive', params.isActive ? 'true' : 'false');
    if (params.mode === 'create' && params.coverFile) {
      completeForm.append('cover', params.coverFile, params.coverFile.name);
    }

    const completeRes = await fetch(
      `/api/admin/uploads/${encodeURIComponent(uploadId)}/complete`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${params.idToken}` },
        body: completeForm,
      }
    );
    const completed = (await completeRes.json().catch(() => ({}))) as {
      cloudRef?: string;
      coverUrl?: string;
      originalCoverFilename?: string;
      durationSeconds?: number;
      fileSizeBytes?: number;
      error?: string;
    };
    if (!completeRes.ok || !completed.cloudRef) {
      throw new Error(completed.error || 'No se pudo finalizar el guardado en la nube.');
    }
    if (
      !completed.cloudRef.startsWith('mega:') &&
      !completed.cloudRef.startsWith('s3:') &&
      !completed.cloudRef.startsWith('gdrive:')
    ) {
      throw new Error('La nube no devolvió una referencia permanente válida.');
    }

    return {
      cloudRef: completed.cloudRef,
      coverUrl: completed.coverUrl || '',
      originalCoverFilename: completed.originalCoverFilename || '',
      durationSeconds: Number(completed.durationSeconds || 0),
      fileSizeBytes: Number(completed.fileSizeBytes || totalBytes),
    };
  };

  const handleSaveWhatsapp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !isAuthorizedAdmin) return;
    setSavingWhatsapp(true);
    setBannerMessage(null);
    try {
      const token = await user.getIdToken();
      const res = await fetch('/api/admin/settings/whatsapp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ whatsappNumber: whatsappInput }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        whatsappNumber?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'No se pudo guardar el número de WhatsApp.');
      }
      const saved = json.whatsappNumber || '';
      setWhatsappInput(saved);
      setBannerMessage({
        type: 'ok',
        text: saved
          ? `Número de WhatsApp guardado (${saved}). El botón "Pedir pendrive" ya redirige a tu WhatsApp.`
          : 'Número de WhatsApp borrado.',
      });
    } catch (err) {
      setBannerMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al guardar el número de WhatsApp.',
      });
    } finally {
      setSavingWhatsapp(false);
    }
  };

  const handleSaveTracklist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !isAuthorizedAdmin) return;
    setSavingTracklist(true);
    setBannerMessage(null);
    try {
      const token = await user.getIdToken();
      const res = await fetch('/api/admin/settings/tracklist', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ estimatedTracklist: tracklistInput }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        estimatedTracklist?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'No se pudo guardar el listado estimado.');
      }
      setTracklistInput(json.estimatedTracklist || '');
      setBannerMessage({
        type: 'ok',
        text: 'Listado estimado del pendrive guardado y publicado arriba del reproductor.',
      });
    } catch (err) {
      setBannerMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al guardar el listado estimado.',
      });
    } finally {
      setSavingTracklist(false);
    }
  };

  const uploadGlobalCoverFile = async (file: File) => {
    if (!user || !isAuthorizedAdmin) return;
    if (!useServerCloud && !getCachedDriveToken()) {
      setBannerMessage({
        type: 'err',
        text: 'Primero conectá tu cuenta gratis de MEGA arriba (20 GB, sin Google) para guardar la carátula en la nube.',
      });
      return;
    }

    if (globalCoverPreview) URL.revokeObjectURL(globalCoverPreview);
    const localPreview = URL.createObjectURL(file);
    setGlobalCoverFile(file);
    setGlobalCoverPreview(localPreview);
    setBannerMessage(null);
    setUploadingGlobalCover(true);
    setGlobalCoverProgress(2);

    try {
      const idToken = await user.getIdToken();
      let coverUrl = '';

      if (useServerCloud) {
        const fd = new FormData();
        fd.append('cover', file, file.name);
        const uploaded = await uploadFormWithProgress(
          '/api/admin/global-cover',
          fd,
          idToken,
          (pct) => setGlobalCoverProgress(pct)
        );
        coverUrl = String(uploaded.globalCoverUrl || '');
      } else {
        const driveUploaded = await uploadFileToGoogleDrive(file, {
          mimeType: file.type || 'image/jpeg',
          onProgressBytes: (loaded, total) => {
            if (total > 0) {
              setGlobalCoverProgress(Math.min(90, Math.max(5, Math.round((loaded / total) * 90))));
            }
          },
        });

        coverUrl = `/api/covers/drive/${encodeURIComponent(
          driveUploaded.fileId
        )}/${encodeURIComponent(file.name)}?v=${Date.now()}`;

        setGlobalCoverProgress(94);

        await fetch('/api/admin/settings/global-cover-ref', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${idToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            globalCoverUrl: coverUrl,
            globalCoverFilename: file.name,
          }),
        }).catch(() => {});
      }

      if (!coverUrl) {
        throw new Error('No se obtuvo la URL de la carátula subida.');
      }

      await setDoc(doc(db, 'settings', 'catalog'), {
        globalCoverUrl: coverUrl,
        globalCoverFilename: file.name,
        updatedBy: user.uid,
        updatedAt: serverTimestamp(),
      });

      // Propagate the unified cloud cover across all existing tracks in Firestore (chunks of 450)
      if (tracks.length > 0) {
        try {
          const CHUNK_SIZE = 450;
          for (let i = 0; i < tracks.length; i += CHUNK_SIZE) {
            const slice = tracks.slice(i, i + CHUNK_SIZE);
            const batch = writeBatch(db);
            for (const tr of slice) {
              batch.update(doc(db, 'tracks', tr.id), {
                coverUrl,
                originalCoverFilename: file.name,
                updatedAt: serverTimestamp(),
              });
            }
            await batch.commit();
          }
        } catch (batchErr) {
          console.error('Batch track cover sync warning:', batchErr);
        }
      }

      setGlobalCoverUrl(coverUrl);
      setGlobalCoverFilename(file.name);
      setGlobalCoverLoadError(false);
      URL.revokeObjectURL(localPreview);
      setGlobalCoverFile(null);
      setGlobalCoverPreview(null);
      if (globalCoverInputRef.current) globalCoverInputRef.current.value = '';
      setGlobalCoverProgress(100);
      void fetchAdminStats();

      setBannerMessage({
        type: 'ok',
        text: `Carátula única "${file.name}" guardada en la nube y aplicada a los ${tracks.length} enganchados. Ya podés borrarla de tu computadora.`,
      });
    } catch (err) {
      if (!useServerCloud && !getCachedDriveToken()) setDriveConnected(false);
      setBannerMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo subir la carátula única a la nube.',
      });
    } finally {
      setUploadingGlobalCover(false);
      setGlobalCoverProgress(0);
    }
  };

  const handleGlobalCoverSelect = (file: File | null) => {
    if (!file) return;
    void uploadGlobalCoverFile(file);
  };

  const addFilesToUploadQueue = (fileList: FileList | File[]) => {
    const allFiles = Array.from(fileList);
    const mp3Files = allFiles
      .filter((f) => f.name.toLowerCase().endsWith('.mp3'))
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { numeric: true, sensitivity: 'base' }));
    const imageFiles = allFiles.filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f.name));

    if (mp3Files.length === 0 && imageFiles.length === 0) {
      setBannerMessage({
        type: 'err',
        text: 'Seleccioná archivos MP3 (y opcionalmente portadas JPG, JPEG, PNG o WEBP).',
      });
      return;
    }

    const imageMap = new Map<string, File>();
    for (const img of imageFiles) {
      imageMap.set(normalizeMatchKey(img.name), img);
    }

    setUploadQueue((prev) => {
      // Attach any dropped cover images to existing queued MP3s with matching filename
      const updatedExisting = prev.map((item) => {
        if (item.coverFile) return item;
        const matched = imageMap.get(normalizeMatchKey(item.audioFile.name));
        if (!matched) return item;
        return {
          ...item,
          coverFile: matched,
          coverPreviewUrl: URL.createObjectURL(matched),
        };
      });

      const baseMaxNum = Math.max(
        tracks.length > 0 ? Math.max(...tracks.map((t) => t.trackNumber || 0)) : 0,
        updatedExisting.length > 0 ? Math.max(...updatedExisting.map((q) => q.trackNumber || 0)) : 0
      );
      const baseMaxOrder = Math.max(
        tracks.length > 0 ? Math.max(...tracks.map((t) => t.orderIndex || 0)) : 0,
        updatedExisting.length > 0 ? Math.max(...updatedExisting.map((q) => q.orderIndex || 0)) : 0
      );

      const newItems: UploadQueueItem[] = mp3Files.map((audioFile, idx) => {
        const matchedCover = imageMap.get(normalizeMatchKey(audioFile.name)) || null;
        return {
          queueId: `q_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
          mode: 'create',
          audioFile,
          coverFile: matchedCover,
          coverPreviewUrl: matchedCover ? URL.createObjectURL(matchedCover) : null,
          title: stripExtension(audioFile.name).slice(0, 180),
          trackNumber: baseMaxNum + idx + 1,
          orderIndex: baseMaxOrder + idx + 1,
          isActive: batchIsActive,
          status: 'queued',
          progressPercent: 0,
          loadedBytes: 0,
        };
      });

      return [...updatedExisting, ...newItems];
    });
  };

  const handleReconnectMissingMp3 = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const mp3Files = Array.from(fileList).filter((f) => f.name.toLowerCase().endsWith('.mp3'));
    if (mp3Files.length === 0) {
      setBannerMessage({
        type: 'err',
        text: 'Seleccioná archivos MP3 para reconectar con tus enganchados existentes.',
      });
      return;
    }

    const byExactFilename = new Map<string, CatalogTrack>();
    const byStem = new Map<string, CatalogTrack>();
    const byTitle = new Map<string, CatalogTrack>();

    for (const tr of missingAudioTracks) {
      byExactFilename.set(tr.originalAudioFilename.trim().toLowerCase(), tr);
      byStem.set(normalizeMatchKey(tr.originalAudioFilename), tr);
      byTitle.set(normalizeMatchKey(tr.title), tr);
    }

    const matchedItems: UploadQueueItem[] = [];
    const unmatchedFiles: File[] = [];
    const usedTrackIds = new Set(
      uploadQueue
        .filter((q) => q.mode === 'replace-audio' && q.resumeTrackId)
        .map((q) => q.resumeTrackId as string)
    );

    for (let i = 0; i < mp3Files.length; i++) {
      const f = mp3Files[i];
      const exactKey = f.name.trim().toLowerCase();
      const stemKey = normalizeMatchKey(f.name);
      const target =
        byExactFilename.get(exactKey) || byStem.get(stemKey) || byTitle.get(stemKey) || null;

      if (target && !usedTrackIds.has(target.id)) {
        usedTrackIds.add(target.id);
        matchedItems.push({
          queueId: `rec_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
          mode: 'replace-audio',
          resumeTrackId: target.id,
          audioFile: f,
          coverFile: null,
          coverPreviewUrl: null,
          title: target.title,
          trackNumber: target.trackNumber,
          orderIndex: target.orderIndex,
          isActive: target.isActive,
          status: 'queued',
          progressPercent: 0,
          loadedBytes: 0,
        });
      } else if (!target) {
        unmatchedFiles.push(f);
      }
    }

    if (matchedItems.length === 0) {
      setBannerMessage({
        type: 'err',
        text: 'Ninguno de los MP3 seleccionados coincidió con los nombres de los enganchados faltantes. Podés subirlos desde "Subir enganchado" o usar el botón de audio individual en la tabla.',
      });
      return;
    }

    setUploadQueue((prev) => [...prev, ...matchedItems]);
    setActiveTab('upload');
    setBannerMessage({
      type: 'ok',
      text:
        unmatchedFiles.length > 0
          ? `Se emparejaron ${matchedItems.length} MP3 con sus enganchados existentes (${unmatchedFiles.length} no coincidieron). Tocá "Subir y publicar" abajo para restaurarlos.`
          : `Se emparejaron ${matchedItems.length} MP3 con sus enganchados existentes. Tocá "Subir y publicar" abajo para restaurarlos sin duplicar.`,
    });
  };

  const handleAssignCoversBatch = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const images = Array.from(fileList).filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f.name));
    if (images.length === 0) return;

    const imageMap = new Map<string, File>();
    for (const img of images) {
      imageMap.set(normalizeMatchKey(img.name), img);
    }

    let matchedCount = 0;
    setUploadQueue((prev) =>
      prev.map((item, idx) => {
        const byName = imageMap.get(normalizeMatchKey(item.audioFile.name));
        const chosen = byName || (images.length === prev.length ? images[idx] : null);
        if (!chosen) return item;
        matchedCount++;
        if (item.coverPreviewUrl) URL.revokeObjectURL(item.coverPreviewUrl);
        return {
          ...item,
          coverFile: chosen,
          coverPreviewUrl: URL.createObjectURL(chosen),
        };
      })
    );

    setBannerMessage({
      type: 'ok',
      text:
        matchedCount > 0
          ? `Se emparejaron ${matchedCount} portadas automáticamente con sus MP3.`
          : 'No coincidieron nombres de portada con los MP3 en cola. Podés asignarla individualmente o usar la portada compartida.',
    });
  };

  const updateQueueItem = (queueId: string, patch: Partial<UploadQueueItem>) => {
    setUploadQueue((prev) =>
      prev.map((item) => (item.queueId === queueId ? { ...item, ...patch } : item))
    );
  };

  const removeQueueItem = (queueId: string) => {
    setUploadQueue((prev) => {
      const target = prev.find((i) => i.queueId === queueId);
      if (target?.coverPreviewUrl) URL.revokeObjectURL(target.coverPreviewUrl);
      return prev.filter((i) => i.queueId !== queueId);
    });
  };

  const clearCompletedFromQueue = () => {
    setUploadQueue((prev) => {
      for (const item of prev) {
        if (item.status === 'done' && item.coverPreviewUrl) {
          URL.revokeObjectURL(item.coverPreviewUrl);
        }
      }
      return prev.filter((i) => i.status !== 'done');
    });
  };

  const handleUploadBatch = async () => {
    if (!user || !isAuthorizedAdmin) return;
    const pendingItems = uploadQueue.filter(
      (item) => item.status === 'queued' || item.status === 'error'
    );
    if (pendingItems.length === 0) {
      setBannerMessage({ type: 'err', text: 'Agregá al menos un archivo MP3 a la cola.' });
      return;
    }

    if (!useServerCloud && !getCachedDriveToken()) {
      setBannerMessage({
        type: 'err',
        text: 'Antes de subir, conectá tu cuenta gratis de MEGA arriba (solo correo y contraseña, sin Google) para guardar tus MP3 en la nube.',
      });
      return;
    }

    setBannerMessage(null);
    setUploading(true);
    setTransferMbps(0);
    uploadSpeedSampleRef.current = { bytes: 0, time: Date.now() };

    const bytesMap = new Map<string, number>();
    const speedTimer = window.setInterval(() => {
      let totalLoaded = 0;
      for (const v of bytesMap.values()) totalLoaded += v;
      const now = Date.now();
      const dtSec = (now - uploadSpeedSampleRef.current.time) / 1000;
      if (dtSec >= 0.35) {
        const dBytes = Math.max(0, totalLoaded - uploadSpeedSampleRef.current.bytes);
        const mbPerSec = dBytes / (1024 * 1024) / dtSec;
        setTransferMbps(Math.round(mbPerSec * 10) / 10);
        uploadSpeedSampleRef.current = { bytes: totalLoaded, time: now };
      }
    }, 400);

    let successCount = 0;
    let errorCount = 0;

    try {
      let cursor = 0;

      const worker = async () => {
        while (cursor < pendingItems.length) {
          const item = pendingItems[cursor++];
          const trackId =
            item.resumeTrackId || `trk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const effectiveCover = item.coverFile;
          const cleanTitle = (item.title.trim() || stripExtension(item.audioFile.name)).slice(0, 180);

          updateQueueItem(item.queueId, {
            status: 'uploading',
            progressPercent: Math.max(1, item.progressPercent || 1),
            resumeTrackId: trackId,
            errorMessage: undefined,
          });

          try {
            const uploadMode = item.mode === 'replace-audio' ? 'replace-audio' : 'create';
            const idToken = await user.getIdToken();

            let cloudRef = '';
            let uploadedCoverUrl = '';
            let uploadedCoverFilename = '';
            let durationSeconds = 0;
            let fileSizeBytes = item.audioFile.size;

            if (useServerCloud) {
              const cloudResult = await uploadMp3ViaServerChunks({
                trackId,
                audioFile: item.audioFile,
                coverFile: uploadMode === 'create' ? effectiveCover : null,
                mode: uploadMode,
                isActive: item.isActive,
                idToken,
                onProgressBytes: (loaded, total) => {
                  bytesMap.set(item.queueId, loaded);
                  const pct =
                    total > 0 ? Math.min(95, Math.max(2, Math.round((loaded / total) * 95))) : 50;
                  updateQueueItem(item.queueId, { progressPercent: pct, loadedBytes: loaded });
                },
              });
              cloudRef = cloudResult.cloudRef;
              uploadedCoverUrl = cloudResult.coverUrl;
              uploadedCoverFilename = cloudResult.originalCoverFilename;
              durationSeconds =
                cloudResult.durationSeconds > 0
                  ? cloudResult.durationSeconds
                  : await getAudioDurationFromFile(item.audioFile);
              fileSizeBytes = cloudResult.fileSizeBytes;
            } else {
              durationSeconds = await getAudioDurationFromFile(item.audioFile);
              const driveAudio = await uploadFileToGoogleDrive(item.audioFile, {
                mimeType: 'audio/mpeg',
                onProgressBytes: (loaded, total) => {
                  bytesMap.set(item.queueId, loaded);
                  const pct =
                    total > 0 ? Math.min(95, Math.max(2, Math.round((loaded / total) * 95))) : 50;
                  updateQueueItem(item.queueId, { progressPercent: pct, loadedBytes: loaded });
                },
              });
              cloudRef = makeDriveAudioRef(driveAudio.fileId);
              fileSizeBytes = driveAudio.fileSizeBytes;

              if (uploadMode === 'create' && effectiveCover) {
                updateQueueItem(item.queueId, { progressPercent: 96 });
                const driveCover = await uploadFileToGoogleDrive(effectiveCover, {
                  mimeType: effectiveCover.type || 'image/jpeg',
                });
                uploadedCoverFilename = effectiveCover.name;
                uploadedCoverUrl = `/api/covers/drive/${encodeURIComponent(
                  driveCover.fileId
                )}/${encodeURIComponent(effectiveCover.name)}?v=${Date.now()}`;
              }
            }

            updateQueueItem(item.queueId, { progressPercent: 98, loadedBytes: item.audioFile.size });

            if (uploadMode === 'replace-audio') {
              try {
                await updateDoc(doc(db, 'tracks', trackId), {
                  originalAudioFilename: item.audioFile.name,
                  storageProvider: 'server',
                  firebaseAudioPath: cloudRef,
                  durationSeconds,
                  fileSizeBytes,
                  updatedAt: serverTimestamp(),
                });
              } catch (fsErr) {
                handleFirestoreError(fsErr, OperationType.UPDATE, `tracks/${trackId}`);
              }
            } else {
              const resolvedCoverUrl = uploadedCoverUrl || globalCoverUrl || '';
              const resolvedCoverFilename =
                uploadedCoverFilename || (resolvedCoverUrl ? globalCoverFilename : '');

              const trackDoc = {
                id: trackId,
                trackNumber: Math.max(1, Math.min(100000, Number(item.trackNumber) || 1)),
                orderIndex: Math.max(0, Math.min(1000000, Number(item.orderIndex) || 0)),
                title: cleanTitle,
                originalAudioFilename: item.audioFile.name,
                originalCoverFilename: resolvedCoverFilename,
                coverUrl: resolvedCoverUrl,
                storageProvider: 'server' as const,
                firebaseAudioPath: cloudRef,
                durationSeconds,
                fileSizeBytes,
                isActive: item.isActive,
                ownerId: user.uid,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              };

              try {
                await setDoc(doc(db, 'tracks', trackId), trackDoc);
              } catch (fsErr) {
                if (useServerCloud) {
                  await fetch(`/api/admin/tracks/${encodeURIComponent(trackId)}`, {
                    method: 'DELETE',
                    headers: { Authorization: `Bearer ${idToken}` },
                  }).catch(() => {});
                }
                handleFirestoreError(fsErr, OperationType.CREATE, `tracks/${trackId}`);
              }
            }

            try {
              await fetch('/api/admin/tracks/register-cloud', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${idToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  trackId,
                  driveRef: cloudRef,
                  originalAudioFilename: item.audioFile.name,
                  durationSeconds,
                  fileSizeBytes,
                  isActive: item.isActive,
                }),
              });
            } catch {
              // Firestore sync fallback will still pick this up automatically
            }

            bytesMap.set(item.queueId, item.audioFile.size + (effectiveCover?.size || 0));
            updateQueueItem(item.queueId, {
              status: 'done',
              progressPercent: 100,
              loadedBytes: item.audioFile.size,
              resumeUploadId: undefined,
            });
            successCount++;
          } catch (err) {
            if (!useServerCloud && !getCachedDriveToken()) setDriveConnected(false);
            errorCount++;
            updateQueueItem(item.queueId, {
              status: 'error',
              errorMessage: err instanceof Error ? err.message : 'Error al subir este archivo a la nube.',
            });
          }
        }
      };

      const workerCount = Math.min(UPLOAD_CONCURRENCY, pendingItems.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (successCount > 0) {
        void fetchAdminStats();
      }

      if (errorCount === 0) {
        setBannerMessage({
          type: 'ok',
          text:
            successCount === 1
              ? '1 enganchado guardado en la nube. Ya podés borrar el archivo de tu computadora.'
              : `${successCount} enganchados guardados en la nube. Ya podés borrar esos archivos de tu computadora.`,
        });
      } else {
        setBannerMessage({
          type: 'err',
          text: `Se subieron ${successCount} enganchados a la nube y ${errorCount} tuvieron error. Revisá el motivo y reintentá.`,
        });
      }
    } finally {
      window.clearInterval(speedTimer);
      setUploading(false);
      setTransferMbps(0);
    }
  };

  const handleToggleActive = async (track: CatalogTrack) => {
    if (!user) return;
    const nextActive = !track.isActive;
    try {
      await updateDoc(doc(db, 'tracks', track.id), {
        isActive: nextActive,
        updatedAt: serverTimestamp(),
      });
      const idToken = await user.getIdToken();
      await fetch(`/api/admin/tracks/${encodeURIComponent(track.id)}/status`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isActive: nextActive }),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `tracks/${track.id}`);
    }
  };

  const handleMoveOrder = async (track: CatalogTrack, direction: 'up' | 'down') => {
    const idx = tracks.findIndex((t) => t.id === track.id);
    if (idx < 0) return;
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (swapIdx < 0 || swapIdx >= tracks.length) return;

    const other = tracks[swapIdx];
    const batch = writeBatch(db);
    const aOrder = track.orderIndex === other.orderIndex ? idx : other.orderIndex;
    const bOrder = track.orderIndex === other.orderIndex ? swapIdx : track.orderIndex;

    batch.update(doc(db, 'tracks', track.id), {
      orderIndex: aOrder,
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'tracks', other.id), {
      orderIndex: bOrder,
      updatedAt: serverTimestamp(),
    });

    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'tracks');
    }
  };

  const openEditModal = (track: CatalogTrack) => {
    setEditingTrack(track);
    setEditTitle(track.title);
    setEditNumber(String(track.trackNumber));
    setEditOrder(String(track.orderIndex));
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTrack) return;
    const trimmed = editTitle.trim().slice(0, 180);
    if (!trimmed) return;
    setSavingEdit(true);
    try {
      await updateDoc(doc(db, 'tracks', editingTrack.id), {
        title: trimmed,
        trackNumber: Math.max(1, Math.min(100000, Number(editNumber) || 1)),
        orderIndex: Math.max(0, Math.min(1000000, Number(editOrder) || 0)),
        updatedAt: serverTimestamp(),
      });
      setEditingTrack(null);
      setBannerMessage({ type: 'ok', text: `Cambios guardados en "${trimmed}".` });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `tracks/${editingTrack.id}`);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleReplaceAudioSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !replacingAudioTrack || !replaceAudioFile) return;
    if (!useServerCloud && !getCachedDriveToken()) {
      setBannerMessage({
        type: 'err',
        text: 'Conectá tu cuenta gratis de MEGA arriba antes de subir.',
      });
      return;
    }

    setReplacingAudioLoading(true);
    setReplaceAudioProgress(2);
    try {
      const idToken = await user.getIdToken();
      let cloudRef = '';
      let durationSeconds = 0;
      let fileSizeBytes = replaceAudioFile.size;

      if (useServerCloud) {
        const cloudResult = await uploadMp3ViaServerChunks({
          trackId: replacingAudioTrack.id,
          audioFile: replaceAudioFile,
          mode: 'replace-audio',
          isActive: replacingAudioTrack.isActive,
          idToken,
          onProgressBytes: (loaded, total) => {
            if (total > 0) {
              setReplaceAudioProgress(Math.min(95, Math.max(3, Math.round((loaded / total) * 95))));
            }
          },
        });
        cloudRef = cloudResult.cloudRef;
        durationSeconds =
          cloudResult.durationSeconds > 0
            ? cloudResult.durationSeconds
            : await getAudioDurationFromFile(replaceAudioFile);
        fileSizeBytes = cloudResult.fileSizeBytes;
      } else {
        durationSeconds = await getAudioDurationFromFile(replaceAudioFile);
        const driveAudio = await uploadFileToGoogleDrive(replaceAudioFile, {
          mimeType: 'audio/mpeg',
          onProgressBytes: (loaded, total) => {
            if (total > 0) {
              setReplaceAudioProgress(Math.min(95, Math.max(3, Math.round((loaded / total) * 95))));
            }
          },
        });
        cloudRef = makeDriveAudioRef(driveAudio.fileId);
        fileSizeBytes = driveAudio.fileSizeBytes;
      }

      setReplaceAudioProgress(97);
      await updateDoc(doc(db, 'tracks', replacingAudioTrack.id), {
        originalAudioFilename: replaceAudioFile.name,
        storageProvider: 'server',
        firebaseAudioPath: cloudRef,
        durationSeconds,
        fileSizeBytes,
        updatedAt: serverTimestamp(),
      });

      await fetch('/api/admin/tracks/register-cloud', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          trackId: replacingAudioTrack.id,
          driveRef: cloudRef,
          originalAudioFilename: replaceAudioFile.name,
          durationSeconds,
          fileSizeBytes,
          isActive: replacingAudioTrack.isActive,
        }),
      }).catch(() => {});

      setReplaceAudioProgress(100);
      setBannerMessage({
        type: 'ok',
        text: `Audio "${replaceAudioFile.name}" guardado en la nube. Ya podés borrarlo de tu PC.`,
      });
      setReplacingAudioTrack(null);
      setReplaceAudioFile(null);
      void fetchAdminStats();
    } catch (err) {
      if (!useServerCloud && !getCachedDriveToken()) setDriveConnected(false);
      setBannerMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo subir el audio a la nube.',
      });
    } finally {
      setReplacingAudioLoading(false);
      setReplaceAudioProgress(0);
    }
  };

  const handleReplaceCoverSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !replacingCoverTrack || !replaceCoverFile) return;
    if (!useServerCloud && !getCachedDriveToken()) {
      setBannerMessage({
        type: 'err',
        text: 'Conectá tu cuenta gratis de MEGA arriba antes de reemplazar la portada.',
      });
      return;
    }

    setReplacingCoverLoading(true);
    setReplaceCoverProgress(2);
    try {
      let coverUrl = '';
      if (useServerCloud) {
        const idToken = await user.getIdToken();
        const fd = new FormData();
        fd.append('cover', replaceCoverFile, replaceCoverFile.name);
        const uploaded = await uploadFormWithProgress(
          `/api/admin/tracks/${encodeURIComponent(replacingCoverTrack.id)}/replace-cover`,
          fd,
          idToken,
          (pct) => setReplaceCoverProgress(pct)
        );
        coverUrl = String(uploaded.coverUrl || '');
      } else {
        const driveCover = await uploadFileToGoogleDrive(replaceCoverFile, {
          mimeType: replaceCoverFile.type || 'image/jpeg',
          onProgressBytes: (loaded, total) => {
            if (total > 0) {
              setReplaceCoverProgress(Math.min(94, Math.max(5, Math.round((loaded / total) * 94))));
            }
          },
        });
        coverUrl = `/api/covers/drive/${encodeURIComponent(
          driveCover.fileId
        )}/${encodeURIComponent(replaceCoverFile.name)}?v=${Date.now()}`;
      }

      setReplaceCoverProgress(98);
      await updateDoc(doc(db, 'tracks', replacingCoverTrack.id), {
        originalCoverFilename: replaceCoverFile.name,
        coverUrl,
        updatedAt: serverTimestamp(),
      });

      setReplaceCoverProgress(100);
      setBannerMessage({ type: 'ok', text: 'Portada guardada en la nube correctamente.' });
      setReplacingCoverTrack(null);
      setReplaceCoverFile(null);
    } catch (err) {
      if (!useServerCloud && !getCachedDriveToken()) setDriveConnected(false);
      setBannerMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo guardar la portada en la nube.',
      });
    } finally {
      setReplacingCoverLoading(false);
      setReplaceCoverProgress(0);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!user || !deletingTrack) return;
    setDeletingLoading(true);
    try {
      const driveId = parseDriveFileId(deletingTrack.firebaseAudioPath);
      if (driveId) {
        await deleteDriveFileIfConnected(driveId);
      }
      const idToken = await user.getIdToken();
      await fetch(`/api/admin/tracks/${encodeURIComponent(deletingTrack.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      await deleteDoc(doc(db, 'tracks', deletingTrack.id));
      const isCloudS3 = deletingTrack.firebaseAudioPath?.startsWith('s3:');
      const isCloudMega = deletingTrack.firebaseAudioPath?.startsWith('mega:');
      setBannerMessage({
        type: 'ok',
        text:
          driveId || isCloudS3 || isCloudMega
            ? `Enganchado "${deletingTrack.title}" eliminado del catálogo y de la nube.`
            : `Enganchado "${deletingTrack.title}" eliminado.`,
      });
      setDeletingTrack(null);
      void fetchAdminStats();
    } catch (err) {
      setBannerMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al eliminar.',
      });
    } finally {
      setDeletingLoading(false);
    }
  };

  const handleDeleteAllMissingAudio = async () => {
    if (!user || missingAudioTracks.length === 0) return;
    setDeletingMissingLoading(true);
    try {
      const idToken = await user.getIdToken();
      const targets = [...missingAudioTracks];
      for (const tr of targets) {
        await fetch(`/api/admin/tracks/${encodeURIComponent(tr.id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${idToken}` },
        }).catch(() => {});
      }
      const CHUNK_SIZE = 450;
      for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
        const batch = writeBatch(db);
        for (const tr of targets.slice(i, i + CHUNK_SIZE)) {
          batch.delete(doc(db, 'tracks', tr.id));
        }
        await batch.commit();
      }
      setConfirmDeleteMissingOpen(false);
      setBannerMessage({
        type: 'ok',
        text: `Se limpiaron ${targets.length} enganchados que estaban sin MP3 en el servidor. Ya podés subir los archivos nuevos.`,
      });
      void fetchAdminStats();
    } catch (err) {
      setBannerMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al limpiar los enganchados sin audio.',
      });
    } finally {
      setDeletingMissingLoading(false);
    }
  };

  const filteredTracks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return tracks;
    return tracks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        String(t.trackNumber).includes(q) ||
        t.originalAudioFilename.toLowerCase().includes(q)
    );
  }, [tracks, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredTracks.length / PAGE_SIZE));
  const paginatedTracks = filteredTracks.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE
  );

  // Loading auth state
  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#08080A] flex items-center justify-center p-6">
        <div className="flex items-center gap-3 text-zinc-400 text-sm">
          <Loader2 className="w-4 h-4 animate-spin text-[#E11D2E]" />
          <span>Verificando sesión de administrador...</span>
        </div>
      </div>
    );
  }

  // Private Login Gate
  if (!user || !isAuthorizedAdmin) {
    return (
      <div className="min-h-screen bg-[#08080A] text-[#FAFAFA] flex flex-col justify-center items-center px-4 py-12">
        <div className="max-w-md w-full bg-[#131318] border border-white/10 rounded-xl p-8 space-y-6">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={onBackToCatalog}
              className="inline-flex items-center gap-2 text-xs font-medium text-zinc-400 hover:text-white transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Volver al catálogo</span>
            </button>
            <Shield className="w-5 h-5 text-[#E11D2E]" aria-hidden="true" />
          </div>

          <div className="space-y-2">
            <h1 className="font-display text-3xl font-bold tracking-tight text-white">
              Panel Privado · DJ Angelo
            </h1>
            <p className="text-sm text-zinc-400 leading-relaxed">
              Acceso exclusivo para administrar enganchados, portadas y estadísticas de reproducción.
            </p>
          </div>

          {user && !isAuthorizedAdmin && (
            <div className="p-4 rounded-lg bg-[#E11D2E]/10 border border-[#E11D2E]/40 text-xs text-zinc-200 space-y-3">
              <p>
                Iniciaste sesión como <span className="font-semibold text-white">{user.email}</span>
                {!user.emailVerified ? ' (correo sin verificar)' : ''}, pero esta cuenta no tiene permisos de administrador.
              </p>
              <button
                type="button"
                onClick={handleLogout}
                className="px-3 py-1.5 rounded bg-white/10 hover:bg-white/20 text-white font-medium"
              >
                Cerrar sesión y cambiar de cuenta
              </button>
            </div>
          )}

          {authError && (
            <div className="p-3.5 rounded-lg bg-[#E11D2E]/10 border border-[#E11D2E]/40 text-xs text-[#FCA5A5] leading-relaxed">
              {authError}
            </div>
          )}

          <div className="space-y-3">
            <button
              type="button"
              disabled={authLoading}
              onClick={handleGoogleLogin}
              className="w-full min-h-[46px] px-5 py-3 rounded-lg bg-white hover:bg-zinc-100 disabled:opacity-60 text-[#1F1F1F] border border-zinc-300 font-semibold text-sm flex items-center justify-center gap-2.5 transition-colors"
            >
              {authLoading ? <Loader2 className="w-4 h-4 animate-spin text-zinc-700" /> : <GoogleMark />}
              <span>Iniciar sesión con Google ({ADMIN_EMAIL})</span>
            </button>

            <button
              type="button"
              onClick={() => setShowPasswordLogin((v) => !v)}
              className="w-full py-2 text-xs text-zinc-400 hover:text-white transition-colors"
            >
              {showPasswordLogin
                ? 'Ocultar ingreso con correo y contraseña'
                : 'Ingresar con correo y contraseña'}
            </button>
          </div>

          {showPasswordLogin && (
            <form onSubmit={handleEmailPasswordLogin} className="space-y-4 pt-3 border-t border-white/10">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300" htmlFor="admin-email">
                  Correo electrónico
                </label>
                <input
                  id="admin-email"
                  type="email"
                  required
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-white/10 text-sm text-white focus:outline-none focus:border-[#E11D2E]"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300" htmlFor="admin-password">
                  Contraseña
                </label>
                <input
                  id="admin-password"
                  type="password"
                  required
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-white/10 text-sm text-white focus:outline-none focus:border-[#E11D2E]"
                />
              </div>
              <button
                type="submit"
                disabled={authLoading}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-lg bg-white text-[#08080A] hover:bg-zinc-200 font-semibold text-sm transition-colors"
              >
                Iniciar sesión
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  const activeCount = tracks.filter((t) => t.isActive).length;

  return (
    <div className="min-h-screen bg-[#08080A] text-[#FAFAFA]">
      {/* Admin Top Header */}
      <header className="border-b border-white/10 bg-[#0C0C0F]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={onBackToCatalog}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-medium text-zinc-200 transition-colors whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Ver catálogo público</span>
            </button>
            <div>
              <h1 className="font-display text-xl sm:text-2xl font-bold tracking-wide text-white">
                Administración · DJ ANGELO
              </h1>
              <p className="text-xs text-zinc-400">{user.email}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => void handleCopyClientLink()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-xs font-semibold text-white transition-colors whitespace-nowrap shrink-0"
            >
              {copiedClientLink ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>Link copiado</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copiar link para clientes</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-white/10 hover:border-white/25 text-xs font-medium text-zinc-200 transition-colors whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Cerrar sesión</span>
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-8">
        {/* 4-Column KPI Row */}
        <section aria-label="Estadísticas generales" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-[#131318] border border-white/[0.08] rounded-xl p-5">
            <p className="text-xs text-zinc-400">Enganchados cargados</p>
            <p className="font-mono-tabular text-2xl sm:text-3xl font-semibold text-white mt-1">
              {tracks.length}
            </p>
          </div>
          <div className="bg-[#131318] border border-white/[0.08] rounded-xl p-5">
            <p className="text-xs text-zinc-400">Activos en catálogo</p>
            <p className="font-mono-tabular text-2xl sm:text-3xl font-semibold text-white mt-1">
              {activeCount}
            </p>
          </div>
          <div className="bg-[#131318] border border-white/[0.08] rounded-xl p-5">
            <p className="text-xs text-zinc-400">Escuchas iniciadas</p>
            <p className="font-mono-tabular text-2xl sm:text-3xl font-semibold text-white mt-1">
              {stats.totalStarted}
            </p>
          </div>
          <div className="bg-[#131318] border border-white/[0.08] rounded-xl p-5">
            <p className="text-xs text-zinc-400">Escuchas completadas</p>
            <p className="font-mono-tabular text-2xl sm:text-3xl font-semibold text-[#E11D2E] mt-1">
              {stats.totalCompleted}
            </p>
          </div>
        </section>

        {/* Free Non-Google Cloud Storage Card (MEGA 20 GB primary, plus optional S3 / Drive) */}
        <section
          aria-label="Almacenamiento en la nube sin Google"
          className={`rounded-xl border p-5 space-y-4 ${
            useServerCloud
              ? 'bg-emerald-500/10 border-emerald-500/35'
              : 'bg-[#131318] border-[#E11D2E]/45'
          }`}
        >
          {useS3Cloud && cloudStorage ? (
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-start sm:items-center gap-3.5 min-w-0">
                <div className="w-10 h-10 rounded-lg bg-emerald-500/20 text-emerald-300 flex items-center justify-center shrink-0">
                  <Cloud className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="space-y-1 min-w-0">
                  <p className="text-sm font-bold text-white">
                    Nube externa conectada (Sin Google): {cloudStorage.s3ProviderLabel}
                  </p>
                  <p className="text-xs text-zinc-300 leading-relaxed">
                    Espacio: <span className="font-semibold text-white">{cloudStorage.s3Bucket}</span> ·{' '}
                    {cloudStorage.s3ObjectCount} archivo(s) guardados ({formatFileSize(cloudStorage.s3UsedBytes)} usados). Todo lo que subas se guarda en esta nube y ya podés borrarlo de tu Windows 7.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={refreshingCloud}
                onClick={() => void handleRefreshCloudStatus()}
                className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshingCloud ? 'animate-spin' : ''}`} />
                <span>Actualizar estado</span>
              </button>
            </div>
          ) : useMegaCloud && cloudStorage ? (
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-start sm:items-center gap-3.5 min-w-0">
                <div className="w-10 h-10 rounded-lg bg-emerald-500/20 text-emerald-300 flex items-center justify-center shrink-0">
                  <Cloud className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="space-y-1 min-w-0">
                  <p className="text-sm font-bold text-white">
                    Nube gratis MEGA conectada (Sin Google): {cloudStorage.megaEmail}
                  </p>
                  <p className="text-xs text-zinc-300 leading-relaxed">
                    {cloudStorage.megaSpaceTotal > 0 ? (
                      <>
                        Espacio:{' '}
                        <span className="font-semibold text-white">
                          {formatFileSize(Math.max(0, cloudStorage.megaSpaceTotal - cloudStorage.megaSpaceUsed))} libres
                        </span>{' '}
                        de {formatFileSize(cloudStorage.megaSpaceTotal)} ·{' '}
                      </>
                    ) : null}
                    Todo lo que subas se guarda directo en tu cuenta MEGA (carpeta &quot;DJ ANGELO - Catalogo MP3&quot;) y ya podés borrarlo de tu escritorio de Windows 7.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={refreshingCloud}
                  onClick={() => void handleRefreshCloudStatus()}
                  className="px-3.5 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-white inline-flex items-center gap-2 whitespace-nowrap"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${refreshingCloud ? 'animate-spin' : ''}`} />
                  <span>Actualizar</span>
                </button>
                <button
                  type="button"
                  disabled={disconnectingMega || uploading}
                  onClick={() => void handleMegaDisconnect()}
                  className="px-3.5 py-2 rounded-lg bg-white/5 hover:bg-white/15 text-xs font-medium text-zinc-200 whitespace-nowrap"
                >
                  {disconnectingMega ? 'Desconectando...' : 'Cambiar cuenta MEGA'}
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex items-start gap-3.5 min-w-0">
                  <div className="w-10 h-10 rounded-lg bg-[#E11D2E]/15 text-[#E11D2E] flex items-center justify-center shrink-0">
                    <Cloud className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <div className="space-y-1 min-w-0">
                    <p className="text-sm font-bold text-white">
                      Conectá tu nube gratis SIN Google · MEGA (20 GB gratis)
                    </p>
                    <p className="text-xs text-zinc-300 leading-relaxed">
                      La forma más fácil y rápida sin Google: creás una cuenta gratis en{' '}
                      <span className="font-semibold text-white">mega.nz</span> (20 GB gratis, sin tarjeta), iniciás sesión acá con tu correo y contraseña, subís tus MP3 desde Windows 7 y después ya podés borrarlos de tu escritorio.
                    </p>
                  </div>
                </div>
                <a
                  href="https://mega.nz/register"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0"
                >
                  <span>Crear cuenta gratis MEGA (20 GB)</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>

              {megaError && (
                <div className="p-3 rounded-lg bg-[#E11D2E]/15 border border-[#E11D2E]/40 text-xs text-[#FCA5A5]">
                  {megaError}
                </div>
              )}

              <form onSubmit={handleMegaConnect} className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                <div className="md:col-span-4 space-y-1">
                  <label className="block text-[11px] font-medium text-zinc-300" htmlFor="mega-email">
                    Correo de MEGA
                  </label>
                  <input
                    id="mega-email"
                    type="email"
                    required
                    value={megaEmailInput}
                    onChange={(e) => setMegaEmailInput(e.target.value)}
                    placeholder="tu-correo@ejemplo.com"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-white/15 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#E11D2E]"
                  />
                </div>
                <div className="md:col-span-4 space-y-1">
                  <label className="block text-[11px] font-medium text-zinc-300" htmlFor="mega-password">
                    Contraseña de MEGA
                  </label>
                  <input
                    id="mega-password"
                    type="password"
                    required
                    value={megaPasswordInput}
                    onChange={(e) => setMegaPasswordInput(e.target.value)}
                    placeholder="••••••••"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-white/15 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#E11D2E]"
                  />
                </div>
                {showMega2fa && (
                  <div className="md:col-span-2 space-y-1">
                    <label className="block text-[11px] font-medium text-amber-300" htmlFor="mega-2fa">
                      Código 2FA (6 dígitos)
                    </label>
                    <input
                      id="mega-2fa"
                      type="text"
                      inputMode="numeric"
                      value={mega2faInput}
                      onChange={(e) => setMega2faInput(e.target.value)}
                      placeholder="123456"
                      className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-amber-400/50 text-sm text-white font-mono-tabular focus:outline-none focus:border-amber-400"
                    />
                  </div>
                )}
                <div className={showMega2fa ? 'md:col-span-2' : 'md:col-span-4'}>
                  <button
                    type="submit"
                    disabled={connectingMega || !megaEmailInput.trim() || !megaPasswordInput}
                    className="w-full min-h-[42px] px-4 py-2.5 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] disabled:opacity-60 text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                  >
                    {connectingMega ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Conectando MEGA...</span>
                      </>
                    ) : (
                      <>
                        <Cloud className="w-4 h-4" />
                        <span>Conectar MEGA (20 GB)</span>
                      </>
                    )}
                  </button>
                </div>
              </form>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
                <span>
                  Tu contraseña solo se usa para abrir la conexión segura y no se guarda en archivos ni bases de datos. Los MP3 ya subidos siguen sonando siempre.
                </span>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowMega2fa((v) => !v)}
                    className="underline hover:text-white"
                  >
                    {showMega2fa ? 'Ocultar 2FA' : '¿Tenés código 2FA?'}
                  </button>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={() => setShowS3Advanced((v) => !v)}
                    className="underline hover:text-white"
                  >
                    {showS3Advanced ? 'Ocultar opción S3' : 'Opción avanzada S3'}
                  </button>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={() => setShowDriveFallback((v) => !v)}
                    className="underline hover:text-white"
                  >
                    {showDriveFallback ? 'Ocultar Drive' : 'Google Drive'}
                  </button>
                </div>
              </div>

              {showS3Advanced && (
                <div className="p-3.5 rounded-lg bg-[#08080A] border border-white/10 text-xs text-zinc-300 space-y-1.5">
                  <p className="font-semibold text-white">
                    Opción avanzada (Storj 25 GB / Backblaze B2 10 GB / Cloudflare R2 10 GB):
                  </p>
                  <p className="text-zinc-400">
                    Si preferís usar una nube S3 automática sin iniciar sesión cada vez, cargá estas 4 variables en Secrets y recargá:
                  </p>
                  <p className="font-mono-tabular text-[11px] text-zinc-400 break-all">
                    CLOUD_S3_ENDPOINT · CLOUD_S3_BUCKET · CLOUD_S3_ACCESS_KEY_ID · CLOUD_S3_SECRET_ACCESS_KEY
                  </p>
                </div>
              )}
            </div>
          )}

          {showDriveFallback && !useServerCloud && (
            <div className="pt-4 border-t border-white/10 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs text-zinc-300">
                  {driveConnected
                    ? `Respaldo Google Drive conectado (${driveEmail || 'Cuenta activa'})${
                        driveQuota ? ` · ${formatFileSize(driveQuota.freeBytes)} libres` : ''
                      }`
                    : 'Respaldo opcional con Google Drive:'}
                </p>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={connectingDrive || uploading}
                    onClick={() => void handleConnectDriveClick()}
                    className="px-3.5 py-2 rounded-lg bg-white hover:bg-zinc-100 disabled:opacity-60 text-[#1F1F1F] text-xs font-semibold inline-flex items-center gap-2 border border-zinc-300"
                  >
                    {connectingDrive ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-700" />
                    ) : (
                      <GoogleMark className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{driveConnected ? 'Cambiar cuenta Drive' : 'Conectar Drive'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={connectingDrive || uploading}
                    onClick={() => setShowCustomDriveAccount((v) => !v)}
                    className="px-3 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-zinc-200"
                  >
                    {showCustomDriveAccount ? 'Ocultar correo' : 'Otro Gmail'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowDrive403Help((v) => !v)}
                    className="px-3 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-xs text-amber-200"
                  >
                    {showDrive403Help ? 'Cerrar ayuda' : '¿Error 403?'}
                  </button>
                </div>
              </div>

              {showCustomDriveAccount && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!driveCustomEmail.trim()) return;
                    void handleConnectDriveClick(driveCustomEmail.trim());
                  }}
                  className="flex flex-col sm:flex-row sm:items-center gap-2"
                >
                  <input
                    type="email"
                    required
                    value={driveCustomEmail}
                    onChange={(e) => setDriveCustomEmail(e.target.value)}
                    placeholder="Escribí el otro Gmail (ej: indiolopez1016@gmail.com)"
                    className="flex-1 px-3 py-2 rounded-lg bg-[#08080A] border border-white/15 text-xs text-white"
                  />
                  <button
                    type="submit"
                    disabled={connectingDrive || uploading || !driveCustomEmail.trim()}
                    className="px-4 py-2 rounded-lg bg-[#E11D2E] text-white text-xs font-semibold shrink-0"
                  >
                    Entrar
                  </button>
                </form>
              )}

              {showDrive403Help && (
                <div className="p-3 rounded-lg bg-[#08080A] border border-amber-500/30 text-xs text-zinc-200 space-y-2">
                  <p>
                    Agregá tus otros Gmail en <strong>Usuarios de prueba (Test users)</strong> entrando con{' '}
                    <strong>djangelo19@gmail.com</strong>:
                  </p>
                  <a
                    href={DRIVE_CONSENT_CONSOLE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-500 text-black font-semibold text-xs"
                  >
                    <span>Autorizar otros Gmail</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Feedback Banner */}
        {bannerMessage && (
          <div
            role="status"
            className={`p-4 rounded-xl border text-sm flex items-center justify-between gap-4 ${
              bannerMessage.type === 'ok'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                : 'bg-[#E11D2E]/10 border-[#E11D2E]/40 text-[#FCA5A5]'
            }`}
          >
            <span>{bannerMessage.text}</span>
            <button
              type="button"
              onClick={() => setBannerMessage(null)}
              className="text-xs underline shrink-0"
            >
              Ocultar
            </button>
          </div>
        )}

        {/* Unified Single-Upload Global Cover Bar */}
        <section
          aria-label="Carátula única para todos los enganchados"
          className="bg-[#131318] border border-white/[0.08] rounded-xl p-5 sm:p-6 space-y-4"
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
            <div className="flex items-center gap-4 min-w-0">
              <img
                src={
                  globalCoverPreview ||
                  (!globalCoverLoadError && globalCoverUrl ? globalCoverUrl : '') ||
                  fallbackCoverImg
                }
                alt="Carátula única del catálogo"
                referrerPolicy="no-referrer"
                onError={() => {
                  if (!globalCoverPreview && globalCoverUrl) {
                    setGlobalCoverLoadError(true);
                  }
                }}
                className="w-16 h-16 sm:w-20 sm:h-20 rounded-lg object-cover bg-[#08080A] border border-white/15 shrink-0"
              />
              <div className="min-w-0 space-y-1">
                <h2 className="font-display text-lg font-bold text-white">
                  Carátula única para todos los enganchados
                </h2>
                <p className="text-xs sm:text-sm text-zinc-400">
                  Subí la imagen una sola vez y se aplicará automáticamente a los{' '}
                  <span className="text-white font-semibold font-mono-tabular">{tracks.length}</span>{' '}
                  enganchados cargados y a todos los que subas después.
                </p>
                {globalCoverFile ? (
                  <p className="text-xs text-[#FCA5A5] font-mono-tabular truncate">
                    Lista para aplicar: {globalCoverFile.name} ({formatFileSize(globalCoverFile.size)})
                  </p>
                ) : globalCoverLoadError ? (
                  <p className="text-xs text-amber-300 truncate">
                    La imagen de portada no está en este servidor (reinicio/otro enlace). Volvé a subirla para mostrarla.
                  </p>
                ) : globalCoverFilename ? (
                  <p className="text-xs text-emerald-300 font-mono-tabular truncate">
                    Activa actualmente: {globalCoverFilename}
                  </p>
                ) : (
                  <p className="text-xs text-zinc-500">
                    Todavía no configuraste una carátula única (JPG, JPEG, PNG o WEBP).
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <input
                ref={globalCoverInputRef}
                id="global-cover-input"
                type="file"
                accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                disabled={uploadingGlobalCover}
                onChange={(e) => handleGlobalCoverSelect(e.target.files?.[0] || null)}
                className="hidden"
              />
              <label
                htmlFor="global-cover-input"
                className={`cursor-pointer px-4 py-2.5 rounded-lg text-white text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap font-mono-tabular ${
                  uploadingGlobalCover
                    ? 'bg-[#E11D2E]/80 cursor-wait'
                    : 'bg-[#E11D2E] hover:bg-[#C81625]'
                }`}
              >
                {uploadingGlobalCover ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Subiendo y aplicando {globalCoverProgress}%...</span>
                  </>
                ) : (
                  <>
                    <ImagePlus className="w-4 h-4" />
                    <span>{globalCoverUrl ? 'Cambiar carátula única' : 'Subir carátula única'}</span>
                  </>
                )}
              </label>

              {globalCoverFile && !uploadingGlobalCover && (
                <button
                  type="button"
                  onClick={() => void uploadGlobalCoverFile(globalCoverFile)}
                  className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Reintentar subida</span>
                </button>
              )}
            </div>
          </div>

          {uploadingGlobalCover && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-xs font-mono-tabular text-zinc-300">
                <span>Subiendo carátula única y aplicando a todo el catálogo...</span>
                <span className="font-semibold text-white">{globalCoverProgress}%</span>
              </div>
              <div className="w-full h-2 rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-[#E11D2E] transition-all duration-150"
                  style={{ width: `${globalCoverProgress}%` }}
                />
              </div>
            </div>
          )}
        </section>

        {/* Missing MP3 Audio Batch Recovery Banner */}
        {statsLoaded && missingAudioTracks.length > 0 && (
          <section
            aria-label="Recuperar audios MP3 faltantes"
            className="bg-amber-500/10 border border-amber-500/35 rounded-xl p-5 sm:p-6 space-y-4"
          >
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-1.5 max-w-3xl">
                <p className="text-xs font-bold uppercase tracking-wider text-amber-300">
                  Atención · {missingAudioTracks.length}{' '}
                  {missingAudioTracks.length === 1
                    ? 'enganchado todavía no subido a la nube'
                    : 'enganchados todavía no subidos a la nube'}
                </p>
                <p className="text-xs sm:text-sm text-zinc-200 leading-relaxed">
                  Estos títulos se habían cargado antes al disco temporal del servidor y no estaban guardados en la nube. Tocá el botón amarillo, seleccioná tus MP3 por única vez para guardarlos en <strong>tu nube MEGA</strong> (sin duplicar títulos) y después ya podés borrarlos de tu Windows 7.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <input
                  ref={reconnectAudioInputRef}
                  id="reconnect-mp3-input"
                  type="file"
                  multiple
                  accept=".mp3,audio/mpeg"
                  disabled={uploading}
                  onChange={(e) => {
                    handleReconnectMissingMp3(e.target.files);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <label
                  htmlFor="reconnect-mp3-input"
                  className="cursor-pointer px-4 py-2.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-[#08080A] text-xs font-bold inline-flex items-center gap-2 transition-colors whitespace-nowrap"
                >
                  <Upload className="w-4 h-4" />
                  <span>Reconectar MP3 faltantes ({missingAudioTracks.length})</span>
                </label>
                <button
                  type="button"
                  disabled={uploading || deletingMissingLoading}
                  onClick={() => setConfirmDeleteMissingOpen(true)}
                  className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-[#E11D2E]/25 text-zinc-200 hover:text-white text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Limpiar sin MP3</span>
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Navigation Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
          <div className="flex items-center gap-1 p-1 bg-[#131318] border border-white/10 rounded-lg">
            <button
              type="button"
              onClick={() => setActiveTab('list')}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'list'
                  ? 'bg-[#E11D2E] text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              Catálogo ({tracks.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('upload')}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 ${
                activeTab === 'upload'
                  ? 'bg-[#E11D2E] text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Subir enganchado</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('guide')}
              className={`px-4 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'guide'
                  ? 'bg-[#E11D2E] text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              Configuración y publicación
            </button>
          </div>

          {activeTab === 'list' && (
            <button
              type="button"
              onClick={fetchAdminStats}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#131318] border border-white/10 hover:border-white/25 text-xs font-medium text-zinc-200 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Actualizar estadísticas</span>
            </button>
          )}
        </div>

        {/* TAB 1: MANAGE TRACKS */}
        {activeTab === 'list' && (
          <section className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="relative flex-1 max-w-md">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setCurrentPage(1);
                  }}
                  placeholder="Buscar por nombre, número o archivo MP3..."
                  className="w-full pl-10 pr-4 py-2.5 rounded-lg bg-[#131318] border border-white/10 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#E11D2E]"
                />
              </div>
              <p className="text-xs text-zinc-400 font-mono-tabular">
                Capacidad admitida: 500+ enganchados · Mostrando {paginatedTracks.length} de{' '}
                {filteredTracks.length}
              </p>
            </div>

            {filteredTracks.length === 0 ? (
              <div className="bg-[#131318] border border-white/[0.08] rounded-xl p-10 text-center space-y-4">
                <Music className="w-8 h-8 text-zinc-500 mx-auto" />
                <div className="space-y-1">
                  <p className="text-base font-semibold text-white">
                    {tracks.length === 0
                      ? 'Todavía no subiste ningún enganchado'
                      : 'No hay resultados para tu búsqueda'}
                  </p>
                  <p className="text-sm text-zinc-400">
                    {tracks.length === 0
                      ? 'Subí tu primer archivo MP3 y portada para publicarlo en el catálogo.'
                      : 'Probá con otro término o limpiá el buscador.'}
                  </p>
                </div>
                {tracks.length === 0 && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('upload')}
                    className="px-5 py-2.5 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-white text-sm font-semibold transition-colors"
                  >
                    Subir primer enganchado
                  </button>
                )}
              </div>
            ) : (
              <div className="bg-[#131318] border border-white/[0.08] rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-white/10 text-[11px] uppercase tracking-wider text-zinc-400 bg-[#0C0C0F]">
                        <th className="py-3.5 px-4"># / Orden</th>
                        <th className="py-3.5 px-4">Enganchado y archivo original</th>
                        <th className="py-3.5 px-4">Duración</th>
                        <th className="py-3.5 px-4">Estado</th>
                        <th className="py-3.5 px-4 text-right">Iniciadas</th>
                        <th className="py-3.5 px-4 text-right">Completadas</th>
                        <th className="py-3.5 px-4 text-right">Acciones</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.06] text-sm">
                      {paginatedTracks.map((track) => {
                        const trackStats = stats.statsByTrack[track.id];
                        return (
                          <tr key={track.id} className="hover:bg-white/[0.02] transition-colors">
                            <td className="py-3 px-4 font-mono-tabular whitespace-nowrap">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-white">
                                  #{formatTrackNumber(track.trackNumber)}
                                </span>
                                <div className="flex flex-col">
                                  <button
                                    type="button"
                                    onClick={() => handleMoveOrder(track, 'up')}
                                    title="Subir en el orden"
                                    className="text-zinc-500 hover:text-white p-0.5"
                                  >
                                    <ArrowUp className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleMoveOrder(track, 'down')}
                                    title="Bajar en el orden"
                                    className="text-zinc-500 hover:text-white p-0.5"
                                  >
                                    <ArrowDown className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                            </td>

                            <td className="py-3 px-4">
                              <div className="flex items-center gap-3 min-w-[240px]">
                                <img
                                  src={
                                    (!globalCoverLoadError && globalCoverUrl ? globalCoverUrl : '') ||
                                    track.coverUrl ||
                                    fallbackCoverImg
                                  }
                                  alt={track.title}
                                  referrerPolicy="no-referrer"
                                  onError={(e) => {
                                    e.currentTarget.src = fallbackCoverImg;
                                  }}
                                  className="w-11 h-11 rounded object-cover bg-[#08080A] shrink-0"
                                />
                                <div className="min-w-0">
                                  <p className="font-semibold text-white truncate max-w-[260px]">
                                    {track.title}
                                  </p>
                                  <p className="text-xs text-zinc-400 truncate max-w-[260px]">
                                    {track.originalAudioFilename} · {formatFileSize(track.fileSizeBytes)}
                                  </p>
                                  {statsLoaded && (
                                    <p
                                      className={`text-[11px] font-medium mt-0.5 ${
                                        trackStats?.audioReady
                                          ? 'text-emerald-400'
                                          : 'text-amber-300'
                                      }`}
                                    >
                                      {trackStats?.audioReady
                                        ? track.firebaseAudioPath?.startsWith('mega:')
                                          ? 'En nube MEGA · Podés borrarlo de tu PC'
                                          : track.firebaseAudioPath?.startsWith('s3:')
                                            ? 'En nube externa · Podés borrarlo de tu PC'
                                            : parseDriveFileId(track.firebaseAudioPath)
                                              ? 'En nube Drive · Podés borrarlo de tu PC'
                                              : 'MP3 listo para reproducir'
                                        : 'Falta subir MP3 a la nube'}
                                    </p>
                                  )}
                                </div>
                              </div>
                            </td>

                            <td className="py-3 px-4 font-mono-tabular text-zinc-300 whitespace-nowrap">
                              {formatDuration(track.durationSeconds)}
                            </td>

                            <td className="py-3 px-4 whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => handleToggleActive(track)}
                                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                                  track.isActive
                                    ? 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                                    : 'bg-zinc-800 text-zinc-400 hover:text-white'
                                }`}
                              >
                                {track.isActive ? (
                                  <>
                                    <Eye className="w-3.5 h-3.5" />
                                    <span>Activo</span>
                                  </>
                                ) : (
                                  <>
                                    <EyeOff className="w-3.5 h-3.5" />
                                    <span>Oculto</span>
                                  </>
                                )}
                              </button>
                            </td>

                            <td className="py-3 px-4 text-right font-mono-tabular text-zinc-300">
                              {trackStats?.startedCount ?? 0}
                            </td>

                            <td className="py-3 px-4 text-right font-mono-tabular font-semibold text-white">
                              {trackStats?.completedCount ?? 0}
                            </td>

                            <td className="py-3 px-4">
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openEditModal(track)}
                                  title="Editar título o número"
                                  className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white transition-colors"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReplacingAudioTrack(track);
                                    setReplaceAudioFile(null);
                                  }}
                                  title={
                                    statsLoaded && !trackStats?.audioReady
                                      ? 'Subir MP3 faltante'
                                      : 'Reemplazar MP3'
                                  }
                                  className={`p-2 rounded-lg transition-colors ${
                                    statsLoaded && !trackStats?.audioReady
                                      ? 'bg-amber-500/20 hover:bg-amber-500/35 text-amber-300'
                                      : 'bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white'
                                  }`}
                                >
                                  <FileAudio className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReplacingCoverTrack(track);
                                    setReplaceCoverFile(null);
                                  }}
                                  title="Reemplazar portada"
                                  className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white transition-colors"
                                >
                                  <ImagePlus className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeletingTrack(track)}
                                  title="Eliminar enganchado"
                                  className="p-2 rounded-lg bg-[#E11D2E]/10 hover:bg-[#E11D2E]/25 text-[#FCA5A5] transition-colors"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {totalPages > 1 && (
                  <div className="flex items-center justify-between px-4 py-3 border-t border-white/10 text-xs text-zinc-400">
                    <span>
                      Página {currentPage} de {totalPages}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={currentPage <= 1}
                        onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                        className="px-3 py-1.5 rounded bg-white/5 hover:bg-white/10 disabled:opacity-40 text-white"
                      >
                        Anterior
                      </button>
                      <button
                        type="button"
                        disabled={currentPage >= totalPages}
                        onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                        className="px-3 py-1.5 rounded bg-white/5 hover:bg-white/10 disabled:opacity-40 text-white"
                      >
                        Siguiente
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* TAB 2: HIGH-SPEED BATCH / MULTI-FILE UPLOAD */}
        {activeTab === 'upload' && (
          <section className="bg-[#131318] border border-white/[0.08] rounded-xl p-6 sm:p-8 space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <h2 className="font-display text-2xl font-bold text-white">
                  Subir uno o varios enganchados
                </h2>
                <p className="text-sm text-zinc-400">
                  Sube hasta {UPLOAD_CONCURRENCY} archivos a la vez y deja los demás en cola hasta que terminen los primeros. Cada archivo conserva exactamente su nombre original sin tener que renombrarlo.
                </p>
              </div>
              <label className="inline-flex items-center gap-2.5 cursor-pointer text-xs sm:text-sm text-zinc-200 shrink-0">
                <input
                  type="checkbox"
                  checked={batchIsActive}
                  disabled={uploading}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setBatchIsActive(checked);
                    setUploadQueue((prev) =>
                      prev.map((q) => (q.status === 'queued' ? { ...q, isActive: checked } : q))
                    );
                  }}
                  className="w-4 h-4 accent-[#E11D2E]"
                />
                <span>Publicar todos activos</span>
              </label>
            </div>

            {/* Drag & Drop Multi-File Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingFiles(true);
              }}
              onDragLeave={() => setIsDraggingFiles(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDraggingFiles(false);
                if (!uploading && e.dataTransfer.files?.length) {
                  addFilesToUploadQueue(e.dataTransfer.files);
                }
              }}
              className={`border-2 border-dashed rounded-xl p-6 sm:p-8 text-center transition-colors ${
                isDraggingFiles
                  ? 'border-[#E11D2E] bg-[#E11D2E]/10'
                  : 'border-white/15 bg-[#08080A] hover:border-white/30'
              }`}
            >
              <Upload className="w-8 h-8 text-[#E11D2E] mx-auto mb-3" />
              <p className="text-sm sm:text-base font-semibold text-white">
                Arrastrá acá todos tus MP3 (y portadas si querés)
              </p>
              <p className="text-xs text-zinc-400 mt-1 mb-5">
                Si subís portadas con el mismo nombre que el MP3 (ej: <span className="text-zinc-200 font-mono-tabular">Mix 01.mp3</span> + <span className="text-zinc-200 font-mono-tabular">Mix 01.jpg</span>), se asignan solas.
              </p>

              <div className="flex flex-wrap items-center justify-center gap-3">
                <input
                  ref={audioInputRef}
                  type="file"
                  multiple
                  accept=".mp3,audio/mpeg"
                  disabled={uploading}
                  onChange={(e) => {
                    if (e.target.files?.length) addFilesToUploadQueue(e.target.files);
                    e.target.value = '';
                  }}
                  className="hidden"
                  id="batch-mp3-input"
                />
                <label
                  htmlFor="batch-mp3-input"
                  className="cursor-pointer px-4 py-2.5 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 transition-colors"
                >
                  <FileAudio className="w-4 h-4" />
                  <span>Seleccionar archivos MP3 (varios a la vez)</span>
                </label>

                <input
                  ref={coverInputRef}
                  type="file"
                  multiple
                  accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                  disabled={uploading}
                  onChange={(e) => {
                    handleAssignCoversBatch(e.target.files);
                    e.target.value = '';
                  }}
                  className="hidden"
                  id="batch-cover-input"
                />
                <label
                  htmlFor="batch-cover-input"
                  className="cursor-pointer px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs sm:text-sm font-medium inline-flex items-center gap-2 transition-colors"
                >
                  <ImagePlus className="w-4 h-4" />
                  <span>Emparejar múltiples portadas</span>
                </label>
              </div>
            </div>

            {/* Global Cover Sync Info Banner for Batch Upload */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-[#0C0C0F] border border-white/[0.08]">
              <div className="flex items-center gap-3 min-w-0">
                <img
                  src={
                    (!globalCoverLoadError && globalCoverUrl ? globalCoverUrl : '') ||
                    fallbackCoverImg
                  }
                  alt="Carátula activa para nuevos enganchados"
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    e.currentTarget.src = fallbackCoverImg;
                  }}
                  className="w-10 h-10 rounded object-cover border border-white/15 shrink-0"
                />
                <div className="space-y-0.5 min-w-0">
                  <p className="text-xs font-semibold text-white">
                    {globalCoverUrl
                      ? 'Carátula única activa aplicada automáticamente'
                      : 'Sin carátula única cargada todavía'}
                  </p>
                  <p className="text-xs text-zinc-400 truncate">
                    {globalCoverUrl
                      ? `Todos los MP3 que subas usarán "${globalCoverFilename || 'tu carátula única'}" sin volver a subir la imagen.`
                      : 'Subí tu carátula única arriba una sola vez y se aplicará sola a todos los MP3 que agregues acá.'}
                  </p>
                </div>
              </div>
              {!globalCoverUrl && (
                <label
                  htmlFor="global-cover-input"
                  className="cursor-pointer px-3.5 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-white whitespace-nowrap shrink-0"
                >
                  Cargar carátula única
                </label>
              )}
            </div>

            {/* Upload Queue Table & Live Transfer Telemetry */}
            {uploadQueue.length > 0 && (
              <div className="space-y-4">
                {(() => {
                  const totalBytes = uploadQueue.reduce((acc, q) => acc + q.audioFile.size, 0);
                  const loadedBytes = uploadQueue.reduce(
                    (acc, q) =>
                      acc +
                      (q.status === 'done'
                        ? q.audioFile.size
                        : Math.min(q.audioFile.size, q.loadedBytes)),
                    0
                  );
                  const doneCount = uploadQueue.filter((q) => q.status === 'done').length;
                  const pendingCount = uploadQueue.filter(
                    (q) => q.status === 'queued' || q.status === 'error'
                  ).length;
                  const overallPct =
                    totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;

                  return (
                    <>
                      <div className="p-4 rounded-xl bg-[#08080A] border border-white/10 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="space-y-0.5">
                            <p className="text-xs text-zinc-200 font-medium font-mono-tabular">
                              Cola: {uploadQueue.length} archivos ({formatFileSize(loadedBytes)} / {formatFileSize(totalBytes)}) · Completados: {doneCount}/{uploadQueue.length}
                            </p>
                            <p className="text-xs text-zinc-400 font-mono-tabular">
                              {uploading
                                ? `Velocidad de transferencia: ${transferMbps.toFixed(1)} MB/s`
                                : `Siguiente número sugerido: #${formatTrackNumber(nextSequenceDefaults.nextNumber)}`}
                            </p>
                          </div>
                          <span className="font-mono-tabular text-xl font-bold text-white">
                            {overallPct}%
                          </span>
                        </div>
                        <div className="w-full h-2.5 rounded-full bg-white/10 overflow-hidden">
                          <div
                            className="h-full bg-[#E11D2E] transition-all duration-150"
                            style={{ width: `${overallPct}%` }}
                          />
                        </div>
                      </div>

                      <div className="border border-white/10 rounded-xl overflow-hidden bg-[#0C0C0F]">
                        <div className="max-h-[420px] overflow-y-auto divide-y divide-white/[0.06]">
                          {uploadQueue.map((item) => (
                            <div
                              key={item.queueId}
                              className="p-3.5 sm:px-4 flex flex-col lg:flex-row lg:items-center gap-3"
                            >
                              <div className="flex items-center gap-3 min-w-0 flex-1">
                                <img
                                  src={
                                    item.coverPreviewUrl ||
                                    (!globalCoverLoadError && globalCoverUrl ? globalCoverUrl : '') ||
                                    fallbackCoverImg
                                  }
                                  alt="Portada"
                                  referrerPolicy="no-referrer"
                                  onError={(e) => {
                                    e.currentTarget.src = fallbackCoverImg;
                                  }}
                                  className="w-11 h-11 rounded object-cover bg-[#08080A] shrink-0 border border-white/10"
                                />
                                <div className="min-w-0 flex-1 space-y-1.5">
                                  <input
                                    type="text"
                                    disabled={uploading || item.status === 'done' || item.mode === 'replace-audio'}
                                    maxLength={180}
                                    value={item.title}
                                    onChange={(e) =>
                                      updateQueueItem(item.queueId, { title: e.target.value })
                                    }
                                    aria-label="Título del enganchado"
                                    className="w-full px-2.5 py-1 rounded bg-[#08080A] border border-white/10 text-sm font-medium text-white focus:outline-none focus:border-[#E11D2E] disabled:opacity-60"
                                  />
                                  <p className="text-[11px] text-zinc-400 font-mono-tabular truncate">
                                    {item.mode === 'replace-audio' ? 'Reconectando MP3 existente: ' : 'Archivo original: '}
                                    <span className="text-zinc-200">{item.audioFile.name}</span> · {formatFileSize(item.audioFile.size)}
                                  </p>
                                  {(item.status === 'uploading' || item.status === 'done') && (
                                    <div className="flex items-center gap-2.5 pt-0.5">
                                      <div className="flex-1 h-1.5 rounded-full bg-white/10 overflow-hidden">
                                        <div
                                          className={`h-full transition-all duration-150 ${
                                            item.status === 'done' ? 'bg-emerald-400' : 'bg-[#E11D2E]'
                                          }`}
                                          style={{ width: `${item.progressPercent}%` }}
                                        />
                                      </div>
                                      <span className="text-[11px] font-mono-tabular text-zinc-300 shrink-0">
                                        {item.progressPercent}%
                                      </span>
                                    </div>
                                  )}
                                  {item.errorMessage && (
                                    <p className="text-xs text-[#FCA5A5]">{item.errorMessage}</p>
                                  )}
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[11px] text-zinc-500">#</span>
                                  <input
                                    type="number"
                                    min={1}
                                    disabled={uploading || item.status === 'done' || item.mode === 'replace-audio'}
                                    value={item.trackNumber}
                                    onChange={(e) =>
                                      updateQueueItem(item.queueId, {
                                        trackNumber: Number(e.target.value) || 1,
                                      })
                                    }
                                    className="w-20 px-2 py-1 rounded bg-[#08080A] border border-white/10 text-xs text-white font-mono-tabular disabled:opacity-60"
                                  />
                                </div>

                                {item.mode !== 'replace-audio' && (
                                  <label className="cursor-pointer px-2.5 py-1.5 rounded bg-white/5 hover:bg-white/10 text-[11px] text-zinc-300 whitespace-nowrap">
                                    {item.coverFile ? 'Cambiar portada' : '+ Portada'}
                                    <input
                                      type="file"
                                      accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                                      disabled={uploading || item.status === 'done'}
                                      onChange={(e) => {
                                        const f = e.target.files?.[0] || null;
                                        if (f) {
                                          if (item.coverPreviewUrl) URL.revokeObjectURL(item.coverPreviewUrl);
                                          updateQueueItem(item.queueId, {
                                            coverFile: f,
                                            coverPreviewUrl: URL.createObjectURL(f),
                                          });
                                        }
                                      }}
                                      className="hidden"
                                    />
                                  </label>
                                )}

                                <div className="w-28 text-right font-mono-tabular text-xs">
                                  {item.status === 'done' ? (
                                    <span className="text-emerald-400 font-semibold">100% · Listo</span>
                                  ) : item.status === 'uploading' ? (
                                    <span className="text-[#E11D2E] font-semibold">
                                      Subiendo {item.progressPercent}%
                                    </span>
                                  ) : item.status === 'error' ? (
                                    <span className="text-[#FCA5A5] font-semibold">Error</span>
                                  ) : (
                                    <span className="text-zinc-400">0% · En cola</span>
                                  )}
                                </div>

                                {!uploading && item.status !== 'uploading' && (
                                  <button
                                    type="button"
                                    onClick={() => removeQueueItem(item.queueId)}
                                    title="Quitar de la cola"
                                    className="p-1.5 rounded hover:bg-white/10 text-zinc-400 hover:text-white"
                                  >
                                    <X className="w-4 h-4" />
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <div className="flex items-center gap-3">
                          {doneCount > 0 && !uploading && (
                            <button
                              type="button"
                              onClick={clearCompletedFromQueue}
                              className="px-4 py-2.5 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-medium text-zinc-300"
                            >
                              Limpiar publicados ({doneCount})
                            </button>
                          )}
                          {doneCount > 0 && !uploading && (
                            <button
                              type="button"
                              onClick={() => setActiveTab('list')}
                              className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-white"
                            >
                              Ver en catálogo admin
                            </button>
                          )}
                        </div>

                        <button
                          type="button"
                          disabled={uploading || pendingCount === 0}
                          onClick={handleUploadBatch}
                          className="min-h-[46px] px-6 py-3 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] disabled:opacity-50 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors"
                        >
                          {uploading ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" />
                              <span>
                                Subiendo · {overallPct}% ({transferMbps.toFixed(1)} MB/s)
                              </span>
                            </>
                          ) : (
                            <>
                              <Upload className="w-4 h-4" />
                              <span>
                                {pendingCount === 1
                                  ? 'Subir y publicar enganchado'
                                  : `Subir y publicar ${pendingCount} enganchados`}
                              </span>
                            </>
                          )}
                        </button>
                      </div>
                    </>
                  );
                })()}
              </div>
            )}
          </section>
        )}

        {/* TAB 3: SETUP & DEPLOYMENT GUIDE */}
        {activeTab === 'guide' && (
          <section className="max-w-3xl bg-[#131318] border border-white/[0.08] rounded-xl p-6 sm:p-8 space-y-6 text-sm text-zinc-300 leading-relaxed">
            <h2 className="font-display text-2xl font-bold text-white">
              Guía de configuración, acceso público y dominio propio
            </h2>

            <div className="p-4 rounded-xl bg-[#08080A] border border-[#E11D2E]/35 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#E11D2E]">
                <Link2 className="w-4 h-4" />
                <span>Link de acceso rápido para tus clientes</span>
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
                <code className="flex-1 px-3 py-2 rounded-lg bg-[#131318] border border-white/10 text-xs text-white font-mono-tabular break-all">
                  {clientShareUrl}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyClientLink()}
                  className="px-4 py-2 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 shrink-0"
                >
                  {copiedClientLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedClientLink ? 'Copiado' : 'Copiar link'}</span>
                </button>
              </div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                El enlace con <code className="text-zinc-200">ais-dev-</code> es privado del editor y siempre exige tu cuenta de Google. El enlace público para clientes es el que empieza con <code className="text-zinc-200">ais-pre-</code> (arriba). Para que tus clientes entren <strong>sin iniciar sesión en Google</strong>, arriba a la derecha en Google AI Studio hacé clic en <strong>Share / Compartir</strong> y activá acceso <strong>Público (cualquier persona con el enlace)</strong>, o desplegalo con <strong>Deploy to Cloud Run</strong>.
              </p>
            </div>

            <form
              onSubmit={handleSaveWhatsapp}
              className="p-4 rounded-xl bg-[#08080A] border border-emerald-500/30 space-y-3"
            >
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
                <MessageCircle className="w-4 h-4" />
                <span>WhatsApp para pedidos (&quot;Pedir pendrive&quot;)</span>
              </div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Cargá tu número con código de país (sin <code className="text-zinc-200">+</code> ni espacios, por ejemplo <code className="text-zinc-200">5493811234567</code> para Tucumán / Argentina). Todos los botones <strong>Pedir pendrive</strong> del catálogo van a abrir ese chat con el pedido de 16 GB o 32 GB listo.
              </p>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
                <input
                  type="tel"
                  inputMode="numeric"
                  value={whatsappInput}
                  onChange={(e) => setWhatsappInput(e.target.value)}
                  placeholder="Ej: 549381..."
                  className="flex-1 px-3.5 py-2.5 rounded-lg bg-[#131318] border border-white/10 text-sm text-white font-mono-tabular placeholder:text-zinc-500 focus:outline-none focus:border-emerald-400"
                />
                <button
                  type="submit"
                  disabled={savingWhatsapp}
                  className="px-4 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-[#08080A] text-xs font-bold inline-flex items-center justify-center gap-1.5 shrink-0 transition-colors"
                >
                  {savingWhatsapp ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Guardando...</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Guardar WhatsApp</span>
                    </>
                  )}
                </button>
              </div>
            </form>

            <form
              onSubmit={handleSaveTracklist}
              className="p-4 rounded-xl bg-[#08080A] border border-white/10 space-y-3"
            >
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-white">
                <Music className="w-4 h-4 text-[#E11D2E]" />
                <span>Listado estimado del pendrive (opcional)</span>
              </div>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Arriba del reproductor se muestran automáticamente los enganchados que subiste. Si querés agregar un listado estimado adicional (por ejemplo géneros, artistas o canciones extra del pendrive), escribilo acá y se mostrará junto al índice.
              </p>
              <textarea
                rows={4}
                maxLength={6000}
                value={tracklistInput}
                onChange={(e) => setTracklistInput(e.target.value)}
                placeholder="Ej: Cumbia santafesina, Cuarteto cordobés, Cachengue 2026, Retro 80s & 90s, Folclore..."
                className="w-full px-3.5 py-2.5 rounded-lg bg-[#131318] border border-white/10 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#E11D2E]"
              />
              <button
                type="submit"
                disabled={savingTracklist}
                className="px-4 py-2.5 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] disabled:opacity-60 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors"
              >
                {savingTracklist ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Guardando...</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>Guardar listado estimado</span>
                  </>
                )}
              </button>
            </form>

            <div className="space-y-2">
              <h3 className="text-base font-semibold text-white">
                1. Inicio de sesión con contraseña (opcional)
              </h3>
              <p>
                Tu cuenta de Google (<span className="text-white font-mono-tabular">{ADMIN_EMAIL}</span>) ya funciona de inmediato. Si querés ingresar también con correo y contraseña, abrí Firebase Console → Authentication → Sign-in method, habilitá <strong>Correo electrónico/contraseña</strong> y creá tu usuario con el correo verificado.
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="text-base font-semibold text-white">
                2. Alcance real de la protección de escucha única sin registro
              </h3>
              <p>
                Sin exigir una cuenta obligatoria a cada visitante, ningún sistema web puede garantizar al 100% una identidad humana única si una persona cambia de dispositivo físico, red móvil o utiliza VPN. Para hacerlo lo más sólido posible sin fricción, este servidor combina: cookie firmada <code className="text-zinc-100">HttpOnly</code>, huella de dispositivo + IP (<code className="text-zinc-100">SHA-256</code>) en base de datos del servidor, bloqueo de pestañas simultáneas y streaming protegido sin enlaces públicos permanentes ni botón de descarga.
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="text-base font-semibold text-white">
                3. Publicación con dominio web propio
              </h3>
              <p>
                El proyecto incluye <code className="text-zinc-100">firebase.json</code>, <code className="text-zinc-100">apphosting.yaml</code>, <code className="text-zinc-100">firestore.rules</code> y <code className="text-zinc-100">storage.rules</code>. Podés publicarlo en Firebase App Hosting (o Cloud Run) y vincular tu dominio propio (por ejemplo <code className="text-zinc-100">djangelo.com.ar</code>) desde la sección Hosting / App Hosting → Dominios personalizados agregando los registros DNS A/TXT indicados.
              </p>
            </div>
          </section>
        )}
      </main>

      {/* Edit Modal */}
      {editingTrack && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEdit}
            className="max-w-md w-full bg-[#131318] border border-white/15 rounded-xl p-6 space-y-4"
          >
            <h3 className="font-display text-xl font-bold text-white">Editar enganchado</h3>
            <div className="space-y-1.5">
              <label className="block text-xs text-zinc-300">Título</label>
              <input
                type="text"
                required
                maxLength={180}
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-white/10 text-sm text-white focus:outline-none focus:border-[#E11D2E]"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="block text-xs text-zinc-300">Número</label>
                <input
                  type="number"
                  min={1}
                  required
                  value={editNumber}
                  onChange={(e) => setEditNumber(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-white/10 text-sm text-white font-mono-tabular"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs text-zinc-300">Orden</label>
                <input
                  type="number"
                  min={0}
                  required
                  value={editOrder}
                  onChange={(e) => setEditOrder(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-lg bg-[#08080A] border border-white/10 text-sm text-white font-mono-tabular"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingTrack(null)}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-medium text-zinc-300"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="px-4 py-2 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-xs font-semibold text-white inline-flex items-center gap-1.5"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{savingEdit ? 'Guardando...' : 'Guardar cambios'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Replace Audio Modal */}
      {replacingAudioTrack && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleReplaceAudioSubmit}
            className="max-w-md w-full bg-[#131318] border border-white/15 rounded-xl p-6 space-y-4"
          >
            <h3 className="font-display text-xl font-bold text-white">Reemplazar archivo MP3</h3>
            <p className="text-xs text-zinc-400">
              Enganchado: <strong className="text-white">{replacingAudioTrack.title}</strong>
            </p>
            <input
              type="file"
              accept=".mp3,audio/mpeg"
              required
              onChange={(e) => setReplaceAudioFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-zinc-300 file:mr-4 file:py-2 file:px-3 file:rounded bg-[#08080A] border border-white/10 rounded-lg p-2"
            />
            {replaceAudioFile && (
              <p className="text-xs text-emerald-300 font-mono-tabular">
                Se conservará: {replaceAudioFile.name}
              </p>
            )}
            {replacingAudioLoading && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs font-mono-tabular text-zinc-300">
                  <span>Subiendo audio...</span>
                  <span className="font-semibold text-white">{replaceAudioProgress}%</span>
                </div>
                <div className="w-full h-2 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-[#E11D2E] transition-all duration-150"
                    style={{ width: `${replaceAudioProgress}%` }}
                  />
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={replacingAudioLoading}
                onClick={() => setReplacingAudioTrack(null)}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-40 text-xs font-medium text-zinc-300"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={replacingAudioLoading || !replaceAudioFile}
                className="px-4 py-2 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] disabled:opacity-50 text-xs font-semibold text-white font-mono-tabular"
              >
                {replacingAudioLoading ? `Subiendo ${replaceAudioProgress}%...` : 'Subir nuevo MP3'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Replace Cover Modal */}
      {replacingCoverTrack && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleReplaceCoverSubmit}
            className="max-w-md w-full bg-[#131318] border border-white/15 rounded-xl p-6 space-y-4"
          >
            <h3 className="font-display text-xl font-bold text-white">Reemplazar portada</h3>
            <p className="text-xs text-zinc-400">
              Enganchado: <strong className="text-white">{replacingCoverTrack.title}</strong>
            </p>
            <input
              type="file"
              accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
              required
              onChange={(e) => setReplaceCoverFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-zinc-300 file:mr-4 file:py-2 file:px-3 file:rounded bg-[#08080A] border border-white/10 rounded-lg p-2"
            />
            {replacingCoverLoading && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs font-mono-tabular text-zinc-300">
                  <span>Subiendo portada...</span>
                  <span className="font-semibold text-white">{replaceCoverProgress}%</span>
                </div>
                <div className="w-full h-2 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-[#E11D2E] transition-all duration-150"
                    style={{ width: `${replaceCoverProgress}%` }}
                  />
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={replacingCoverLoading}
                onClick={() => setReplacingCoverTrack(null)}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-40 text-xs font-medium text-zinc-300"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={replacingCoverLoading || !replaceCoverFile}
                className="px-4 py-2 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] disabled:opacity-50 text-xs font-semibold text-white font-mono-tabular"
              >
                {replacingCoverLoading ? `Subiendo ${replaceCoverProgress}%...` : 'Guardar portada'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deletingTrack && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-[#131318] border border-white/15 rounded-xl p-6 space-y-4">
            <h3 className="font-display text-xl font-bold text-white">Eliminar enganchado</h3>
            <p className="text-sm text-zinc-300 leading-relaxed">
              ¿Confirmás eliminar <strong>{deletingTrack.title}</strong> del catálogo
              {deletingTrack.firebaseAudioPath?.startsWith('mega:')
                ? ' y también borrar el archivo MP3 guardado en MEGA'
                : deletingTrack.firebaseAudioPath?.startsWith('s3:')
                  ? ' y también borrar el archivo MP3 guardado en tu nube externa'
                  : parseDriveFileId(deletingTrack.firebaseAudioPath)
                    ? ' y también borrar el archivo MP3 guardado en tu Google Drive'
                    : ' y sus archivos asociados'}
              ? Esta acción no se puede deshacer.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeletingTrack(null)}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-medium text-zinc-300"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={deletingLoading}
                onClick={handleDeleteConfirm}
                className="px-4 py-2 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] text-xs font-semibold text-white"
              >
                {deletingLoading ? 'Eliminando...' : 'Eliminar definitivamente'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Bulk Delete Missing Audio Confirmation Modal */}
      {confirmDeleteMissingOpen && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-[#131318] border border-white/15 rounded-xl p-6 space-y-4">
            <h3 className="font-display text-xl font-bold text-white">
              Limpiar enganchados sin MP3
            </h3>
            <p className="text-sm text-zinc-300 leading-relaxed">
              ¿Confirmás eliminar los <strong>{missingAudioTracks.length}</strong> registros que actualmente no tienen archivo MP3 en este servidor? Luego podés volver a subir tus archivos desde cero sin conflictos.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={deletingMissingLoading}
                onClick={() => setConfirmDeleteMissingOpen(false)}
                className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-40 text-xs font-medium text-zinc-300"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={deletingMissingLoading}
                onClick={() => void handleDeleteAllMissingAudio()}
                className="px-4 py-2 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] disabled:opacity-50 text-xs font-semibold text-white"
              >
                {deletingMissingLoading ? 'Limpiando...' : `Sí, limpiar ${missingAudioTracks.length} registros`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
