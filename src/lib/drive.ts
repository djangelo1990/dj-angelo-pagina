import { getApp, getApps, initializeApp } from 'firebase/app';
import { GoogleAuthProvider, getAuth, signInWithPopup, signOut } from 'firebase/auth';
import driveOAuthConfig from '../../firebase-applet-config.json';

export const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.file'] as const;
const DRIVE_FOLDER_NAME = 'DJ ANGELO - Catalogo MP3';
const DRIVE_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB (exact multiple of 256 KiB required by Drive Resumable API)

const driveApp = getApps().some((a) => a.name === 'google-drive-oauth')
  ? getApp('google-drive-oauth')
  : initializeApp(driveOAuthConfig, 'google-drive-oauth');

export const driveAuth = getAuth(driveApp);

// Strict in-memory cache ONLY (never persisted to localStorage or sessionStorage)
let cachedDriveAccessToken: string | null = null;
let cachedDriveEmail: string | null = null;
let cachedFolderId: string | null = null;

export function clearDriveToken(): void {
  cachedDriveAccessToken = null;
  cachedDriveEmail = null;
  cachedFolderId = null;
}

export function getCachedDriveToken(): string | null {
  return cachedDriveAccessToken;
}

export function getCachedDriveEmail(): string | null {
  return cachedDriveEmail;
}

export async function signOutDriveSession(): Promise<void> {
  clearDriveToken();
  try {
    await signOut(driveAuth);
  } catch {
    // ignore sign-out cleanup warning
  }
}

export const DRIVE_CONSENT_CONSOLE_URL =
  'https://console.cloud.google.com/apis/credentials/consent?project=gen-lang-client-0407470339';

export async function connectGoogleDrive(preferredEmail?: string): Promise<{
  accessToken: string;
  email: string;
}> {
  const provider = new GoogleAuthProvider();
  for (const scope of DRIVE_SCOPES) {
    provider.addScope(scope);
  }
  const params: Record<string, string> = {
    prompt: 'select_account consent',
  };
  const trimmedEmail = preferredEmail?.trim();
  if (trimmedEmail) {
    params.login_hint = trimmedEmail;
  }
  provider.setCustomParameters(params);

  let result;
  try {
    result = await signInWithPopup(driveAuth, provider);
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    const msg = err instanceof Error ? err.message : '';
    if (
      code.includes('popup-closed-by-user') ||
      code.includes('cancelled-popup-request') ||
      msg.includes('access_denied')
    ) {
      throw new Error(
        'Se cerró la ventana o Google bloqueó esa cuenta (Error 403: access_denied). Para usar otro Gmail como indiolopez1016@gmail.com, primero agregalo en "Usuarios de prueba" en Google Cloud Console (botón de ayuda abajo).'
      );
    }
    throw err;
  }

  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (!credential?.accessToken) {
    throw new Error('Google no devolvió el permiso de acceso a Google Drive. Intentá nuevamente.');
  }

  cachedDriveAccessToken = credential.accessToken;
  cachedDriveEmail = result.user.email || trimmedEmail || 'Cuenta de Google';
  cachedFolderId = null;

  return {
    accessToken: cachedDriveAccessToken,
    email: cachedDriveEmail,
  };
}

export interface DriveStorageQuota {
  limitBytes: number;
  usageBytes: number;
  freeBytes: number;
}

export async function getDriveStorageQuota(): Promise<DriveStorageQuota | null> {
  if (!cachedDriveAccessToken) return null;
  try {
    const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=storageQuota', {
      headers: { Authorization: `Bearer ${cachedDriveAccessToken}` },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      storageQuota?: { limit?: string; usage?: string };
    };
    const limitBytes = Number(json.storageQuota?.limit || 0);
    const usageBytes = Number(json.storageQuota?.usage || 0);
    if (!limitBytes || limitBytes <= 0) return null;
    return {
      limitBytes,
      usageBytes,
      freeBytes: Math.max(0, limitBytes - usageBytes),
    };
  } catch {
    return null;
  }
}

export function makeDriveAudioRef(fileId: string): string {
  return `gdrive:${fileId}`;
}

export function parseDriveFileId(ref: string | undefined | null): string | null {
  if (!ref || typeof ref !== 'string') return null;
  if (!ref.startsWith('gdrive:')) return null;
  const id = ref.slice('gdrive:'.length).trim();
  return /^[a-zA-Z0-9_\-]+$/.test(id) ? id : null;
}

async function ensureCatalogDriveFolder(accessToken: string): Promise<string> {
  if (cachedFolderId) return cachedFolderId;

  const query = `name='${DRIVE_FOLDER_NAME.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  if (searchRes.status === 401) {
    clearDriveToken();
    throw new Error('La sesión de Google Drive venció. Conectá Google Drive arriba para continuar.');
  }

  if (searchRes.ok) {
    const searchJson = (await searchRes.json()) as { files?: Array<{ id: string }> };
    if (searchJson.files && searchJson.files.length > 0) {
      cachedFolderId = searchJson.files[0].id;
      return cachedFolderId;
    }
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: DRIVE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });

  if (createRes.status === 401) {
    clearDriveToken();
    throw new Error('La sesión de Google Drive venció. Conectá Google Drive arriba para continuar.');
  }

  if (!createRes.ok) {
    const errText = await createRes.text().catch(() => '');
    throw new Error(`No se pudo crear la carpeta en Google Drive (${createRes.status}): ${errText.slice(0, 120)}`);
  }

  const created = (await createRes.json()) as { id: string };
  cachedFolderId = created.id;
  return cachedFolderId;
}

function uploadDriveChunkXhr(
  uploadUri: string,
  chunkBlob: Blob,
  start: number,
  endExclusive: number,
  totalSize: number,
  onChunkLoaded: (bytesInChunk: number) => void
): Promise<{ status: number; fileId?: string; size?: number; committedEnd?: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUri, true);
    xhr.timeout = 90000;
    xhr.setRequestHeader(
      'Content-Range',
      `bytes ${start}-${endExclusive - 1}/${totalSize}`
    );

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        onChunkLoaded(Math.min(chunkBlob.size, evt.loaded));
      }
    };

    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          const data = JSON.parse(xhr.responseText || '{}') as { id?: string; size?: string | number };
          resolve({
            status: xhr.status,
            fileId: data.id,
            size: data.size ? Number(data.size) : totalSize,
          });
        } catch {
          reject(new Error('Google Drive respondió un JSON inválido al finalizar el archivo.'));
        }
        return;
      }

      if (xhr.status === 308) {
        let committedEnd = endExclusive;
        const rangeHeader = xhr.getResponseHeader('Range');
        if (rangeHeader) {
          const match = /bytes=0-(\d+)/i.exec(rangeHeader);
          if (match) {
            committedEnd = Number(match[1]) + 1;
          }
        }
        resolve({ status: 308, committedEnd });
        return;
      }

      const err = new Error(`Error de Google Drive HTTP ${xhr.status}`) as Error & { status?: number };
      err.status = xhr.status;
      reject(err);
    };

    xhr.ontimeout = () => reject(new Error('Tiempo de espera agotado enviando fragmento a Google Drive.'));
    xhr.onerror = () => reject(new Error('Error de red al subir fragmento a Google Drive.'));
    xhr.send(chunkBlob);
  });
}

function queryDriveUploadStatus(
  uploadUri: string,
  totalSize: number
): Promise<{ completed?: { id: string; size: number }; nextOffset?: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUri, true);
    xhr.timeout = 20000;
    xhr.setRequestHeader('Content-Range', `bytes */${totalSize}`);
    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          const data = JSON.parse(xhr.responseText || '{}') as { id?: string; size?: string | number };
          if (data.id) {
            resolve({ completed: { id: data.id, size: Number(data.size || totalSize) } });
            return;
          }
        } catch {
          // ignore
        }
      }
      if (xhr.status === 308) {
        const rangeHeader = xhr.getResponseHeader('Range');
        if (rangeHeader) {
          const match = /bytes=0-(\d+)/i.exec(rangeHeader);
          if (match) {
            resolve({ nextOffset: Number(match[1]) + 1 });
            return;
          }
        }
        resolve({ nextOffset: 0 });
        return;
      }
      reject(new Error(`Estado HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('No se pudo verificar estado de subida en Drive.'));
    xhr.ontimeout = () => reject(new Error('Timeout consultando estado en Drive.'));
    xhr.send();
  });
}

async function grantPublicReaderPermission(fileId: string, accessToken: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          role: 'reader',
          type: 'anyone',
        }),
      }
    );

    if (res.ok) return;
    if (res.status === 401) {
      clearDriveToken();
      throw new Error('La sesión de Google Drive venció al habilitar el streaming.');
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    } else {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Se subió a Drive pero no se pudo habilitar la reproducción pública (${res.status}): ${errText.slice(0, 120)}`
      );
    }
  }
}

export async function getAudioDurationFromFile(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = document.createElement('audio');
    audio.preload = 'metadata';

    const finish = (seconds: number) => {
      audio.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 100) / 100 : 0);
    };

    const timer = window.setTimeout(() => finish(0), 6000);
    audio.onloadedmetadata = () => {
      window.clearTimeout(timer);
      finish(audio.duration || 0);
    };
    audio.onerror = () => {
      window.clearTimeout(timer);
      finish(0);
    };
    audio.src = url;
  });
}

export async function uploadFileToGoogleDrive(
  file: File,
  options: {
    mimeType: string;
    driveFilename?: string;
    onProgressBytes?: (loaded: number, total: number) => void;
  }
): Promise<{ fileId: string; filename: string; fileSizeBytes: number }> {
  const accessToken = cachedDriveAccessToken;
  if (!accessToken) {
    throw new Error('Conectá Google Drive antes de subir archivos a la nube.');
  }

  const folderId = await ensureCatalogDriveFolder(accessToken);
  const filename = options.driveFilename || file.name;
  const totalSize = file.size;

  const initRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': options.mimeType,
        'X-Upload-Content-Length': String(totalSize),
      },
      body: JSON.stringify({
        name: filename,
        parents: [folderId],
      }),
    }
  );

  if (initRes.status === 401) {
    clearDriveToken();
    throw new Error('La sesión de Google Drive venció. Conectá Google Drive arriba para continuar.');
  }

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    if (errText.toLowerCase().includes('storagequotaexceeded') || errText.toLowerCase().includes('quota')) {
      throw new Error(
        'Esta cuenta de Google Drive no tiene espacio suficiente. Tocá "Cambiar cuenta Google Drive" arriba y elegí otra de tus cuentas con espacio libre.'
      );
    }
    throw new Error(`No se pudo iniciar la subida a Google Drive (${initRes.status}): ${errText.slice(0, 140)}`);
  }

  const uploadUri = initRes.headers.get('Location');
  if (!uploadUri) {
    throw new Error('Google Drive no devolvió la URL de subida resumable.');
  }

  let offset = 0;
  let finalFileId = '';
  let finalSize = totalSize;

  while (offset < totalSize) {
    const end = Math.min(totalSize, offset + DRIVE_CHUNK_BYTES);
    const slice = file.slice(offset, end);

    let chunkOk = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        if (attempt > 0) {
          try {
            const st = await queryDriveUploadStatus(uploadUri, totalSize);
            if (st.completed) {
              finalFileId = st.completed.id;
              finalSize = st.completed.size;
              offset = totalSize;
              chunkOk = true;
              break;
            }
            if (typeof st.nextOffset === 'number' && st.nextOffset > offset) {
              offset = st.nextOffset;
              options.onProgressBytes?.(offset, totalSize);
              chunkOk = true;
              break;
            }
          } catch {
            // proceed with direct chunk retry
          }
        }

        const res = await uploadDriveChunkXhr(uploadUri, slice, offset, end, totalSize, (loaded) => {
          options.onProgressBytes?.(offset + loaded, totalSize);
        });

        if (res.status === 200 || res.status === 201) {
          finalFileId = res.fileId || '';
          finalSize = res.size || totalSize;
          offset = totalSize;
          options.onProgressBytes?.(totalSize, totalSize);
          chunkOk = true;
          break;
        }

        offset = typeof res.committedEnd === 'number' ? Math.max(offset, res.committedEnd) : end;
        options.onProgressBytes?.(offset, totalSize);
        chunkOk = true;
        break;
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 401) {
          clearDriveToken();
          throw new Error('La sesión de Google Drive venció. Reconectá Google Drive para reanudar.');
        }
        if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
          throw err;
        }
        if (attempt === 4) throw err;
        await new Promise((r) => setTimeout(r, Math.min(8000, 1200 * Math.pow(1.6, attempt))));
      }
    }

    if (!chunkOk) {
      throw new Error('No se pudo completar la transferencia hacia Google Drive.');
    }
  }

  if (!finalFileId) {
    throw new Error('Google Drive no confirmó el ID del archivo subido.');
  }

  await grantPublicReaderPermission(finalFileId, accessToken);

  return {
    fileId: finalFileId,
    filename,
    fileSizeBytes: finalSize,
  };
}

export async function deleteDriveFileIfConnected(fileId: string): Promise<boolean> {
  if (!cachedDriveAccessToken || !fileId) return false;
  try {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${cachedDriveAccessToken}` },
      }
    );
    if (res.status === 401) {
      clearDriveToken();
      return false;
    }
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}
