import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { parseFile } from 'music-metadata';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { File as MegaFile, Storage as MegaStorage } from 'megajs';
import { cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DIST_DIR = path.resolve(__dirname, 'dist');
const STORAGE_ROOT = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(__dirname, 'storage');
const AUDIO_DIR = path.resolve(STORAGE_ROOT, 'audio');
const COVERS_DIR = path.resolve(STORAGE_ROOT, 'covers');
const TMP_UPLOAD_DIR = path.resolve(STORAGE_ROOT, 'tmp');
const CHUNK_DIR = path.resolve(TMP_UPLOAD_DIR, 'chunks');
const DB_PATH = path.resolve(STORAGE_ROOT, 'dj_angelo.sqlite');

for (const dir of [STORAGE_ROOT, AUDIO_DIR, COVERS_DIR, TMP_UPLOAD_DIR, CHUNK_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Clean up any abandoned chunk upload sessions older than 6 hours
try {
  const cutoff = Date.now() - 6 * 3600 * 1000;
  for (const entry of fs.readdirSync(CHUNK_DIR)) {
    const p = path.join(CHUNK_DIR, entry);
    const st = fs.statSync(p);
    if (st.mtimeMs < cutoff) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }
} catch {
  // ignore cleanup warning
}

// Catalog Firestore project & database (configurable via env vars; defaults keep existing catalog working)
const CATALOG_FIREBASE_PROJECT_ID =
  (process.env.FIREBASE_PROJECT_ID || '').trim() || 'named-sunspot-pt8c4';
const CATALOG_FIRESTORE_DATABASE_ID =
  (process.env.FIRESTORE_DATABASE_ID || '').trim() || 'ai-studio-e1cebe85-059c-4175-b73b-82c36f106e37';
const FIRESTORE_DOCUMENTS_BASE = `https://firestore.googleapis.com/v1/projects/${CATALOG_FIREBASE_PROJECT_ID}/databases/${CATALOG_FIRESTORE_DATABASE_ID}/documents`;

let adminApp;
if (getApps().length) {
  adminApp = getApp();
} else {
  const rawServiceAccount = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawServiceAccount) {
    try {
      const parsedSa = JSON.parse(rawServiceAccount) as Parameters<typeof cert>[0];
      adminApp = initializeApp({
        credential: cert(parsedSa),
        projectId: CATALOG_FIREBASE_PROJECT_ID,
      });
    } catch (err) {
      console.error('Invalid FIREBASE_SERVICE_ACCOUNT_JSON, falling back to projectId init:', err);
      adminApp = initializeApp({ projectId: CATALOG_FIREBASE_PROJECT_ID });
    }
  } else {
    adminApp = initializeApp({ projectId: CATALOG_FIREBASE_PROJECT_ID });
  }
}
const adminAuth = getAuth(adminApp);

const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || 'djangelo19@gmail.com')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

// Initialize SQLite database (Node built-in node:sqlite)
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS tracks_files (
    track_id TEXT PRIMARY KEY,
    original_audio_filename TEXT NOT NULL,
    stored_audio_relpath TEXT NOT NULL,
    original_cover_filename TEXT NOT NULL DEFAULT '',
    stored_cover_relpath TEXT NOT NULL DEFAULT '',
    duration_seconds REAL NOT NULL DEFAULT 0,
    file_size_bytes INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS track_listens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id TEXT NOT NULL,
    visitor_key TEXT NOT NULL,
    ip_fp_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('in_progress', 'completed')),
    session_id TEXT NOT NULL,
    active_tab_id TEXT NOT NULL,
    accumulated_play_seconds REAL NOT NULL DEFAULT 0,
    last_position_seconds REAL NOT NULL DEFAULT 0,
    last_heartbeat_at INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    completed_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_listens_track_visitor ON track_listens(track_id, visitor_key);
  CREATE INDEX IF NOT EXISTS idx_listens_track_ipfp ON track_listens(track_id, ip_fp_key);
  CREATE INDEX IF NOT EXISTS idx_listens_session ON track_listens(session_id);

  CREATE TABLE IF NOT EXISTS catalog_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Persistent signing secret across restarts so visitor cookies/tokens remain valid
function resolvePersistentSigningSecret(): string {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const row = db
    .prepare(`SELECT value FROM catalog_settings WHERE key = 'signing_secret'`)
    .get() as { value: string } | undefined;
  if (row?.value) return row.value;
  const generated = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('signing_secret', ?)`).run(generated);
  return generated;
}

const SIGNING_SECRET = resolvePersistentSigningSecret();

function normalizeWhatsappDigits(raw: string): string {
  let digits = raw.replace(/[^\d]/g, '').slice(0, 20);
  if (digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  // Normalize 10-digit Argentine mobile numbers (e.g. 3816381907 -> 5493816381907)
  if (digits.length === 10 && !digits.startsWith('54')) {
    digits = `549${digits}`;
  } else if (digits.length === 12 && digits.startsWith('54') && !digits.startsWith('549')) {
    digits = `549${digits.slice(2)}`;
  }
  return digits;
}

const DEFAULT_WHATSAPP_NUMBER =
  normalizeWhatsappDigits(process.env.WHATSAPP_NUMBER || '') || '5493816381907';

// Seed DJ Angelo's WhatsApp number if not yet configured
{
  const existingWa = db
    .prepare(`SELECT value FROM catalog_settings WHERE key = 'whatsapp_number'`)
    .get() as { value: string } | undefined;
  if (!existingWa || !existingWa.value) {
    db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('whatsapp_number', ?)`).run(
      DEFAULT_WHATSAPP_NUMBER
    );
  }
}

function getGlobalCoverSetting(): {
  globalCoverUrl: string;
  globalCoverFilename: string;
  whatsappNumber: string;
  estimatedTracklist: string;
} {
  const rows = db
    .prepare(
      `SELECT key, value FROM catalog_settings WHERE key IN ('global_cover_url', 'global_cover_filename', 'whatsapp_number', 'estimated_tracklist')`
    )
    .all() as Array<{ key: string; value: string }>;
  let globalCoverUrl = '';
  let globalCoverFilename = '';
  let whatsappNumber = '';
  let estimatedTracklist = '';
  for (const r of rows) {
    if (r.key === 'global_cover_url') globalCoverUrl = r.value;
    if (r.key === 'global_cover_filename') globalCoverFilename = r.value;
    if (r.key === 'whatsapp_number') whatsappNumber = r.value;
    if (r.key === 'estimated_tracklist') estimatedTracklist = r.value;
  }
  return { globalCoverUrl, globalCoverFilename, whatsappNumber, estimatedTracklist };
}

const SAFE_ID_REGEX = /^[a-zA-Z0-9_\-]+$/;

function isValidTrackId(id: string): boolean {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && SAFE_ID_REGEX.test(id);
}

function parseDriveFileId(ref: string | undefined | null): string | null {
  if (!ref || typeof ref !== 'string') return null;
  if (!ref.startsWith('gdrive:')) return null;
  const id = ref.slice('gdrive:'.length).trim();
  return SAFE_ID_REGEX.test(id) ? id : null;
}

function makeS3Ref(key: string): string {
  return `s3:${key}`;
}

function parseS3Key(ref: string | undefined | null): string | null {
  if (!ref || typeof ref !== 'string') return null;
  if (!ref.startsWith('s3:')) return null;
  const key = ref.slice('s3:'.length).trim();
  if (!key || key.length > 512 || key.includes('..') || key.includes('\0') || key.startsWith('/')) {
    return null;
  }
  return key;
}

const MEGA_PUBLIC_URL_REGEX =
  /^https:\/\/mega\.nz\/(?:file\/[a-zA-Z0-9_-]{6,20}#[a-zA-Z0-9_-]{16,86}|#![a-zA-Z0-9_-]{6,20}![a-zA-Z0-9_-]{16,86})$/;

function makeMegaRef(url: string): string {
  return `mega:${url}`;
}

function parseMegaUrl(ref: string | undefined | null): string | null {
  if (!ref || typeof ref !== 'string') return null;
  if (!ref.startsWith('mega:')) return null;
  const url = ref.slice('mega:'.length).trim();
  if (!url || url.length > 256 || !MEGA_PUBLIC_URL_REGEX.test(url)) {
    return null;
  }
  return url;
}

function extractMegaNodeId(url: string): string | null {
  const v2 = /^https:\/\/mega\.nz\/file\/([a-zA-Z0-9_-]{6,20})#/i.exec(url);
  if (v2) return v2[1];
  const v1 = /^https:\/\/mega\.nz\/#!([a-zA-Z0-9_-]{6,20})!/i.exec(url);
  if (v1) return v1[1];
  return null;
}

function isCloudAudioRef(ref: string | undefined | null): boolean {
  return Boolean(parseDriveFileId(ref) || parseS3Key(ref) || parseMegaUrl(ref));
}

function encodeMegaCoverProxyUrl(folder: string, filename: string, megaUrl: string): string {
  const token = Buffer.from(megaUrl, 'utf8').toString('base64url');
  return `/api/covers/mega/${encodeURIComponent(folder)}/${encodeURIComponent(filename)}?u=${encodeURIComponent(token)}&v=${Date.now()}`;
}

function decodeMegaCoverToken(rawToken: unknown): string | null {
  if (typeof rawToken !== 'string' || !rawToken || rawToken.length > 512) return null;
  try {
    const decoded = Buffer.from(rawToken, 'base64url').toString('utf8').trim();
    return MEGA_PUBLIC_URL_REGEX.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function inferS3ProviderLabel(endpoint: string): string {
  const lower = endpoint.toLowerCase();
  if (lower.includes('storj')) return 'Storj (25 GB gratis)';
  if (lower.includes('backblazeb2')) return 'Backblaze B2 (10 GB gratis)';
  if (lower.includes('r2.cloudflarestorage.com')) return 'Cloudflare R2 (10 GB gratis)';
  if (lower.includes('amazonaws.com')) return 'Amazon S3';
  return 'Nube Externa S3';
}

function inferS3Region(endpoint: string, explicitRegion?: string): string {
  const cleaned = (explicitRegion || '').trim();
  if (cleaned) return cleaned;
  const b2Match = /s3\.([a-z0-9-]+)\.backblazeb2\.com/i.exec(endpoint);
  if (b2Match) return b2Match[1];
  return 'us-east-1';
}

function getS3Config(): {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  providerLabel: string;
} | null {
  const endpoint = (process.env.CLOUD_S3_ENDPOINT || '').trim();
  const bucket = (process.env.CLOUD_S3_BUCKET || '').trim();
  const accessKeyId = (process.env.CLOUD_S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.CLOUD_S3_SECRET_ACCESS_KEY || '').trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }
  return {
    endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
    bucket,
    accessKeyId,
    secretAccessKey,
    region: inferS3Region(endpoint, process.env.CLOUD_S3_REGION),
    providerLabel: inferS3ProviderLabel(endpoint),
  };
}

function isS3Configured(): boolean {
  return Boolean(getS3Config());
}

let cachedS3Client: { key: string; client: S3Client } | null = null;
function getS3Client(): { client: S3Client; bucket: string; providerLabel: string } | null {
  const cfg = getS3Config();
  if (!cfg) return null;
  const cacheKey = `${cfg.endpoint}|${cfg.bucket}|${cfg.accessKeyId}|${cfg.region}`;
  if (!cachedS3Client || cachedS3Client.key !== cacheKey) {
    cachedS3Client = {
      key: cacheKey,
      client: new S3Client({
        endpoint: cfg.endpoint,
        region: cfg.region,
        forcePathStyle: true,
        credentials: {
          accessKeyId: cfg.accessKeyId,
          secretAccessKey: cfg.secretAccessKey,
        },
      }),
    };
  }
  return {
    client: cachedS3Client.client,
    bucket: cfg.bucket,
    providerLabel: cfg.providerLabel,
  };
}

const MEGA_FOLDER_NAME = 'DJ ANGELO - Catalogo MP3';
interface MegaSessionState {
  storage: MegaStorage;
  email: string;
  connectedAt: number;
}
let activeMegaSession: MegaSessionState | null = null;
let megaAutoConnectPromise: Promise<MegaSessionState | null> | null = null;
const megaFileSizeCache = new Map<string, number>();

function getEnvMegaCredentials(): { email: string; password: string } | null {
  const email = (process.env.MEGA_EMAIL || '').trim().toLowerCase();
  const password = process.env.MEGA_PASSWORD || '';
  if (!email || !email.includes('@') || !password) return null;
  return { email, password };
}

async function ensureActiveMegaSession(): Promise<MegaSessionState | null> {
  if (activeMegaSession) return activeMegaSession;
  const creds = getEnvMegaCredentials();
  if (!creds) return null;
  if (megaAutoConnectPromise) return megaAutoConnectPromise;

  megaAutoConnectPromise = (async () => {
    let candidate: MegaStorage | null = null;
    try {
      candidate = new MegaStorage({
        email: creds.email,
        password: creds.password,
        keepalive: false,
      });
      await candidate.ready;
      await ensureMegaCatalogFolder(candidate);
      activeMegaSession = {
        storage: candidate,
        email: creds.email,
        connectedAt: Date.now(),
      };
      return activeMegaSession;
    } catch {
      if (candidate) {
        await candidate.close().catch(() => {});
      }
      return null;
    } finally {
      megaAutoConnectPromise = null;
    }
  })();

  return megaAutoConnectPromise;
}

function translateMegaError(err: unknown): { message: string; needs2fa: boolean } {
  const raw = err instanceof Error ? err.message : String(err || '');
  const upper = raw.toUpperCase();
  if (upper.includes('EMFA') || upper.includes('SECOND FACTOR') || upper.includes('2FA')) {
    return {
      message: 'Tu cuenta de MEGA tiene verificación en 2 pasos (2FA). Ingresá el código de 6 dígitos.',
      needs2fa: true,
    };
  }
  if (upper.includes('ENOENT') || upper.includes('EACCESS') || upper.includes('ESID') || upper.includes('EARGS')) {
    return {
      message: 'Correo o contraseña de MEGA incorrectos. Revisalos e intentá de nuevo.',
      needs2fa: false,
    };
  }
  if (upper.includes('ERATELIMIT') || upper.includes('EAGAIN') || upper.includes('ETEMPUNAVAIL')) {
    return {
      message: 'MEGA pidió esperar unos segundos antes de volver a intentar.',
      needs2fa: false,
    };
  }
  if (upper.includes('EOVERQUOTA') || upper.includes('ETOOMANY')) {
    return {
      message: 'Tu cuenta de MEGA superó la cuota disponible.',
      needs2fa: false,
    };
  }
  return {
    message: raw ? `No se pudo conectar con MEGA: ${raw}` : 'No se pudo conectar con MEGA.',
    needs2fa: false,
  };
}

async function ensureMegaCatalogFolder(storage: MegaStorage) {
  const existing = storage.root.children?.find(
    (child) => child.directory && child.name === MEGA_FOLDER_NAME
  );
  if (existing) return existing;
  return storage.mkdir(MEGA_FOLDER_NAME);
}

async function uploadFileToMega(
  localPath: string,
  remoteFilename: string
): Promise<{ ref: string; url: string; fileSizeBytes: number }> {
  const session = await ensureActiveMegaSession();
  if (!session) {
    throw new Error('Conectá tu cuenta gratis de MEGA primero para guardar tus archivos.');
  }
  const folder = await ensureMegaCatalogFolder(session.storage);
  const stat = await fs.promises.stat(localPath);
  if (!stat.size || stat.size <= 0) {
    throw new Error('El archivo está vacío o dañado.');
  }

  const uploadedFile = await new Promise<MegaStorage['root']>((resolve, reject) => {
    let settled = false;
    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const uploadStream = folder.upload(
      { name: remoteFilename, size: stat.size },
      undefined,
      (err, file) => {
        if (err) {
          finishErr(err);
          return;
        }
        if (!file || !file.nodeId) {
          finishErr(new Error('MEGA no confirmó el identificador permanente del archivo subido.'));
          return;
        }
        if (!settled) {
          settled = true;
          resolve(file);
        }
      }
    );

    const readStream = fs.createReadStream(localPath);
    readStream.on('error', (err) => {
      uploadStream.destroy(err);
      finishErr(err);
    });
    uploadStream.on('error', finishErr);
    readStream.pipe(uploadStream);
  });

  const shareUrl = await uploadedFile.link(false);
  if (!MEGA_PUBLIC_URL_REGEX.test(shareUrl)) {
    throw new Error('MEGA devolvió un enlace público inválido.');
  }

  // Independently verify public accessibility & exact byte size on MEGA before confirming
  const verifyFile = MegaFile.fromURL(shareUrl);
  await verifyFile.loadAttributes();
  const remoteSize = Number(verifyFile.size || 0);
  if (remoteSize <= 0 || remoteSize !== stat.size) {
    throw new Error(
      `MEGA no confirmó el tamaño completo del archivo (${remoteSize}/${stat.size} bytes). Reintentá la subida.`
    );
  }

  megaFileSizeCache.set(shareUrl, remoteSize);
  return { ref: makeMegaRef(shareUrl), url: shareUrl, fileSizeBytes: remoteSize };
}

async function deleteMegaFileSafe(megaUrl: string): Promise<void> {
  const session = await ensureActiveMegaSession();
  if (!session || !megaUrl) return;
  const nodeId = extractMegaNodeId(megaUrl);
  if (!nodeId) return;
  try {
    const file =
      session.storage.files[nodeId] ||
      session.storage.root.find((f) => f.nodeId === nodeId, true);
    if (file && typeof file.delete === 'function') {
      await file.delete(true);
    }
    megaFileSizeCache.delete(megaUrl);
  } catch {
    // ignore missing/deleted remote file
  }
}

async function probeMegaFileSize(megaUrl: string, knownSize?: number): Promise<number> {
  if (knownSize && knownSize > 0) {
    megaFileSizeCache.set(megaUrl, knownSize);
    return knownSize;
  }
  const cached = megaFileSizeCache.get(megaUrl);
  if (cached && cached > 0) return cached;

  try {
    const megaFile = MegaFile.fromURL(megaUrl);
    await megaFile.loadAttributes();
    const len = Number(megaFile.size || 0);
    if (len > 0) {
      megaFileSizeCache.set(megaUrl, len);
      return len;
    }
  } catch {
    // ignore probe warning
  }
  return 0;
}

function streamLocalAudioFile(absAudioPath: string, req: Request, res: Response): void {
  const stat = fs.statSync(absAudioPath);
  const fileSize = stat.size;
  const rangeHeader = req.headers.range;

  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (rangeHeader) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = Number(match[1]);
    const requestedEnd = match[2] ? Number(match[2]) : Math.min(start + 1024 * 1024 - 1, fileSize - 1);
    const end = Math.min(requestedEnd, fileSize - 1);

    if (start >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(chunkSize));
    fs.createReadStream(absAudioPath, { start, end }).pipe(res);
    return;
  }

  res.status(200);
  res.setHeader('Content-Length', String(fileSize));
  fs.createReadStream(absAudioPath).pipe(res);
}

async function streamMegaAudio(
  _trackId: string,
  _originalFilename: string,
  megaUrl: string,
  knownSize: number,
  _req: Request,
  res: Response
): Promise<void> {
  const megaFile = MegaFile.fromURL(megaUrl);
  let fileSize =
    knownSize > 0
      ? knownSize
      : Number(megaFileSizeCache.get(megaUrl) || 0);

  if (!fileSize || fileSize <= 0) {
    await megaFile.loadAttributes();
    fileSize = Number(megaFile.size || 0);
  }
  if (!fileSize || fileSize <= 0) {
    res.status(404).send('Audio no encontrado en MEGA.');
    return;
  }
  megaFileSizeCache.set(megaUrl, fileSize);

  const rangeHeader = _req.headers.range;
  let start = 0;
  let end = fileSize - 1;
  let isPartial = false;

  if (rangeHeader) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    start = Number(match[1]);
    const requestedEnd = match[2]
      ? Number(match[2])
      : Math.min(start + 2 * 1024 * 1024 - 1, fileSize - 1);
    end = Math.min(requestedEnd, fileSize - 1);
    if (start >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    isPartial = true;
  }

  const chunkLength = end - start + 1;
  let headersFlushed = false;
  let clientClosed = false;
  let completedTransfer = false;

  const flushHeadersOnce = () => {
    if (headersFlushed || res.headersSent) return;
    headersFlushed = true;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (isPartial) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', String(chunkLength));
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(fileSize));
    }
  };

  if (_req.method === 'HEAD') {
    flushHeadersOnce();
    res.end();
    return;
  }

  // Work around two megajs quirks:
  // 1) `options.end === 0` (`!end`) drops end and streams the entire file -> request at least end = 1.
  // 2) `maxConnections === 1` uses AbortController + unreturned reader.read() which throws unhandled AbortError on destroy/seek -> always use >= 2 connections.
  const megaEnd = fileSize > 1 ? Math.min(fileSize - 1, Math.max(end, 1)) : 1;
  const maxConnections = chunkLength <= 512 * 1024 ? 2 : 4;
  const downloadStream = megaFile.download({
    start,
    end: megaEnd,
    maxConnections,
  });

  let remaining = chunkLength;

  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (clientClosed || completedTransfer || remaining <= 0) {
        callback();
        return;
      }
      flushHeadersOnce();
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      remaining -= slice.length;
      this.push(slice);
      if (remaining <= 0) {
        completedTransfer = true;
        this.push(null);
        downloadStream.destroy();
      }
      callback();
    },
  });

  res.on('close', () => {
    clientClosed = true;
    if (!res.writableEnded && !completedTransfer) {
      downloadStream.destroy();
      limiter.destroy();
    }
  });

  downloadStream.on('error', () => {
    if (completedTransfer) return;
    limiter.destroy();
    if (!res.headersSent) {
      res.status(502).send('No se pudo obtener el audio desde MEGA.');
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  limiter.on('error', () => {
    if (completedTransfer) return;
    downloadStream.destroy();
    if (!res.headersSent) {
      res.status(502).send('Error al transmitir audio desde MEGA.');
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  downloadStream.on('end', () => {
    if (!headersFlushed && !clientClosed && !completedTransfer && !res.headersSent) {
      res.status(404).send('Audio vacío o no disponible en MEGA.');
    }
  });

  downloadStream.pipe(limiter).pipe(res);
}

function isTrackAudioAvailable(storedAudioRelpath: string | undefined | null): boolean {
  if (!storedAudioRelpath) return false;
  if (parseS3Key(storedAudioRelpath)) return isS3Configured();
  if (parseMegaUrl(storedAudioRelpath)) return true;
  if (parseDriveFileId(storedAudioRelpath)) return true;
  const absAudioPath = resolveConfinedPath(AUDIO_DIR, storedAudioRelpath);
  return Boolean(absAudioPath && fs.existsSync(absAudioPath));
}

type FirestoreFieldValue = {
  stringValue?: string;
  integerValue?: string | number;
  doubleValue?: number;
  booleanValue?: boolean;
};

function fsString(fields: Record<string, FirestoreFieldValue> | undefined, key: string): string {
  return fields?.[key]?.stringValue || '';
}

function fsNumber(fields: Record<string, FirestoreFieldValue> | undefined, key: string): number {
  const f = fields?.[key];
  if (!f) return 0;
  if (typeof f.doubleValue === 'number') return f.doubleValue;
  if (f.integerValue !== undefined) return Number(f.integerValue) || 0;
  return 0;
}

function fsBool(fields: Record<string, FirestoreFieldValue> | undefined, key: string): boolean {
  return Boolean(fields?.[key]?.booleanValue);
}

let lastPublicSyncAt = 0;
const PUBLIC_SYNC_TTL_MS = 10000;
const driveFileSizeCache = new Map<string, number>();

function invalidateFirestoreSyncCache(): void {
  lastPublicSyncAt = 0;
}

function upsertCloudTrackIntoSqlite(params: {
  trackId: string;
  originalAudioFilename: string;
  driveRef: string;
  durationSeconds: number;
  fileSizeBytes: number;
  isActive: boolean;
}): void {
  const existing = db
    .prepare(`SELECT track_id, stored_audio_relpath, duration_seconds, file_size_bytes FROM tracks_files WHERE track_id = ?`)
    .get(params.trackId) as
    | {
        track_id: string;
        stored_audio_relpath: string;
        duration_seconds: number;
        file_size_bytes: number;
      }
    | undefined;

  const activeInt = params.isActive ? 1 : 0;
  if (existing) {
    const hasLocalFile =
      existing.stored_audio_relpath &&
      !isCloudAudioRef(existing.stored_audio_relpath) &&
      (() => {
        const abs = resolveConfinedPath(AUDIO_DIR, existing.stored_audio_relpath);
        return Boolean(abs && fs.existsSync(abs));
      })();

    const finalRelpath = params.driveRef || (hasLocalFile ? existing.stored_audio_relpath : '');
    const finalDuration = params.durationSeconds > 0 ? params.durationSeconds : existing.duration_seconds;
    const finalSize = params.fileSizeBytes > 0 ? params.fileSizeBytes : existing.file_size_bytes;

    db.prepare(
      `UPDATE tracks_files
       SET original_audio_filename = ?, stored_audio_relpath = ?, duration_seconds = ?, file_size_bytes = ?, is_active = ?, updated_at = ?
       WHERE track_id = ?`
    ).run(
      params.originalAudioFilename || 'audio.mp3',
      finalRelpath,
      finalDuration,
      finalSize,
      activeInt,
      Date.now(),
      params.trackId
    );
  } else {
    db.prepare(
      `INSERT INTO tracks_files (
        track_id, original_audio_filename, stored_audio_relpath,
        original_cover_filename, stored_cover_relpath,
        duration_seconds, file_size_bytes, is_active, updated_at
      ) VALUES (?, ?, ?, '', '', ?, ?, ?, ?)`
    ).run(
      params.trackId,
      params.originalAudioFilename || 'audio.mp3',
      params.driveRef,
      params.durationSeconds,
      params.fileSizeBytes,
      activeInt,
      Date.now()
    );
  }

  const driveId = parseDriveFileId(params.driveRef);
  if (driveId && params.fileSizeBytes > 0) {
    driveFileSizeCache.set(driveId, params.fileSizeBytes);
  }
  const s3Key = parseS3Key(params.driveRef);
  if (s3Key && params.fileSizeBytes > 0) {
    s3FileSizeCache.set(s3Key, params.fileSizeBytes);
  }
  const megaUrl = parseMegaUrl(params.driveRef);
  if (megaUrl && params.fileSizeBytes > 0) {
    megaFileSizeCache.set(megaUrl, params.fileSizeBytes);
  }
}

async function syncFirestoreTracksToSqlite(options?: {
  authHeader?: string;
  force?: boolean;
}): Promise<void> {
  const isAdminQuery = Boolean(options?.authHeader);
  if (!isAdminQuery && !options?.force && Date.now() - lastPublicSyncAt < PUBLIC_SYNC_TTL_MS) {
    const activeCountRow = db
      .prepare(`SELECT COUNT(*) as cnt FROM tracks_files WHERE is_active = 1`)
      .get() as { cnt: number } | undefined;
    if (activeCountRow && activeCountRow.cnt > 0) {
      return;
    }
  }

  try {
    const structuredQuery = isAdminQuery
      ? {
          from: [{ collectionId: 'tracks' }],
          limit: 1000,
        }
      : {
          from: [{ collectionId: 'tracks' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'isActive' },
              op: 'EQUAL',
              value: { booleanValue: true },
            },
          },
          limit: 1000,
        };

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options?.authHeader) {
      headers.Authorization = options.authHeader;
    }

    const res = await fetch(`${FIRESTORE_DOCUMENTS_BASE}:runQuery`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ structuredQuery }),
    });
    if (!res.ok) return;

    const rows = (await res.json()) as Array<{
      document?: { name?: string; fields?: Record<string, FirestoreFieldValue> };
    }>;

    const activeCloudIds = new Set<string>();
    for (const item of rows) {
      const fields = item.document?.fields;
      if (!fields) continue;
      const trackId = fsString(fields, 'id') || (item.document?.name?.split('/').pop() || '');
      if (!isValidTrackId(trackId)) continue;
      const firebaseAudioPath = fsString(fields, 'firebaseAudioPath');
      const isCloudRef = isCloudAudioRef(firebaseAudioPath);
      const originalAudioFilename = fsString(fields, 'originalAudioFilename');
      const durationSeconds = fsNumber(fields, 'durationSeconds');
      const fileSizeBytes = fsNumber(fields, 'fileSizeBytes');
      const isActive = fsBool(fields, 'isActive');

      if (isCloudRef) {
        if (isActive) activeCloudIds.add(trackId);
        upsertCloudTrackIntoSqlite({
          trackId,
          originalAudioFilename,
          driveRef: firebaseAudioPath,
          durationSeconds,
          fileSizeBytes,
          isActive,
        });
      }
    }

    if (!isAdminQuery && rows.length < 1000) {
      const localActiveRows = db
        .prepare(`SELECT track_id, stored_audio_relpath FROM tracks_files WHERE is_active = 1`)
        .all() as Array<{ track_id: string; stored_audio_relpath: string }>;
      for (const r of localActiveRows) {
        if (isCloudAudioRef(r.stored_audio_relpath) && !activeCloudIds.has(r.track_id)) {
          db.prepare(`UPDATE tracks_files SET is_active = 0, updated_at = ? WHERE track_id = ?`).run(
            Date.now(),
            r.track_id
          );
        }
      }
    }

    if (!isAdminQuery) {
      lastPublicSyncAt = Date.now();
    }
  } catch {
    // ignore transient Firestore REST network failure
  }
}

async function fetchSingleTrackFromFirestore(trackId: string): Promise<{
  driveRef: string;
  originalAudioFilename: string;
  durationSeconds: number;
  fileSizeBytes: number;
  isActive: boolean;
} | null> {
  if (!isValidTrackId(trackId)) return null;
  try {
    const res = await fetch(`${FIRESTORE_DOCUMENTS_BASE}/tracks/${encodeURIComponent(trackId)}`);
    if (!res.ok) return null;
    const docData = (await res.json()) as { fields?: Record<string, FirestoreFieldValue> };
    const fields = docData.fields;
    if (!fields) return null;
    const driveRef = fsString(fields, 'firebaseAudioPath');
    const result = {
      driveRef,
      originalAudioFilename: fsString(fields, 'originalAudioFilename'),
      durationSeconds: fsNumber(fields, 'durationSeconds'),
      fileSizeBytes: fsNumber(fields, 'fileSizeBytes'),
      isActive: fsBool(fields, 'isActive'),
    };
    if (isCloudAudioRef(driveRef)) {
      upsertCloudTrackIntoSqlite({
        trackId,
        originalAudioFilename: result.originalAudioFilename,
        driveRef: result.driveRef,
        durationSeconds: result.durationSeconds,
        fileSizeBytes: result.fileSizeBytes,
        isActive: result.isActive,
      });
    }
    return result;
  } catch {
    return null;
  }
}

function buildDriveDownloadUrl(fileId: string): string {
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
}

async function resolveConfirmedDriveResponse(
  fileId: string,
  headers: Record<string, string>
): Promise<globalThis.Response> {
  const initialUrl = buildDriveDownloadUrl(fileId);
  const firstRes = await fetch(initialUrl, { headers, redirect: 'follow' });
  const ct = (firstRes.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/html')) {
    return firstRes;
  }

  // Fallback: parse Google Drive virus-scan confirmation form if HTML interstitial is returned
  const html = await firstRes.text();
  const actionMatch = /action="([^"]+)"/i.exec(html);
  const inputs: Record<string, string> = {};
  const inputRegex = /<input[^>]+name="([^"]+)"[^>]+value="([^"]*)"/gi;
  let m: RegExpExecArray | null;
  while ((m = inputRegex.exec(html)) !== null) {
    inputs[m[1]] = m[2];
  }
  const baseAction = (actionMatch?.[1] || 'https://drive.usercontent.google.com/download').replace(
    /&amp;/g,
    '&'
  );
  const targetUrl = new URL(baseAction);
  for (const [k, v] of Object.entries(inputs)) {
    targetUrl.searchParams.set(k, v);
  }
  if (!targetUrl.searchParams.has('id')) targetUrl.searchParams.set('id', fileId);
  if (!targetUrl.searchParams.has('export')) targetUrl.searchParams.set('export', 'download');
  if (!targetUrl.searchParams.has('confirm')) targetUrl.searchParams.set('confirm', 't');

  return fetch(targetUrl.toString(), { headers, redirect: 'follow' });
}

async function probeDriveFileSize(fileId: string, knownSize?: number): Promise<number> {
  if (knownSize && knownSize > 0) {
    driveFileSizeCache.set(fileId, knownSize);
    return knownSize;
  }
  const cached = driveFileSizeCache.get(fileId);
  if (cached && cached > 0) return cached;

  try {
    const res = await resolveConfirmedDriveResponse(fileId, { Range: 'bytes=0-0' });
    const contentRange = res.headers.get('content-range');
    if (contentRange) {
      const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
      if (m) {
        const total = Number(m[1]);
        if (total > 0) {
          driveFileSizeCache.set(fileId, total);
          return total;
        }
      }
    }
    const len = Number(res.headers.get('content-length') || 0);
    if (res.status === 200 && len > 0) {
      driveFileSizeCache.set(fileId, len);
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel
      }
      return len;
    }
    try {
      await res.body?.cancel();
    } catch {
      // ignore cancel
    }
  } catch {
    // ignore probe errors
  }
  return 0;
}

async function streamGoogleDriveAudio(
  fileId: string,
  knownSize: number,
  req: Request,
  res: Response
): Promise<void> {
  const fileSize = await probeDriveFileSize(fileId, knownSize);
  const rangeHeader = req.headers.range;

  let upstreamHeaders: Record<string, string> = {};
  if (rangeHeader && fileSize > 0) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = Number(match[1]);
    const requestedEnd = match[2]
      ? Number(match[2])
      : Math.min(start + 2 * 1024 * 1024 - 1, fileSize - 1);
    const end = Math.min(requestedEnd, fileSize - 1);
    if (start >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    upstreamHeaders = { Range: `bytes=${start}-${end}` };
  } else if (rangeHeader) {
    upstreamHeaders = { Range: rangeHeader };
  }

  const upstream = await resolveConfirmedDriveResponse(fileId, upstreamHeaders);
  if (!upstream.ok && upstream.status !== 206) {
    res.status(404).send('Archivo no disponible en Google Drive');
    return;
  }

  const ct = (upstream.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    res.status(502).send('Google Drive bloqueó temporalmente la descarga directa.');
    return;
  }

  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const upstreamContentRange = upstream.headers.get('content-range');
  const upstreamLength = upstream.headers.get('content-length');
  if (upstream.status === 206 && upstreamContentRange) {
    res.status(206);
    res.setHeader('Content-Range', upstreamContentRange);
    if (upstreamLength) res.setHeader('Content-Length', upstreamLength);
  } else {
    res.status(upstream.status === 206 ? 206 : 200);
    if (upstreamLength) res.setHeader('Content-Length', upstreamLength);
  }

  if (!upstream.body) {
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  req.on('close', () => {
    nodeStream.destroy();
  });
  nodeStream.on('error', () => {
    if (!res.headersSent) res.status(502).end();
    else res.end();
  });
  nodeStream.pipe(res);
}

const s3FileSizeCache = new Map<string, number>();

async function uploadFileToS3(
  localPath: string,
  key: string,
  contentType: string
): Promise<{ key: string; ref: string }> {
  const s3 = getS3Client();
  if (!s3) {
    throw new Error('La nube externa S3 no está configurada.');
  }
  const uploader = new Upload({
    client: s3.client,
    params: {
      Bucket: s3.bucket,
      Key: key,
      Body: fs.createReadStream(localPath),
      ContentType: contentType,
    },
    queueSize: 4,
    partSize: 8 * 1024 * 1024,
  });
  await uploader.done();
  return { key, ref: makeS3Ref(key) };
}

async function deleteS3ObjectSafe(key: string): Promise<void> {
  const s3 = getS3Client();
  if (!s3 || !key) return;
  try {
    await s3.client.send(
      new DeleteObjectCommand({
        Bucket: s3.bucket,
        Key: key,
      })
    );
    s3FileSizeCache.delete(key);
  } catch {
    // ignore missing or transient delete warnings
  }
}

async function probeS3FileSize(key: string, knownSize?: number): Promise<number> {
  if (knownSize && knownSize > 0) {
    s3FileSizeCache.set(key, knownSize);
    return knownSize;
  }
  const cached = s3FileSizeCache.get(key);
  if (cached && cached > 0) return cached;

  const s3 = getS3Client();
  if (!s3) return 0;
  try {
    const head = await s3.client.send(
      new HeadObjectCommand({
        Bucket: s3.bucket,
        Key: key,
      })
    );
    const len = Number(head.ContentLength || 0);
    if (len > 0) {
      s3FileSizeCache.set(key, len);
      return len;
    }
  } catch {
    // ignore probe warning
  }
  return 0;
}

function s3BodyToReadable(body: unknown): Readable | null {
  if (!body) return null;
  if (body instanceof Readable) return body;
  if (typeof (body as { transformToWebStream?: () => unknown }).transformToWebStream === 'function') {
    return Readable.fromWeb(
      (body as { transformToWebStream: () => Parameters<typeof Readable.fromWeb>[0] }).transformToWebStream()
    );
  }
  return null;
}

async function streamS3Audio(
  key: string,
  knownSize: number,
  req: Request,
  res: Response
): Promise<void> {
  const s3 = getS3Client();
  if (!s3) {
    res.status(503).send('La nube externa no está configurada en este servidor.');
    return;
  }

  const fileSize = await probeS3FileSize(key, knownSize);
  const rangeHeader = req.headers.range;
  let rangeParam: string | undefined;

  if (rangeHeader && fileSize > 0) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = Number(match[1]);
    const requestedEnd = match[2]
      ? Number(match[2])
      : Math.min(start + 2 * 1024 * 1024 - 1, fileSize - 1);
    const end = Math.min(requestedEnd, fileSize - 1);
    if (start >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    rangeParam = `bytes=${start}-${end}`;
  } else if (rangeHeader) {
    rangeParam = rangeHeader;
  }

  const obj = await s3.client.send(
    new GetObjectCommand({
      Bucket: s3.bucket,
      Key: key,
      ...(rangeParam ? { Range: rangeParam } : {}),
    })
  );

  const nodeStream = s3BodyToReadable(obj.Body);
  if (!nodeStream) {
    res.status(404).send('Audio no encontrado en la nube.');
    return;
  }

  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (obj.ContentRange) {
    res.status(206);
    res.setHeader('Content-Range', obj.ContentRange);
    if (obj.ContentLength) res.setHeader('Content-Length', String(obj.ContentLength));
  } else {
    res.status(200);
    if (obj.ContentLength) res.setHeader('Content-Length', String(obj.ContentLength));
  }

  req.on('close', () => {
    nodeStream.destroy();
  });
  nodeStream.on('error', () => {
    if (!res.headersSent) res.status(502).end();
    else res.end();
  });
  nodeStream.pipe(res);
}

async function getCloudStorageStatus(): Promise<{
  s3Configured: boolean;
  s3Connected: boolean;
  s3ProviderLabel: string;
  s3Bucket: string;
  s3UsedBytes: number;
  s3ObjectCount: number;
  s3Error?: string;
  megaConnected: boolean;
  megaEmail: string;
  megaSpaceUsed: number;
  megaSpaceTotal: number;
}> {
  let megaConnected = false;
  let megaEmail = '';
  let megaSpaceUsed = 0;
  let megaSpaceTotal = 0;

  const megaSession = await ensureActiveMegaSession().catch(() => null);
  if (megaSession) {
    megaConnected = true;
    megaEmail = megaSession.email;
    try {
      const info = await Promise.race([
        megaSession.storage.getAccountInfo(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      if (info) {
        megaSpaceUsed = Number(info.spaceUsed || 0);
        megaSpaceTotal = Number(info.spaceTotal || 0);
      }
    } catch {
      // keep session marked connected even if transient quota probe fails
    }
  }

  const s3 = getS3Client();
  if (!s3) {
    return {
      s3Configured: false,
      s3Connected: false,
      s3ProviderLabel: '',
      s3Bucket: '',
      s3UsedBytes: 0,
      s3ObjectCount: 0,
      megaConnected,
      megaEmail,
      megaSpaceUsed,
      megaSpaceTotal,
    };
  }
  try {
    let usedBytes = 0;
    let objectCount = 0;
    let continuationToken: string | undefined;
    for (let page = 0; page < 5; page++) {
      const list = await s3.client.send(
        new ListObjectsV2Command({
          Bucket: s3.bucket,
          MaxKeys: 1000,
          ContinuationToken: continuationToken,
        })
      );
      for (const item of list.Contents || []) {
        usedBytes += Number(item.Size || 0);
        objectCount += 1;
      }
      if (!list.IsTruncated || !list.NextContinuationToken) break;
      continuationToken = list.NextContinuationToken;
    }
    return {
      s3Configured: true,
      s3Connected: true,
      s3ProviderLabel: s3.providerLabel,
      s3Bucket: s3.bucket,
      s3UsedBytes: usedBytes,
      s3ObjectCount: objectCount,
      megaConnected,
      megaEmail,
      megaSpaceUsed,
      megaSpaceTotal,
    };
  } catch (err) {
    return {
      s3Configured: true,
      s3Connected: false,
      s3ProviderLabel: s3.providerLabel,
      s3Bucket: s3.bucket,
      s3UsedBytes: 0,
      s3ObjectCount: 0,
      s3Error: err instanceof Error ? err.message : 'No se pudo conectar al bucket S3.',
      megaConnected,
      megaEmail,
      megaSpaceUsed,
      megaSpaceTotal,
    };
  }
}

function sanitizeOriginalFilename(raw: string): string {
  // Only re-decode if multipart headers interpreted UTF-8 bytes as latin1
  let decoded = raw;
  if (/[ÃÂ][\x80-\xBF]/.test(raw)) {
    try {
      const candidate = Buffer.from(raw, 'latin1').toString('utf8');
      if (!candidate.includes('\ufffd') && candidate.length > 0) {
        decoded = candidate;
      }
    } catch {
      decoded = raw;
    }
  }
  const base = path.basename(decoded).replace(/[\0\/\\<>:"|?*]/g, '').trim();
  const safe = base === '..' || base === '.' ? '' : base.replace(/^\.+/, '');
  const fallback = safe || `archivo_${Date.now()}`;
  if (fallback.length <= 220) return fallback;
  const ext = path.extname(fallback);
  const stem = fallback.slice(0, Math.max(1, 220 - ext.length));
  return `${stem}${ext}`;
}

function resolveConfinedPath(baseDir: string, ...segments: string[]): string | null {
  const resolved = path.resolve(baseDir, ...segments);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return null;
  }
  return resolved;
}

function verifyAudioMagicBytes(filePath: string): boolean {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, 65536, 0);
    if (bytesRead < 3) return false;
    // ID3v2 tag ("ID3") or MPEG audio frame sync within first 64 KB
    for (let i = 0; i <= bytesRead - 3; i++) {
      if (buf[i] === 0x49 && buf[i + 1] === 0x44 && buf[i + 2] === 0x33) return true;
      if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0 && (buf[i + 1] & 0x06) !== 0x00) {
        return true;
      }
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function verifyImageMagicBytes(filePath: string): 'jpg' | 'png' | 'webp' | null {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    if (bytesRead < 12) return null;
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
    // WEBP: RIFF....WEBP
    if (
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return 'webp';
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function signValue(payload: string): string {
  return crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
}

function verifySignedValue(token: string): string | null {
  const idx = token.lastIndexOf('.');
  if (idx <= 0) return null;
  const payload = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expectedSig = signValue(payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return payload;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || '0.0.0.0';
}

interface VisitorIdentity {
  visitorKey: string;
  ipFpKey: string;
}

function resolveVisitorIdentity(req: Request, res: Response): VisitorIdentity {
  const cookies = parseCookies(req.headers.cookie);
  const rawCookie = cookies['dj_angelo_vid'];
  let visitorId = rawCookie ? verifySignedValue(rawCookie) : null;

  if (!visitorId || !SAFE_ID_REGEX.test(visitorId)) {
    // Also check fallback opaque token if cookie blocked, but always sign a new cookie
    const headerToken = typeof req.headers['x-visitor-token'] === 'string' ? req.headers['x-visitor-token'].trim() : '';
    const verifiedHeader = headerToken ? verifySignedValue(headerToken) : null;
    visitorId = verifiedHeader && SAFE_ID_REGEX.test(verifiedHeader) ? verifiedHeader : crypto.randomUUID();
    const signedCookie = `${visitorId}.${signValue(visitorId)}`;
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const cookieParts = [
      `dj_angelo_vid=${encodeURIComponent(signedCookie)}`,
      'Path=/',
      'Max-Age=31536000',
      'HttpOnly',
      isHttps ? 'SameSite=None' : 'SameSite=Lax',
    ];
    if (isHttps) {
      cookieParts.push('Secure', 'Partitioned');
    }
    res.setHeader('Set-Cookie', cookieParts.join('; '));
  }

  const clientIp = getClientIp(req);
  const rawFp = typeof req.headers['x-visitor-fp'] === 'string' ? req.headers['x-visitor-fp'].slice(0, 128) : 'no-fp';
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 160) : 'no-ua';
  const ipFpKey = crypto.createHash('sha256').update(`${clientIp}|${rawFp}|${ua}`).digest('hex');

  return {
    visitorKey: visitorId,
    ipFpKey,
  };
}

interface StreamTokenPayload {
  trackId: string;
  sessionId: string;
  exp: number;
}

function createStreamToken(payload: StreamTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${encoded}.${signValue(encoded)}`;
}

function verifyStreamToken(token: string): StreamTokenPayload | null {
  const payloadStr = verifySignedValue(token);
  if (!payloadStr) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadStr, 'base64url').toString('utf8')) as StreamTokenPayload;
    if (!parsed.trackId || !parsed.sessionId || typeof parsed.exp !== 'number') return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

// Express auth middleware for private admin routes
interface AdminRequest extends Request {
  adminEmail?: string;
  adminUid?: string;
}

async function requireAdmin(req: AdminRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Token de autorización requerido.' });
    return;
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    res.status(401).json({ error: 'Token vacío.' });
    return;
  }
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    const email = (decoded.email || '').toLowerCase();
    if (!email || !decoded.email_verified || !ADMIN_EMAILS.has(email)) {
      res.status(403).json({ error: 'Acceso denegado: cuenta no autorizada como administrador.' });
      return;
    }
    req.adminEmail = email;
    req.adminUid = decoded.uid;
    next();
  } catch {
    res.status(401).json({ error: 'Sesión de administrador inválida o expirada.' });
  }
}

const upload = multer({
  dest: TMP_UPLOAD_DIR,
  limits: {
    fileSize: 500 * 1024 * 1024, // 500 MB max
    files: 2,
  },
});

const chunkUpload = multer({
  dest: TMP_UPLOAD_DIR,
  limits: {
    fileSize: 16 * 1024 * 1024, // <= 16 MB per chunk (well below Nginx 32M limit)
    files: 1,
  },
});

function cleanupTempFiles(files: Express.Multer.File[] | undefined): void {
  if (!files) return;
  for (const f of files) {
    try {
      if (f.path && fs.existsSync(f.path)) fs.unlinkSync(f.path);
    } catch {
      // ignore
    }
  }
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// Health check
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

// Issue/sync opaque client token alongside HttpOnly cookie so iframe storage fallback also stays signed
app.get('/api/visitor/status', (req: Request, res: Response) => {
  const { visitorKey, ipFpKey } = resolveVisitorIdentity(req, res);
  const signedClientToken = `${visitorKey}.${signValue(visitorKey)}`;

  const rows = db
    .prepare(
      `SELECT track_id, status, accumulated_play_seconds, last_position_seconds, completed_at
       FROM track_listens
       WHERE visitor_key = ? OR ip_fp_key = ?
       ORDER BY last_heartbeat_at DESC`
    )
    .all(visitorKey, ipFpKey) as Array<{
    track_id: string;
    status: 'in_progress' | 'completed';
    accumulated_play_seconds: number;
    last_position_seconds: number;
    completed_at: number | null;
  }>;

  const trackStatuses: Record<
    string,
    {
      status: 'in_progress' | 'completed';
      accumulatedPlaySeconds: number;
      resumePositionSeconds: number;
    }
  > = {};

  for (const r of rows) {
    const existing = trackStatuses[r.track_id];
    // Completed always overrides in_progress across any matching visitor signal
    if (!existing || r.status === 'completed') {
      trackStatuses[r.track_id] = {
        status: r.status,
        accumulatedPlaySeconds: r.accumulated_play_seconds,
        resumePositionSeconds: r.last_position_seconds,
      };
    }
  }

  res.json({
    visitorToken: signedClientToken,
    trackStatuses,
  });
});

// Public metadata readiness map (never exposes audio paths or download URLs)
app.get('/api/tracks/public-files', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  await syncFirestoreTracksToSqlite();

  const rows = db
    .prepare(`SELECT track_id, stored_audio_relpath, duration_seconds, is_active FROM tracks_files`)
    .all() as Array<{
    track_id: string;
    stored_audio_relpath: string;
    duration_seconds: number;
    is_active: number;
  }>;

  const files: Record<string, { audioReady: boolean; durationSeconds: number }> = {};
  for (const row of rows) {
    if (row.is_active === 1 && isTrackAudioAvailable(row.stored_audio_relpath)) {
      files[row.track_id] = {
        audioReady: true,
        durationSeconds: row.duration_seconds,
      };
    }
  }
  res.json({ files });
});

// Authorize a single listen session for a specific track
app.post('/api/tracks/:trackId/authorize', async (req: Request, res: Response) => {
  const trackId = String(req.params.trackId || '');
  if (!isValidTrackId(trackId)) {
    res.status(400).json({ allowed: false, message: 'ID de enganchado inválido.' });
    return;
  }

  const tabId = typeof req.body?.tabId === 'string' && SAFE_ID_REGEX.test(req.body.tabId)
    ? req.body.tabId.slice(0, 64)
    : crypto.randomUUID();

  const { visitorKey, ipFpKey } = resolveVisitorIdentity(req, res);

  let track = db
    .prepare(
      `SELECT track_id, stored_audio_relpath, duration_seconds, file_size_bytes, is_active FROM tracks_files WHERE track_id = ?`
    )
    .get(trackId) as
    | {
        track_id: string;
        stored_audio_relpath: string;
        duration_seconds: number;
        file_size_bytes: number;
        is_active: number;
      }
    | undefined;

  if (!track || track.is_active !== 1 || !isTrackAudioAvailable(track.stored_audio_relpath)) {
    const fsDoc = await fetchSingleTrackFromFirestore(trackId);
    if (fsDoc && fsDoc.isActive && isCloudAudioRef(fsDoc.driveRef)) {
      track = db
        .prepare(
          `SELECT track_id, stored_audio_relpath, duration_seconds, file_size_bytes, is_active FROM tracks_files WHERE track_id = ?`
        )
        .get(trackId) as typeof track;
    }
  }

  if (!track || track.is_active !== 1) {
    res.status(404).json({ allowed: false, message: 'Este enganchado no está disponible actualmente.' });
    return;
  }

  if (!isTrackAudioAvailable(track.stored_audio_relpath)) {
    res.status(404).json({ allowed: false, message: 'Archivo de audio no encontrado en la nube o servidor.' });
    return;
  }

  const driveFileId = parseDriveFileId(track.stored_audio_relpath);
  if (driveFileId && (!track.file_size_bytes || track.file_size_bytes <= 0)) {
    const probed = await probeDriveFileSize(driveFileId);
    if (probed > 0) {
      db.prepare(`UPDATE tracks_files SET file_size_bytes = ? WHERE track_id = ?`).run(probed, trackId);
    }
  }
  const megaFileUrl = parseMegaUrl(track.stored_audio_relpath);
  if (megaFileUrl && (!track.file_size_bytes || track.file_size_bytes <= 0)) {
    const probed = await probeMegaFileSize(megaFileUrl);
    if (probed > 0) {
      db.prepare(`UPDATE tracks_files SET file_size_bytes = ? WHERE track_id = ?`).run(probed, trackId);
    }
  }

  const existingRows = db
    .prepare(
      `SELECT id, status, session_id, active_tab_id, accumulated_play_seconds, last_position_seconds, last_heartbeat_at
       FROM track_listens
       WHERE track_id = ? AND (visitor_key = ? OR ip_fp_key = ?)
       ORDER BY id DESC`
    )
    .all(trackId, visitorKey, ipFpKey) as Array<{
    id: number;
    status: 'in_progress' | 'completed';
    session_id: string;
    active_tab_id: string;
    accumulated_play_seconds: number;
    last_position_seconds: number;
    last_heartbeat_at: number;
  }>;

  if (existingRows.some((r) => r.status === 'completed')) {
    res.status(403).json({
      allowed: false,
      code: 'LISTEN_CONSUMED',
      message: 'Ya utilizaste tu escucha completa de este enganchado',
    });
    return;
  }

  const now = Date.now();
  const duration = Math.max(track.duration_seconds, 1);
  const inProgress = existingRows.find((r) => r.status === 'in_progress');

  if (inProgress) {
    // Prevent concurrent playback across multiple browser tabs
    if (inProgress.active_tab_id !== tabId && now - inProgress.last_heartbeat_at < 12000) {
      res.status(409).json({
        allowed: false,
        code: 'TAB_ACTIVE',
        message: 'Este enganchado ya se está reproduciendo en otra pestaña. Cerrá la otra pestaña o esperá unos segundos.',
      });
      return;
    }

    // If accumulated server-tracked playback already satisfies completion threshold, lock now
    const completionThreshold = duration > 10 ? Math.max(duration * 0.9, duration - 4) : duration * 0.85;
    if (inProgress.accumulated_play_seconds >= completionThreshold) {
      db.prepare(
        `UPDATE track_listens SET status = 'completed', completed_at = ? WHERE track_id = ? AND (visitor_key = ? OR ip_fp_key = ?)`
      ).run(now, trackId, visitorKey, ipFpKey);

      res.status(403).json({
        allowed: false,
        code: 'LISTEN_CONSUMED',
        message: 'Ya utilizaste tu escucha completa de este enganchado',
      });
      return;
    }

    const newSessionId = crypto.randomUUID();
    db.prepare(
      `UPDATE track_listens SET session_id = ?, active_tab_id = ?, last_heartbeat_at = ? WHERE id = ?`
    ).run(newSessionId, tabId, now, inProgress.id);

    const token = createStreamToken({
      trackId,
      sessionId: newSessionId,
      exp: now + Math.max(duration * 2, 3600) * 1000,
    });

    res.json({
      allowed: true,
      sessionId: newSessionId,
      streamUrl: `/api/stream/${encodeURIComponent(trackId)}?token=${encodeURIComponent(token)}`,
      resumePositionSeconds: inProgress.last_position_seconds,
      accumulatedPlaySeconds: inProgress.accumulated_play_seconds,
      durationSeconds: track.duration_seconds,
    });
    return;
  }

  const newSessionId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO track_listens (
      track_id, visitor_key, ip_fp_key, status, session_id, active_tab_id,
      accumulated_play_seconds, last_position_seconds, last_heartbeat_at, started_at
    ) VALUES (?, ?, ?, 'in_progress', ?, ?, 0, 0, ?, ?)`
  ).run(trackId, visitorKey, ipFpKey, newSessionId, tabId, now, now);

  const token = createStreamToken({
    trackId,
    sessionId: newSessionId,
    exp: now + Math.max(duration * 2, 3600) * 1000,
  });

  res.json({
    allowed: true,
    sessionId: newSessionId,
    streamUrl: `/api/stream/${encodeURIComponent(trackId)}?token=${encodeURIComponent(token)}`,
    resumePositionSeconds: 0,
    accumulatedPlaySeconds: 0,
    durationSeconds: track.duration_seconds,
  });
});

// Server-authoritative playback heartbeat & completion lock
app.post('/api/tracks/:trackId/heartbeat', (req: Request, res: Response) => {
  const trackId = String(req.params.trackId || '');
  if (!isValidTrackId(trackId)) {
    res.status(400).json({ error: 'ID inválido.' });
    return;
  }

  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
  const tabId = typeof req.body?.tabId === 'string' ? req.body.tabId : '';
  const currentTime = Number(req.body?.currentTime || 0);
  const isPlaying = Boolean(req.body?.isPlaying);
  const ended = Boolean(req.body?.ended);

  if (!sessionId || !tabId) {
    res.status(400).json({ error: 'Sesión inválida.' });
    return;
  }

  const { visitorKey, ipFpKey } = resolveVisitorIdentity(req, res);

  const row = db
    .prepare(
      `SELECT id, status, active_tab_id, accumulated_play_seconds, last_position_seconds, last_heartbeat_at
       FROM track_listens
       WHERE track_id = ? AND session_id = ? AND (visitor_key = ? OR ip_fp_key = ?)`
    )
    .get(trackId, sessionId, visitorKey, ipFpKey) as {
    id: number;
    status: 'in_progress' | 'completed';
    active_tab_id: string;
    accumulated_play_seconds: number;
    last_position_seconds: number;
    last_heartbeat_at: number;
  } | undefined;

  if (!row) {
    res.status(403).json({ status: 'revoked', message: 'Sesión de reproducción no válida o reemplazada.' });
    return;
  }

  if (row.status === 'completed') {
    res.json({
      status: 'completed',
      message: 'Ya utilizaste tu escucha completa de este enganchado',
    });
    return;
  }

  if (row.active_tab_id !== tabId) {
    res.status(409).json({
      status: 'superseded',
      message: 'La reproducción fue tomada por otra pestaña.',
    });
    return;
  }

  const track = db
    .prepare(`SELECT duration_seconds FROM tracks_files WHERE track_id = ?`)
    .get(trackId) as { duration_seconds: number } | undefined;

  const duration = Math.max(track?.duration_seconds || 0, 1);
  const now = Date.now();
  const wallDeltaSec = isPlaying ? Math.min(Math.max((now - row.last_heartbeat_at) / 1000, 0), 10) : 0;
  const newAccumulated = row.accumulated_play_seconds + wallDeltaSec;
  const safePos = Math.min(Math.max(Number.isFinite(currentTime) ? currentTime : 0, 0), duration);

  const completionThreshold = duration > 10 ? Math.max(duration * 0.9, duration - 4) : duration * 0.85;
  const reachedEnd = ended || (duration > 2 && safePos >= duration - 1.5);
  const consumedFullTime = newAccumulated >= completionThreshold;

  if (reachedEnd || consumedFullTime) {
    db.prepare(
      `UPDATE track_listens
       SET status = 'completed', accumulated_play_seconds = ?, last_position_seconds = ?, last_heartbeat_at = ?, completed_at = ?
       WHERE track_id = ? AND (visitor_key = ? OR ip_fp_key = ?)`
    ).run(newAccumulated, safePos, now, now, trackId, visitorKey, ipFpKey);

    res.json({
      status: 'completed',
      accumulatedPlaySeconds: newAccumulated,
      message: 'Ya utilizaste tu escucha completa de este enganchado',
    });
    return;
  }

  db.prepare(
    `UPDATE track_listens
     SET accumulated_play_seconds = ?, last_position_seconds = ?, last_heartbeat_at = ?
     WHERE id = ?`
  ).run(newAccumulated, safePos, now, row.id);

  res.json({
    status: 'in_progress',
    accumulatedPlaySeconds: newAccumulated,
  });
});

// Protected streaming endpoint (HTTP 206 byte-range support, local disk or Google Drive proxy)
app.get('/api/stream/:trackId', async (req: Request, res: Response) => {
  const trackId = String(req.params.trackId || '');
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!isValidTrackId(trackId) || !token) {
    res.status(403).send('Acceso denegado');
    return;
  }

  const tokenData = verifyStreamToken(token);
  if (!tokenData || tokenData.trackId !== trackId) {
    res.status(403).send('Token de reproducción inválido o expirado');
    return;
  }

  const listenRow = db
    .prepare(`SELECT status FROM track_listens WHERE session_id = ? AND track_id = ?`)
    .get(tokenData.sessionId, trackId) as { status: string } | undefined;

  if (!listenRow || listenRow.status !== 'in_progress') {
    res.status(403).send('Ya utilizaste tu escucha completa de este enganchado');
    return;
  }

  let track = db
    .prepare(
      `SELECT original_audio_filename, stored_audio_relpath, file_size_bytes, is_active FROM tracks_files WHERE track_id = ?`
    )
    .get(trackId) as
    | {
        original_audio_filename: string;
        stored_audio_relpath: string;
        file_size_bytes: number;
        is_active: number;
      }
    | undefined;

  if (!track || track.is_active !== 1 || !isTrackAudioAvailable(track.stored_audio_relpath)) {
    const fsDoc = await fetchSingleTrackFromFirestore(trackId);
    if (fsDoc && fsDoc.isActive && isCloudAudioRef(fsDoc.driveRef)) {
      track = db
        .prepare(
          `SELECT original_audio_filename, stored_audio_relpath, file_size_bytes, is_active FROM tracks_files WHERE track_id = ?`
        )
        .get(trackId) as typeof track;
    }
  }

  if (!track || track.is_active !== 1) {
    res.status(404).send('Audio no encontrado');
    return;
  }

  const megaUrl = parseMegaUrl(track.stored_audio_relpath);
  if (megaUrl) {
    try {
      await streamMegaAudio(
        trackId,
        track.original_audio_filename,
        megaUrl,
        Number(track.file_size_bytes || 0),
        req,
        res
      );
    } catch {
      if (!res.headersSent) {
        res.status(502).send('No se pudo conectar con MEGA para reproducir el audio.');
      }
    }
    return;
  }

  const s3Key = parseS3Key(track.stored_audio_relpath);
  if (s3Key) {
    try {
      await streamS3Audio(s3Key, Number(track.file_size_bytes || 0), req, res);
    } catch {
      if (!res.headersSent) {
        res.status(502).send('No se pudo conectar con la nube externa para reproducir el audio.');
      }
    }
    return;
  }

  const driveFileId = parseDriveFileId(track.stored_audio_relpath);
  if (driveFileId) {
    try {
      await streamGoogleDriveAudio(driveFileId, Number(track.file_size_bytes || 0), req, res);
    } catch {
      if (!res.headersSent) {
        res.status(502).send('No se pudo conectar con Google Drive para reproducir el audio.');
      }
    }
    return;
  }

  const absAudioPath = resolveConfinedPath(AUDIO_DIR, track.stored_audio_relpath);
  if (!absAudioPath || !fs.existsSync(absAudioPath)) {
    res.status(404).send('Archivo no encontrado');
    return;
  }

  streamLocalAudioFile(absAudioPath, req, res);
});

// Proxy cover images persisted in Google Drive (survives server restarts & shared pre-links)
app.get('/api/covers/drive/:fileId/:filename', async (req: Request, res: Response) => {
  const fileId = String(req.params.fileId || '');
  const rawName = String(req.params.filename || 'portada.jpg');
  if (!SAFE_ID_REGEX.test(fileId)) {
    res.status(400).send('ID de portada inválido');
    return;
  }

  try {
    const upstream = await resolveConfirmedDriveResponse(fileId, {});
    if (!upstream.ok || !upstream.body) {
      res.status(404).send('Portada no encontrada en Google Drive');
      return;
    }
    const ext = path.extname(sanitizeOriginalFilename(rawName)).toLowerCase();
    const fallbackMime =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const upstreamCt = upstream.headers.get('content-type') || '';
    const mime = upstreamCt.startsWith('image/') ? upstreamCt : fallbackMime;

    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    req.on('close', () => nodeStream.destroy());
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502).end();
      else res.end();
    });
    nodeStream.pipe(res);
  } catch {
    if (!res.headersSent) res.status(502).send('Error al cargar portada desde Google Drive');
  }
});

// Proxy cover images persisted in S3-compatible non-Google cloud storage
app.get('/api/covers/s3/:folder/:filename', async (req: Request, res: Response) => {
  const s3 = getS3Client();
  const folder = String(req.params.folder || '');
  const rawName = String(req.params.filename || '');
  if (!s3 || !isValidTrackId(folder) || !rawName) {
    res.status(404).send('Portada no disponible');
    return;
  }

  const safeName = sanitizeOriginalFilename(rawName);
  const key = `covers/${folder}/${safeName}`;
  try {
    const obj = await s3.client.send(
      new GetObjectCommand({
        Bucket: s3.bucket,
        Key: key,
      })
    );
    const nodeStream = s3BodyToReadable(obj.Body);
    if (!nodeStream) {
      res.status(404).send('Portada no encontrada');
      return;
    }
    const ext = path.extname(safeName).toLowerCase();
    const fallbackMime =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const mime = obj.ContentType?.startsWith('image/') ? obj.ContentType : fallbackMime;

    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    req.on('close', () => nodeStream.destroy());
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502).end();
      else res.end();
    });
    nodeStream.pipe(res);
  } catch {
    if (!res.headersSent) res.status(404).send('Portada no encontrada en la nube');
  }
});

const megaCoverMemCache = new Map<string, { buf: Buffer; mime: string }>();

// Proxy cover images persisted in MEGA (in-memory LRU cache + direct MEGA fetch; no temp files left on disk)
app.get('/api/covers/mega/:folder/:filename', async (req: Request, res: Response) => {
  const folder = String(req.params.folder || '');
  const rawName = String(req.params.filename || '');
  if (!isValidTrackId(folder) || !rawName) {
    res.status(400).send('Solicitud inválida');
    return;
  }

  const safeName = sanitizeOriginalFilename(rawName);
  const ext = path.extname(safeName).toLowerCase();
  const mime =
    ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';

  const megaUrl = decodeMegaCoverToken(req.query.u);
  if (!megaUrl) {
    const legacyDiskPath = resolveConfinedPath(COVERS_DIR, folder, safeName);
    if (legacyDiskPath && fs.existsSync(legacyDiskPath) && fs.statSync(legacyDiskPath).size > 0) {
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      fs.createReadStream(legacyDiskPath).pipe(res);
      return;
    }
    res.status(404).send('Portada no encontrada');
    return;
  }

  const cachedMem = megaCoverMemCache.get(megaUrl);
  if (cachedMem) {
    res.setHeader('Content-Type', cachedMem.mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(cachedMem.buf);
    return;
  }

  try {
    const megaFile = MegaFile.fromURL(megaUrl);
    await megaFile.loadAttributes();
    const size = Number(megaFile.size || 0);
    if (size <= 0 || size > 25 * 1024 * 1024) {
      res.status(404).send('Portada inválida en MEGA');
      return;
    }

    const buf = await megaFile.downloadBuffer({});
    if (buf.length <= 5 * 1024 * 1024) {
      if (megaCoverMemCache.size >= 48) {
        const firstKey = megaCoverMemCache.keys().next().value;
        if (firstKey) megaCoverMemCache.delete(firstKey);
      }
      megaCoverMemCache.set(megaUrl, { buf, mime });
    }

    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  } catch {
    if (!res.headersSent) res.status(404).send('Portada no encontrada en MEGA');
  }
});

// Serve cover artwork securely with path confinement
app.get('/api/covers/:trackId/:filename', (req: Request, res: Response) => {
  const trackId = String(req.params.trackId || '');
  const rawName = String(req.params.filename || '');
  if (!isValidTrackId(trackId) || !rawName) {
    res.status(400).send('Solicitud inválida');
    return;
  }

  const safeName = sanitizeOriginalFilename(rawName);
  const absPath = resolveConfinedPath(COVERS_DIR, trackId, safeName);
  if (!absPath || !fs.existsSync(absPath)) {
    res.status(404).send('Portada no encontrada');
    return;
  }

  const ext = path.extname(absPath).toLowerCase();
  const mime =
    ext === '.png'
      ? 'image/png'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/jpeg';

  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(absPath).pipe(res);
});

// ADMIN: Resumable chunked MP3 upload (bypasses 32MB proxy limit reliably for large DJ mixes)
interface CompletedUploadResult {
  trackId: string;
  originalAudioFilename: string;
  originalCoverFilename: string;
  coverUrl: string;
  durationSeconds: number;
  fileSizeBytes: number;
  cloudRef?: string;
}

interface ChunkUploadMeta {
  uploadId: string;
  trackId: string;
  originalAudioFilename: string;
  fileSizeBytes: number;
  totalChunks: number;
  nextChunkIndex: number;
  receivedBytes: number;
  mode: 'create' | 'replace-audio';
  createdAt: number;
  completedResult?: CompletedUploadResult;
}

// Track sequential per-uploadId mutex so retries/reads never race meta.json or audio.part
const uploadLocks = new Map<string, Promise<void>>();
function withUploadLock<T>(uploadId: string, fn: () => Promise<T>): Promise<T> {
  const prev = uploadLocks.get(uploadId) || Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  uploadLocks.set(uploadId, tail);
  void tail.finally(() => {
    if (uploadLocks.get(uploadId) === tail) {
      uploadLocks.delete(uploadId);
    }
  });
  return next;
}

app.post('/api/admin/uploads/init', requireAdmin, async (req: AdminRequest, res: Response) => {
  const trackId = typeof req.body?.trackId === 'string' ? req.body.trackId.trim() : '';
  const rawFilename =
    typeof req.body?.originalAudioFilename === 'string' ? req.body.originalAudioFilename : '';
  const fileSizeBytes = Number(req.body?.fileSizeBytes || 0);
  const totalChunks = Number(req.body?.totalChunks || 0);
  const mode = req.body?.mode === 'replace-audio' ? 'replace-audio' : 'create';
  const resumeUploadId =
    typeof req.body?.resumeUploadId === 'string' ? req.body.resumeUploadId.trim() : '';

  if (!isS3Configured() && !(await ensureActiveMegaSession())) {
    res.status(400).json({
      error: 'Antes de subir, conectá tu cuenta gratis de MEGA para guardar tus MP3 en la nube.',
    });
    return;
  }

  if (!isValidTrackId(trackId)) {
    res.status(400).json({ error: 'ID de enganchado inválido.' });
    return;
  }

  const originalAudioFilename = sanitizeOriginalFilename(rawFilename);
  if (!originalAudioFilename.toLowerCase().endsWith('.mp3')) {
    res.status(400).json({ error: 'Formato inválido: solo se admiten archivos MP3.' });
    return;
  }

  if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0 || fileSizeBytes > 500 * 1024 * 1024) {
    res.status(400).json({ error: 'Tamaño de archivo inválido (máximo 500 MB).' });
    return;
  }

  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 2000) {
    res.status(400).json({ error: 'Cantidad de fragmentos inválida.' });
    return;
  }

  // Resume existing incomplete upload session if valid and chunk geometry matches
  if (resumeUploadId && isValidTrackId(resumeUploadId)) {
    const existingDir = resolveConfinedPath(CHUNK_DIR, resumeUploadId);
    const existingMetaPath = existingDir ? path.join(existingDir, 'meta.json') : '';
    const existingPartPath = existingDir ? path.join(existingDir, 'audio.part') : '';
    if (existingDir && fs.existsSync(existingMetaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(existingMetaPath, 'utf-8')) as ChunkUploadMeta;
        if (meta.completedResult) {
          res.json({
            uploadId: meta.uploadId,
            nextChunkIndex: meta.totalChunks,
            receivedBytes: meta.fileSizeBytes,
            completedResult: meta.completedResult,
          });
          return;
        }
        if (
          fs.existsSync(existingPartPath) &&
          meta.originalAudioFilename === originalAudioFilename &&
          meta.fileSizeBytes === fileSizeBytes &&
          meta.totalChunks === totalChunks &&
          meta.mode === mode
        ) {
          const partSize = fs.statSync(existingPartPath).size;
          if (partSize === meta.receivedBytes) {
            res.json({
              uploadId: meta.uploadId,
              nextChunkIndex: meta.nextChunkIndex,
              receivedBytes: meta.receivedBytes,
              resumed: true,
            });
            return;
          }
        }
      } catch {
        // start fresh session below if resume metadata is corrupted
      }
    }
  }

  const uploadId = `upl_${crypto.randomUUID().replace(/-/g, '')}`;
  const sessionDir = resolveConfinedPath(CHUNK_DIR, uploadId);
  if (!sessionDir) {
    res.status(400).json({ error: 'Ruta de sesión inválida.' });
    return;
  }

  fs.mkdirSync(sessionDir, { recursive: true });
  const partPath = path.join(sessionDir, 'audio.part');
  fs.writeFileSync(partPath, Buffer.alloc(0));

  const meta: ChunkUploadMeta = {
    uploadId,
    trackId,
    originalAudioFilename,
    fileSizeBytes,
    totalChunks,
    nextChunkIndex: 0,
    receivedBytes: 0,
    mode,
    createdAt: Date.now(),
  };
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify(meta));

  res.json({ uploadId, nextChunkIndex: 0, receivedBytes: 0 });
});

app.get('/api/admin/uploads/:uploadId/status', requireAdmin, (req: AdminRequest, res: Response) => {
  const uploadId = String(req.params.uploadId || '');
  if (!isValidTrackId(uploadId)) {
    res.status(400).json({ error: 'ID de subida inválido.' });
    return;
  }
  const sessionDir = resolveConfinedPath(CHUNK_DIR, uploadId);
  const metaPath = sessionDir ? path.join(sessionDir, 'meta.json') : '';
  if (!sessionDir || !fs.existsSync(metaPath)) {
    res.status(404).json({ error: 'Sesión de subida no encontrada.' });
    return;
  }
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as ChunkUploadMeta;
    res.json({
      uploadId: meta.uploadId,
      nextChunkIndex: meta.nextChunkIndex,
      receivedBytes: meta.receivedBytes,
      totalChunks: meta.totalChunks,
      completedResult: meta.completedResult || null,
    });
  } catch {
    res.status(500).json({ error: 'No se pudo leer el estado de subida.' });
  }
});

const rawChunkParser = express.raw({
  type: 'application/octet-stream',
  limit: '8mb',
});

app.post(
  '/api/admin/uploads/:uploadId/chunk',
  requireAdmin,
  (req: AdminRequest, res: Response, next: NextFunction) => {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/octet-stream')) {
      rawChunkParser(req, res, next);
      return;
    }
    chunkUpload.single('chunk')(req, res, next);
  },
  async (req: AdminRequest, res: Response) => {
    const file = req.file;
    const uploadId = String(req.params.uploadId || '');
    if (!isValidTrackId(uploadId)) {
      if (file) cleanupTempFiles([file]);
      res.status(400).json({ error: 'ID de subida inválido.' });
      return;
    }

    try {
      await withUploadLock(uploadId, async () => {
        const chunkBuf = Buffer.isBuffer(req.body)
          ? req.body
          : file
            ? await fs.promises.readFile(file.path)
            : null;
        if (file) cleanupTempFiles([file]);

        if (!chunkBuf || chunkBuf.length === 0) {
          res.status(400).json({ error: 'Fragmento inválido o vacío.' });
          return;
        }

        const sessionDir = resolveConfinedPath(CHUNK_DIR, uploadId);
        const metaPath = sessionDir ? path.join(sessionDir, 'meta.json') : '';
        const partPath = sessionDir ? path.join(sessionDir, 'audio.part') : '';
        if (!sessionDir || !fs.existsSync(metaPath) || !fs.existsSync(partPath)) {
          res.status(404).json({ error: 'Sesión de subida no encontrada o expirada.' });
          return;
        }

        const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf-8')) as ChunkUploadMeta;
        const chunkIndex = Number(req.query.chunkIndex ?? req.body?.chunkIndex);

        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
          res.status(400).json({ error: 'Índice de fragmento inválido.' });
          return;
        }

        // Idempotent retry protection if this chunk was already written
        if (chunkIndex < meta.nextChunkIndex) {
          res.json({
            ok: true,
            receivedBytes: meta.receivedBytes,
            nextChunkIndex: meta.nextChunkIndex,
          });
          return;
        }

        if (chunkIndex !== meta.nextChunkIndex) {
          res.status(409).json({
            error: 'Orden de fragmento inesperado.',
            nextChunkIndex: meta.nextChunkIndex,
            receivedBytes: meta.receivedBytes,
          });
          return;
        }

        if (meta.receivedBytes + chunkBuf.length > 500 * 1024 * 1024) {
          res.status(400).json({ error: 'El archivo excede el límite máximo de 500 MB.' });
          return;
        }

        await fs.promises.appendFile(partPath, chunkBuf);

        meta.nextChunkIndex += 1;
        meta.receivedBytes += chunkBuf.length;
        await fs.promises.writeFile(metaPath, JSON.stringify(meta));

        res.json({
          ok: true,
          receivedBytes: meta.receivedBytes,
          nextChunkIndex: meta.nextChunkIndex,
        });
      });
    } catch (err) {
      if (file) cleanupTempFiles([file]);
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Error al recibir fragmento.',
        });
      }
    }
  }
);

app.post(
  '/api/admin/uploads/:uploadId/complete',
  requireAdmin,
  upload.single('cover'),
  async (req: AdminRequest, res: Response) => {
    const coverFile = req.file;
    const uploadId = String(req.params.uploadId || '');
    if (!isValidTrackId(uploadId)) {
      if (coverFile) cleanupTempFiles([coverFile]);
      res.status(400).json({ error: 'ID de subida inválido.' });
      return;
    }

    try {
      await withUploadLock(uploadId, async () => {
        const sessionDir = resolveConfinedPath(CHUNK_DIR, uploadId);
        const metaPath = sessionDir ? path.join(sessionDir, 'meta.json') : '';
        const partPath = sessionDir ? path.join(sessionDir, 'audio.part') : '';
        if (!sessionDir || !fs.existsSync(metaPath)) {
          if (coverFile) cleanupTempFiles([coverFile]);
          res.status(404).json({ error: 'Sesión de subida no encontrada.' });
          return;
        }

        const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf-8')) as ChunkUploadMeta;

        // Idempotent response if a previous /complete already succeeded before response reached browser
        if (meta.completedResult) {
          if (coverFile) cleanupTempFiles([coverFile]);
          res.json(meta.completedResult);
          return;
        }

        const s3Enabled = isS3Configured();
        const megaSession = s3Enabled ? null : await ensureActiveMegaSession();
        if (!s3Enabled && !megaSession) {
          if (coverFile) cleanupTempFiles([coverFile]);
          await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
          res.status(400).json({
            error: 'Conectá tu cuenta gratis de MEGA antes de finalizar la subida para guardar el MP3 en la nube.',
          });
          return;
        }

        if (!fs.existsSync(partPath)) {
          if (coverFile) cleanupTempFiles([coverFile]);
          res.status(404).json({ error: 'Archivo temporal de subida no encontrado.' });
          return;
        }

        if (meta.nextChunkIndex !== meta.totalChunks) {
          if (coverFile) cleanupTempFiles([coverFile]);
          res.status(400).json({
            error: `La transferencia del archivo quedó incompleta (${meta.nextChunkIndex}/${meta.totalChunks}).`,
          });
          return;
        }

        if (!verifyAudioMagicBytes(partPath)) {
          if (coverFile) cleanupTempFiles([coverFile]);
          await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
          res.status(400).json({ error: 'Formato inválido: solo se admiten archivos MP3 válidos.' });
          return;
        }

        const finalStat = await fs.promises.stat(partPath);
        if (finalStat.size !== meta.fileSizeBytes) {
          if (coverFile) cleanupTempFiles([coverFile]);
          await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
          res.status(400).json({ error: 'El tamaño del archivo recibido no coincide con el original.' });
          return;
        }

        let durationSeconds = 0;
        try {
          const parsed = await parseFile(partPath, { skipCovers: true, duration: true });
          durationSeconds = Math.round((parsed.format.duration || 0) * 100) / 100;
        } catch {
          durationSeconds = 0;
        }

        const previousRow = db
          .prepare(`SELECT stored_audio_relpath, stored_cover_relpath FROM tracks_files WHERE track_id = ?`)
          .get(meta.trackId) as
          | { stored_audio_relpath?: string; stored_cover_relpath?: string }
          | undefined;

        if (meta.mode === 'replace-audio') {
          if (coverFile) cleanupTempFiles([coverFile]);
          let storedAudioRelpath = '';
          let cloudRef = '';

          if (s3Enabled) {
            const s3Key = `tracks/${meta.trackId}/${meta.originalAudioFilename}`;
            const uploaded = await uploadFileToS3(partPath, s3Key, 'audio/mpeg');
            storedAudioRelpath = uploaded.ref;
            cloudRef = uploaded.ref;
          } else {
            const megaUploaded = await uploadFileToMega(
              partPath,
              `${meta.trackId}_${meta.originalAudioFilename}`
            );
            storedAudioRelpath = megaUploaded.ref;
            cloudRef = megaUploaded.ref;
          }

          // Delete any previous remote/local files only after confirmed cloud upload succeeds
          const oldAudioMega = parseMegaUrl(previousRow?.stored_audio_relpath);
          if (oldAudioMega && previousRow?.stored_audio_relpath !== storedAudioRelpath) {
            await deleteMegaFileSafe(oldAudioMega);
          }
          const oldAudioS3 = parseS3Key(previousRow?.stored_audio_relpath);
          if (oldAudioS3 && previousRow?.stored_audio_relpath !== storedAudioRelpath) {
            await deleteS3ObjectSafe(oldAudioS3);
          }

          const trackAudioDir = resolveConfinedPath(AUDIO_DIR, meta.trackId);
          if (trackAudioDir && fs.existsSync(trackAudioDir)) {
            await fs.promises.rm(trackAudioDir, { recursive: true, force: true }).catch(() => {});
          }
          await fs.promises.rm(partPath, { force: true }).catch(() => {});

          if (previousRow) {
            db.prepare(
              `UPDATE tracks_files
               SET original_audio_filename = ?, stored_audio_relpath = ?, duration_seconds = ?, file_size_bytes = ?, is_active = ?, updated_at = ?
               WHERE track_id = ?`
            ).run(
              meta.originalAudioFilename,
              storedAudioRelpath,
              durationSeconds,
              finalStat.size,
              (req.body?.isActive ?? req.query.isActive) === 'false' ? 0 : 1,
              Date.now(),
              meta.trackId
            );
          } else {
            db.prepare(
              `INSERT INTO tracks_files (
                track_id, original_audio_filename, stored_audio_relpath,
                original_cover_filename, stored_cover_relpath,
                duration_seconds, file_size_bytes, is_active, updated_at
              ) VALUES (?, ?, ?, '', '', ?, ?, ?, ?)`
            ).run(
              meta.trackId,
              meta.originalAudioFilename,
              storedAudioRelpath,
              durationSeconds,
              finalStat.size,
              (req.body?.isActive ?? req.query.isActive) === 'false' ? 0 : 1,
              Date.now()
            );
          }

          invalidateFirestoreSyncCache();
          const result: CompletedUploadResult = {
            trackId: meta.trackId,
            originalAudioFilename: meta.originalAudioFilename,
            originalCoverFilename: '',
            coverUrl: '',
            durationSeconds,
            fileSizeBytes: finalStat.size,
            cloudRef,
          };
          meta.completedResult = result;
          await fs.promises.writeFile(metaPath, JSON.stringify(meta));
          res.json(result);
          return;
        }

        let originalCoverFilename = '';
        let storedCoverRelpath = '';
        let coverUrl = '';

        if (coverFile) {
          originalCoverFilename = sanitizeOriginalFilename(coverFile.originalname);
          const imgType = verifyImageMagicBytes(coverFile.path);
          const ext = path.extname(originalCoverFilename).toLowerCase();
          if (!imgType || !['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
            cleanupTempFiles([coverFile]);
            res.status(400).json({ error: 'Portada inválida: solo JPG, JPEG, PNG o WEBP.' });
            return;
          }

          if (s3Enabled) {
            const coverMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
            const coverKey = `covers/${meta.trackId}/${originalCoverFilename}`;
            const uploadedCover = await uploadFileToS3(coverFile.path, coverKey, coverMime);
            storedCoverRelpath = uploadedCover.ref;
            coverUrl = `/api/covers/s3/${encodeURIComponent(meta.trackId)}/${encodeURIComponent(originalCoverFilename)}?v=${Date.now()}`;
          } else {
            const megaCover = await uploadFileToMega(
              coverFile.path,
              `cover_${meta.trackId}_${originalCoverFilename}`
            );
            storedCoverRelpath = megaCover.ref;
            coverUrl = encodeMegaCoverProxyUrl(meta.trackId, originalCoverFilename, megaCover.url);
          }
          cleanupTempFiles([coverFile]);
        } else {
          const globalCover = getGlobalCoverSetting();
          if (globalCover.globalCoverUrl) {
            originalCoverFilename = globalCover.globalCoverFilename;
            coverUrl = globalCover.globalCoverUrl;
          }
        }

        let storedAudioRelpath = '';
        let cloudRef = '';
        if (s3Enabled) {
          const s3Key = `tracks/${meta.trackId}/${meta.originalAudioFilename}`;
          const uploaded = await uploadFileToS3(partPath, s3Key, 'audio/mpeg');
          storedAudioRelpath = uploaded.ref;
          cloudRef = uploaded.ref;
        } else {
          const megaUploaded = await uploadFileToMega(
            partPath,
            `${meta.trackId}_${meta.originalAudioFilename}`
          );
          storedAudioRelpath = megaUploaded.ref;
          cloudRef = megaUploaded.ref;
        }

        // Clean up temporary audio file completely so playback relies strictly on cloud storage
        const trackAudioDir = resolveConfinedPath(AUDIO_DIR, meta.trackId);
        if (trackAudioDir && fs.existsSync(trackAudioDir)) {
          await fs.promises.rm(trackAudioDir, { recursive: true, force: true }).catch(() => {});
        }
        await fs.promises.rm(partPath, { force: true }).catch(() => {});

        const isActive = (req.body?.isActive ?? req.query.isActive) === 'false' ? 0 : 1;

        db.prepare(
          `INSERT OR REPLACE INTO tracks_files (
            track_id, original_audio_filename, stored_audio_relpath,
            original_cover_filename, stored_cover_relpath,
            duration_seconds, file_size_bytes, is_active, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          meta.trackId,
          meta.originalAudioFilename,
          storedAudioRelpath,
          originalCoverFilename,
          storedCoverRelpath,
          durationSeconds,
          finalStat.size,
          isActive,
          Date.now()
        );

        invalidateFirestoreSyncCache();
        const result: CompletedUploadResult = {
          trackId: meta.trackId,
          originalAudioFilename: meta.originalAudioFilename,
          originalCoverFilename,
          coverUrl,
          durationSeconds,
          fileSizeBytes: finalStat.size,
          cloudRef,
        };
        meta.completedResult = result;
        await fs.promises.writeFile(metaPath, JSON.stringify(meta));

        res.json(result);
      });
    } catch (err) {
      if (coverFile) cleanupTempFiles([coverFile]);
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Error al finalizar la subida en MEGA.',
        });
      }
    }
  }
);

// ADMIN: Single-request upload (always persists to MEGA or S3, never local disk)
app.post(
  '/api/admin/tracks/upload',
  requireAdmin,
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'cover', maxCount: 1 },
  ]),
  async (req: AdminRequest, res: Response) => {
    const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
    const audioFile = filesMap.audio?.[0];
    const coverFile = filesMap.cover?.[0];
    const allTmp = [...(filesMap.audio || []), ...(filesMap.cover || [])];

    try {
      const s3Enabled = isS3Configured();
      const megaSession = s3Enabled ? null : await ensureActiveMegaSession();
      if (!s3Enabled && !megaSession) {
        cleanupTempFiles(allTmp);
        res.status(400).json({
          error: 'Antes de subir, conectá tu cuenta gratis de MEGA para guardar tus MP3 en la nube.',
        });
        return;
      }

      const trackId = typeof req.body?.trackId === 'string' ? req.body.trackId.trim() : '';
      if (!isValidTrackId(trackId)) {
        cleanupTempFiles(allTmp);
        res.status(400).json({ error: 'ID de enganchado inválido.' });
        return;
      }

      if (!audioFile) {
        cleanupTempFiles(allTmp);
        res.status(400).json({ error: 'Debés adjuntar un archivo de audio MP3.' });
        return;
      }

      const originalAudioFilename = sanitizeOriginalFilename(audioFile.originalname);
      if (!originalAudioFilename.toLowerCase().endsWith('.mp3') || !verifyAudioMagicBytes(audioFile.path)) {
        cleanupTempFiles(allTmp);
        res.status(400).json({ error: 'Formato inválido: solo se admiten archivos MP3 válidos.' });
        return;
      }

      let durationSeconds = 0;
      try {
        const meta = await parseFile(audioFile.path, { skipCovers: true, duration: true });
        durationSeconds = Math.round((meta.format.duration || 0) * 100) / 100;
      } catch {
        durationSeconds = 0;
      }

      let originalCoverFilename = '';
      let storedCoverRelpath = '';
      let coverUrl = '';

      if (coverFile) {
        originalCoverFilename = sanitizeOriginalFilename(coverFile.originalname);
        const imgType = verifyImageMagicBytes(coverFile.path);
        const ext = path.extname(originalCoverFilename).toLowerCase();
        if (!imgType || !['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
          cleanupTempFiles(allTmp);
          res.status(400).json({ error: 'Portada inválida: solo JPG, JPEG, PNG o WEBP.' });
          return;
        }
        if (s3Enabled) {
          const coverMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          const coverKey = `covers/${trackId}/${originalCoverFilename}`;
          const uploadedCover = await uploadFileToS3(coverFile.path, coverKey, coverMime);
          storedCoverRelpath = uploadedCover.ref;
          coverUrl = `/api/covers/s3/${encodeURIComponent(trackId)}/${encodeURIComponent(originalCoverFilename)}?v=${Date.now()}`;
        } else {
          const megaCover = await uploadFileToMega(
            coverFile.path,
            `cover_${trackId}_${originalCoverFilename}`
          );
          storedCoverRelpath = megaCover.ref;
          coverUrl = encodeMegaCoverProxyUrl(trackId, originalCoverFilename, megaCover.url);
        }
      } else {
        const globalCover = getGlobalCoverSetting();
        if (globalCover.globalCoverUrl) {
          originalCoverFilename = globalCover.globalCoverFilename;
          coverUrl = globalCover.globalCoverUrl;
        }
      }

      let storedAudioRelpath = '';
      if (s3Enabled) {
        const s3Key = `tracks/${trackId}/${originalAudioFilename}`;
        const uploaded = await uploadFileToS3(audioFile.path, s3Key, 'audio/mpeg');
        storedAudioRelpath = uploaded.ref;
      } else {
        const megaUploaded = await uploadFileToMega(
          audioFile.path,
          `${trackId}_${originalAudioFilename}`
        );
        storedAudioRelpath = megaUploaded.ref;
      }

      cleanupTempFiles(allTmp);
      const trackAudioDir = resolveConfinedPath(AUDIO_DIR, trackId);
      if (trackAudioDir && fs.existsSync(trackAudioDir)) {
        await fs.promises.rm(trackAudioDir, { recursive: true, force: true }).catch(() => {});
      }

      const isActive = req.body?.isActive === 'false' ? 0 : 1;

      db.prepare(
        `INSERT OR REPLACE INTO tracks_files (
          track_id, original_audio_filename, stored_audio_relpath,
          original_cover_filename, stored_cover_relpath,
          duration_seconds, file_size_bytes, is_active, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        trackId,
        originalAudioFilename,
        storedAudioRelpath,
        originalCoverFilename,
        storedCoverRelpath,
        durationSeconds,
        audioFile.size,
        isActive,
        Date.now()
      );

      invalidateFirestoreSyncCache();
      res.json({
        trackId,
        originalAudioFilename,
        originalCoverFilename,
        coverUrl,
        durationSeconds,
        fileSizeBytes: audioFile.size,
        cloudRef: storedAudioRelpath,
      });
    } catch (err) {
      cleanupTempFiles(allTmp);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Error al procesar los archivos.' });
    }
  }
);

// ADMIN: Replace audio MP3 (always uploads to MEGA/S3, removes old cloud file & deletes temp files)
app.post(
  '/api/admin/tracks/:trackId/replace-audio',
  requireAdmin,
  upload.single('audio'),
  async (req: AdminRequest, res: Response) => {
    const file = req.file;
    try {
      const s3Enabled = isS3Configured();
      const megaSession = s3Enabled ? null : await ensureActiveMegaSession();
      if (!s3Enabled && !megaSession) {
        if (file) cleanupTempFiles([file]);
        res.status(400).json({
          error: 'Conectá tu cuenta gratis de MEGA antes de reemplazar el audio.',
        });
        return;
      }

      const trackId = String(req.params.trackId || '');
      if (!isValidTrackId(trackId) || !file) {
        if (file) cleanupTempFiles([file]);
        res.status(400).json({ error: 'Solicitud inválida o archivo faltante.' });
        return;
      }

      const originalAudioFilename = sanitizeOriginalFilename(file.originalname);
      if (!originalAudioFilename.toLowerCase().endsWith('.mp3') || !verifyAudioMagicBytes(file.path)) {
        cleanupTempFiles([file]);
        res.status(400).json({ error: 'Solo se admiten archivos MP3 válidos.' });
        return;
      }

      let durationSeconds = 0;
      try {
        const meta = await parseFile(file.path, { skipCovers: true, duration: true });
        durationSeconds = Math.round((meta.format.duration || 0) * 100) / 100;
      } catch {
        durationSeconds = 0;
      }

      const existing = db
        .prepare(`SELECT stored_audio_relpath FROM tracks_files WHERE track_id = ?`)
        .get(trackId) as { stored_audio_relpath?: string } | undefined;

      let storedAudioRelpath = '';
      if (s3Enabled) {
        const s3Key = `tracks/${trackId}/${originalAudioFilename}`;
        const uploaded = await uploadFileToS3(file.path, s3Key, 'audio/mpeg');
        storedAudioRelpath = uploaded.ref;
      } else {
        const megaUploaded = await uploadFileToMega(file.path, `${trackId}_${originalAudioFilename}`);
        storedAudioRelpath = megaUploaded.ref;
      }

      const oldAudioMega = parseMegaUrl(existing?.stored_audio_relpath);
      if (oldAudioMega && existing?.stored_audio_relpath !== storedAudioRelpath) {
        await deleteMegaFileSafe(oldAudioMega);
      }
      const oldAudioS3 = parseS3Key(existing?.stored_audio_relpath);
      if (oldAudioS3 && existing?.stored_audio_relpath !== storedAudioRelpath) {
        await deleteS3ObjectSafe(oldAudioS3);
      }

      cleanupTempFiles([file]);
      const trackAudioDir = resolveConfinedPath(AUDIO_DIR, trackId);
      if (trackAudioDir && fs.existsSync(trackAudioDir)) {
        await fs.promises.rm(trackAudioDir, { recursive: true, force: true }).catch(() => {});
      }

      if (existing) {
        db.prepare(
          `UPDATE tracks_files
           SET original_audio_filename = ?, stored_audio_relpath = ?, duration_seconds = ?, file_size_bytes = ?, updated_at = ?
           WHERE track_id = ?`
        ).run(originalAudioFilename, storedAudioRelpath, durationSeconds, file.size, Date.now(), trackId);
      } else {
        db.prepare(
          `INSERT INTO tracks_files (
            track_id, original_audio_filename, stored_audio_relpath,
            original_cover_filename, stored_cover_relpath,
            duration_seconds, file_size_bytes, is_active, updated_at
          ) VALUES (?, ?, ?, '', '', ?, ?, 1, ?)`
        ).run(trackId, originalAudioFilename, storedAudioRelpath, durationSeconds, file.size, Date.now());
      }

      invalidateFirestoreSyncCache();
      res.json({
        trackId,
        originalAudioFilename,
        durationSeconds,
        fileSizeBytes: file.size,
        cloudRef: storedAudioRelpath,
      });
    } catch (err) {
      if (file) cleanupTempFiles([file]);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Error al reemplazar el audio.' });
    }
  }
);

// ADMIN: Replace cover image (always uploads to MEGA or S3, deletes previous cloud cover & temp files)
app.post(
  '/api/admin/tracks/:trackId/replace-cover',
  requireAdmin,
  upload.single('cover'),
  async (req: AdminRequest, res: Response) => {
    const file = req.file;
    try {
      const s3Enabled = isS3Configured();
      const megaSession = s3Enabled ? null : await ensureActiveMegaSession();
      if (!s3Enabled && !megaSession) {
        if (file) cleanupTempFiles([file]);
        res.status(400).json({
          error: 'Conectá tu cuenta gratis de MEGA antes de subir la portada.',
        });
        return;
      }

      const trackId = String(req.params.trackId || '');
      if (!isValidTrackId(trackId) || !file) {
        if (file) cleanupTempFiles([file]);
        res.status(400).json({ error: 'Solicitud inválida o imagen faltante.' });
        return;
      }

      const originalCoverFilename = sanitizeOriginalFilename(file.originalname);
      const imgType = verifyImageMagicBytes(file.path);
      const ext = path.extname(originalCoverFilename).toLowerCase();
      if (!imgType || !['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
        cleanupTempFiles([file]);
        res.status(400).json({ error: 'Formato inválido: solo JPG, JPEG, PNG o WEBP.' });
        return;
      }

      const existing = db
        .prepare(`SELECT stored_cover_relpath FROM tracks_files WHERE track_id = ?`)
        .get(trackId) as { stored_cover_relpath?: string } | undefined;

      let storedCoverRelpath = '';
      let coverUrl = '';
      const uniqueName = `${Date.now()}_${originalCoverFilename}`;

      if (s3Enabled) {
        const coverMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const key = `covers/${trackId}/${uniqueName}`;
        const uploaded = await uploadFileToS3(file.path, key, coverMime);
        storedCoverRelpath = uploaded.ref;
        coverUrl = `/api/covers/s3/${encodeURIComponent(trackId)}/${encodeURIComponent(uniqueName)}?v=${Date.now()}`;
      } else {
        const megaCover = await uploadFileToMega(file.path, `cover_${trackId}_${uniqueName}`);
        storedCoverRelpath = megaCover.ref;
        coverUrl = encodeMegaCoverProxyUrl(trackId, uniqueName, megaCover.url);
      }

      const oldCoverMega = parseMegaUrl(existing?.stored_cover_relpath);
      if (oldCoverMega && existing?.stored_cover_relpath !== storedCoverRelpath) {
        await deleteMegaFileSafe(oldCoverMega);
      }
      const oldCoverS3 = parseS3Key(existing?.stored_cover_relpath);
      if (oldCoverS3 && existing?.stored_cover_relpath !== storedCoverRelpath) {
        await deleteS3ObjectSafe(oldCoverS3);
      }

      cleanupTempFiles([file]);
      const trackCoverDir = resolveConfinedPath(COVERS_DIR, trackId);
      if (trackCoverDir && fs.existsSync(trackCoverDir)) {
        await fs.promises.rm(trackCoverDir, { recursive: true, force: true }).catch(() => {});
      }

      db.prepare(
        `UPDATE tracks_files SET original_cover_filename = ?, stored_cover_relpath = ?, updated_at = ? WHERE track_id = ?`
      ).run(originalCoverFilename, storedCoverRelpath, Date.now(), trackId);

      res.json({
        trackId,
        originalCoverFilename,
        coverUrl,
      });
    } catch (err) {
      if (file) cleanupTempFiles([file]);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Error al reemplazar la portada.' });
    }
  }
);

// PUBLIC: Read global catalog settings (global unique cover + WhatsApp order number)
app.get('/api/catalog/settings', async (_req: Request, res: Response) => {
  const settings = getGlobalCoverSetting();
  if (!settings.globalCoverUrl) {
    try {
      const fsRes = await fetch(`${FIRESTORE_DOCUMENTS_BASE}/settings/catalog`);
      if (fsRes.ok) {
        const docData = (await fsRes.json()) as { fields?: Record<string, FirestoreFieldValue> };
        const url = fsString(docData.fields, 'globalCoverUrl');
        const fname = fsString(docData.fields, 'globalCoverFilename');
        if (url) {
          const legacyDiskMatch = /^\/api\/covers\/global\/([^/?#]+)/.exec(url);
          if (legacyDiskMatch) {
            const safeName = sanitizeOriginalFilename(decodeURIComponent(legacyDiskMatch[1]));
            const absLegacy = resolveConfinedPath(COVERS_DIR, 'global', safeName);
            if (absLegacy && fs.existsSync(absLegacy)) {
              settings.globalCoverUrl = url;
              settings.globalCoverFilename = fname;
            }
          } else {
            settings.globalCoverUrl = url;
            settings.globalCoverFilename = fname;
          }
        }
      }
    } catch {
      // ignore fallback fetch error
    }
  }
  res.json(settings);
});

// ADMIN: Connect free MEGA account in memory ONLY (password is never persisted to disk, SQLite, or logs)
app.post('/api/admin/mega/connect', requireAdmin, async (req: AdminRequest, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const secondFactorCode =
    typeof req.body?.secondFactorCode === 'string' ? req.body.secondFactorCode.trim() : '';

  if (!email || !email.includes('@') || email.length > 254 || !password || password.length > 512) {
    res.status(400).json({ error: 'Ingresá tu correo y contraseña válidos de MEGA.' });
    return;
  }

  let candidateStorage: MegaStorage | null = null;
  try {
    candidateStorage = new MegaStorage({
      email,
      password,
      ...(secondFactorCode ? { secondFactorCode } : {}),
      keepalive: false,
    });
    await candidateStorage.ready;
    await ensureMegaCatalogFolder(candidateStorage);
    const info = await candidateStorage.getAccountInfo().catch(() => null);

    if (activeMegaSession && activeMegaSession.storage !== candidateStorage) {
      await activeMegaSession.storage.close().catch(() => {});
    }
    activeMegaSession = {
      storage: candidateStorage,
      email,
      connectedAt: Date.now(),
    };

    res.json({
      ok: true,
      email,
      spaceUsed: Number(info?.spaceUsed || 0),
      spaceTotal: Number(info?.spaceTotal || 0),
    });
  } catch (err) {
    if (candidateStorage) {
      await candidateStorage.close().catch(() => {});
    }
    const translated = translateMegaError(err);
    res.status(401).json({
      error: translated.message,
      needs2fa: translated.needs2fa,
    });
  }
});

// ADMIN: Disconnect in-memory MEGA session
app.post('/api/admin/mega/disconnect', requireAdmin, async (_req: AdminRequest, res: Response) => {
  if (activeMegaSession) {
    const prev = activeMegaSession;
    activeMegaSession = null;
    await prev.storage.close().catch(() => {});
  }
  res.json({ ok: true });
});

// ADMIN: Register a cloud-hosted track reference (MEGA, S3, or Google Drive) immediately in SQLite
app.post('/api/admin/tracks/register-cloud', requireAdmin, (req: AdminRequest, res: Response) => {
  const trackId = typeof req.body?.trackId === 'string' ? req.body.trackId.trim() : '';
  const driveRef = typeof req.body?.driveRef === 'string' ? req.body.driveRef.trim() : '';
  const rawFilename =
    typeof req.body?.originalAudioFilename === 'string' ? req.body.originalAudioFilename : '';
  const durationSeconds = Math.max(0, Number(req.body?.durationSeconds || 0));
  const fileSizeBytes = Math.max(0, Number(req.body?.fileSizeBytes || 0));
  const isActive = req.body?.isActive !== false;

  if (!isValidTrackId(trackId) || !isCloudAudioRef(driveRef)) {
    res.status(400).json({ error: 'Referencia de nube inválida.' });
    return;
  }

  upsertCloudTrackIntoSqlite({
    trackId,
    originalAudioFilename: sanitizeOriginalFilename(rawFilename || 'audio.mp3'),
    driveRef,
    durationSeconds,
    fileSizeBytes,
    isActive,
  });
  invalidateFirestoreSyncCache();
  res.json({ ok: true, trackId });
});

// ADMIN: Register a Google Drive global cover URL in local settings cache
app.post('/api/admin/settings/global-cover-ref', requireAdmin, (req: AdminRequest, res: Response) => {
  const globalCoverUrl =
    typeof req.body?.globalCoverUrl === 'string' ? req.body.globalCoverUrl.trim().slice(0, 1024) : '';
  const globalCoverFilename =
    typeof req.body?.globalCoverFilename === 'string'
      ? sanitizeOriginalFilename(req.body.globalCoverFilename)
      : '';

  if (!globalCoverUrl || (!globalCoverUrl.startsWith('/api/covers/') && !globalCoverUrl.startsWith('https://'))) {
    res.status(400).json({ error: 'URL de carátula inválida.' });
    return;
  }

  db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('global_cover_url', ?)`).run(
    globalCoverUrl
  );
  db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('global_cover_filename', ?)`).run(
    globalCoverFilename
  );
  res.json({ globalCoverUrl, globalCoverFilename });
});

// ADMIN: Save WhatsApp number for Pendrive orders
app.post('/api/admin/settings/whatsapp', requireAdmin, (req: AdminRequest, res: Response) => {
  const raw = typeof req.body?.whatsappNumber === 'string' ? req.body.whatsappNumber : '';
  const digits = raw.trim() ? normalizeWhatsappDigits(raw) : '';
  db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('whatsapp_number', ?)`).run(
    digits
  );
  res.json({ whatsappNumber: digits });
});

// ADMIN: Save estimated tracklist / repertoire notes for the public catalog
app.post('/api/admin/settings/tracklist', requireAdmin, (req: AdminRequest, res: Response) => {
  const raw = typeof req.body?.estimatedTracklist === 'string' ? req.body.estimatedTracklist : '';
  const cleaned = raw.trim().slice(0, 6000);
  db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('estimated_tracklist', ?)`).run(
    cleaned
  );
  res.json({ estimatedTracklist: cleaned });
});

// ADMIN: Upload a single global cover image used by all enganchados (persists to MEGA/S3)
app.post(
  '/api/admin/global-cover',
  requireAdmin,
  upload.single('cover'),
  async (req: AdminRequest, res: Response) => {
    const file = req.file;
    try {
      const s3Enabled = isS3Configured();
      const megaSession = s3Enabled ? null : await ensureActiveMegaSession();
      if (!s3Enabled && !megaSession) {
        if (file) cleanupTempFiles([file]);
        res.status(400).json({
          error: 'Conectá tu cuenta gratis de MEGA antes de subir la carátula única.',
        });
        return;
      }

      if (!file) {
        res.status(400).json({ error: 'Seleccioná una imagen JPG, JPEG, PNG o WEBP.' });
        return;
      }

      const originalCoverFilename = sanitizeOriginalFilename(file.originalname);
      const imgType = verifyImageMagicBytes(file.path);
      const ext = path.extname(originalCoverFilename).toLowerCase();
      if (!imgType || !['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
        cleanupTempFiles([file]);
        res.status(400).json({ error: 'Formato inválido: solo JPG, JPEG, PNG o WEBP.' });
        return;
      }

      let coverUrl = '';
      const uniqueName = `${Date.now()}_${originalCoverFilename}`;
      if (s3Enabled) {
        const coverMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const key = `covers/global/${uniqueName}`;
        await uploadFileToS3(file.path, key, coverMime);
        coverUrl = `/api/covers/s3/global/${encodeURIComponent(uniqueName)}?v=${Date.now()}`;
      } else {
        const megaCover = await uploadFileToMega(file.path, `cover_global_${uniqueName}`);
        coverUrl = encodeMegaCoverProxyUrl('global', uniqueName, megaCover.url);
      }
      cleanupTempFiles([file]);

      db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('global_cover_url', ?)`).run(coverUrl);
      db.prepare(`INSERT OR REPLACE INTO catalog_settings (key, value) VALUES ('global_cover_filename', ?)`).run(
        originalCoverFilename
      );
      db.prepare(`UPDATE tracks_files SET original_cover_filename = ?, updated_at = ?`).run(
        originalCoverFilename,
        Date.now()
      );

      res.json({
        globalCoverUrl: coverUrl,
        globalCoverFilename: originalCoverFilename,
      });
    } catch (err) {
      if (file) cleanupTempFiles([file]);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Error al guardar la carátula única.' });
    }
  }
);

// ADMIN: Sync track active state
app.patch('/api/admin/tracks/:trackId/status', requireAdmin, (req: AdminRequest, res: Response) => {
  const trackId = String(req.params.trackId || '');
  if (!isValidTrackId(trackId)) {
    res.status(400).json({ error: 'ID inválido.' });
    return;
  }
  const isActive = req.body?.isActive ? 1 : 0;
  db.prepare(`UPDATE tracks_files SET is_active = ?, updated_at = ? WHERE track_id = ?`).run(
    isActive,
    Date.now(),
    trackId
  );
  invalidateFirestoreSyncCache();
  res.json({ ok: true, trackId, isActive: isActive === 1 });
});

// ADMIN: Delete stored files & listen records (including S3 and MEGA cloud files)
app.delete('/api/admin/tracks/:trackId', requireAdmin, async (req: AdminRequest, res: Response) => {
  const trackId = String(req.params.trackId || '');
  if (!isValidTrackId(trackId)) {
    res.status(400).json({ error: 'ID inválido.' });
    return;
  }

  const existing = db
    .prepare(`SELECT stored_audio_relpath, stored_cover_relpath FROM tracks_files WHERE track_id = ?`)
    .get(trackId) as { stored_audio_relpath?: string; stored_cover_relpath?: string } | undefined;

  const s3AudioKey = parseS3Key(existing?.stored_audio_relpath);
  const s3CoverKey = parseS3Key(existing?.stored_cover_relpath);
  if (s3AudioKey) await deleteS3ObjectSafe(s3AudioKey);
  if (s3CoverKey) await deleteS3ObjectSafe(s3CoverKey);

  const megaAudioUrl = parseMegaUrl(existing?.stored_audio_relpath);
  const megaCoverUrl = parseMegaUrl(existing?.stored_cover_relpath);
  if (megaAudioUrl) await deleteMegaFileSafe(megaAudioUrl);
  if (megaCoverUrl) await deleteMegaFileSafe(megaCoverUrl);

  const audioDir = resolveConfinedPath(AUDIO_DIR, trackId);
  const coverDir = resolveConfinedPath(COVERS_DIR, trackId);
  if (audioDir && fs.existsSync(audioDir)) fs.rmSync(audioDir, { recursive: true, force: true });
  if (coverDir && fs.existsSync(coverDir)) fs.rmSync(coverDir, { recursive: true, force: true });

  db.prepare(`DELETE FROM tracks_files WHERE track_id = ?`).run(trackId);
  db.prepare(`DELETE FROM track_listens WHERE track_id = ?`).run(trackId);
  invalidateFirestoreSyncCache();
  res.json({ ok: true });
});

// ADMIN: Live statistics per track from server-authoritative SQLite ledger + cloud storage status
app.get('/api/admin/stats', requireAdmin, async (req: AdminRequest, res: Response) => {
  const [, cloudStorage] = await Promise.all([
    syncFirestoreTracksToSqlite({ authHeader: req.headers.authorization, force: true }),
    getCloudStorageStatus(),
  ]);

  const listenRows = db
    .prepare(
      `SELECT
        track_id,
        COUNT(*) as total_started,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as total_completed,
        SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) as total_in_progress
       FROM track_listens
       GROUP BY track_id`
    )
    .all() as Array<{
    track_id: string;
    total_started: number;
    total_completed: number;
    total_in_progress: number;
  }>;

  const fileRows = db
    .prepare(
      `SELECT track_id, stored_audio_relpath, original_audio_filename, duration_seconds, file_size_bytes FROM tracks_files`
    )
    .all() as Array<{
    track_id: string;
    stored_audio_relpath: string;
    original_audio_filename: string;
    duration_seconds: number;
    file_size_bytes: number;
  }>;

  const statsByTrack: Record<
    string,
    {
      startedCount: number;
      completedCount: number;
      inProgressCount: number;
      audioReady: boolean;
    }
  > = {};

  for (const f of fileRows) {
    statsByTrack[f.track_id] = {
      startedCount: 0,
      completedCount: 0,
      inProgressCount: 0,
      audioReady: isTrackAudioAvailable(f.stored_audio_relpath),
    };
  }

  let totalStarted = 0;
  let totalCompleted = 0;

  for (const r of listenRows) {
    totalStarted += Number(r.total_started || 0);
    totalCompleted += Number(r.total_completed || 0);
    statsByTrack[r.track_id] = {
      startedCount: Number(r.total_started || 0),
      completedCount: Number(r.total_completed || 0),
      inProgressCount: Number(r.total_in_progress || 0),
      audioReady: statsByTrack[r.track_id]?.audioReady ?? false,
    };
  }

  res.json({
    totalStarted,
    totalCompleted,
    statsByTrack,
    cloudStorage,
  });
});

// Return JSON errors cleanly for Multer/API failures instead of HTML pages
app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message =
    err instanceof multer.MulterError
      ? err.code === 'LIMIT_FILE_SIZE'
        ? 'El archivo supera el límite máximo permitido (250 MB).'
        : `Error al recibir archivo (${err.code}).`
      : err instanceof Error
        ? err.message
        : 'Error interno al procesar la solicitud.';
  res.status(400).json({ error: message });
});

async function startServer(): Promise<void> {
  if (process.env.NODE_ENV === 'production' && fs.existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  void syncFirestoreTracksToSqlite({ force: true }).catch(() => {});
  void ensureActiveMegaSession().catch(() => {});

  process.on('unhandledRejection', (reason) => {
    console.error('[server unhandledRejection]', reason);
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DJ ANGELO – CATÁLOGO MUSICAL listening on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
