const VISITOR_TOKEN_KEY = 'dj_angelo_vt';

// Unique per browser tab (kept solely in JS memory so duplicated tabs generate fresh IDs)
export const TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab_${Math.random().toString(36).slice(2)}_${Date.now()}`;

let cachedFingerprint: string | null = null;

async function sha256Hex(input: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const bytes = new TextEncoder().encode(input);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash << 5) - hash + input.charCodeAt(i);
    hash |= 0;
  }
  return `fb_${Math.abs(hash).toString(16)}`;
}

export async function getVisitorFingerprint(): Promise<string> {
  if (cachedFingerprint) return cachedFingerprint;

  let canvasSignal = '';
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 180;
    canvas.height = 32;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.textBaseline = 'top';
      ctx.font = '14px sans-serif';
      ctx.fillStyle = '#E11D2E';
      ctx.fillRect(2, 2, 40, 12);
      ctx.fillStyle = '#FAFAFA';
      ctx.fillText('dj-angelo-tuc', 6, 6);
      canvasSignal = canvas.toDataURL().slice(-48);
    }
  } catch {
    canvasSignal = 'nocanvas';
  }

  const rawSignals = [
    navigator.language || '',
    navigator.platform || '',
    String(navigator.hardwareConcurrency || 0),
    String(screen.width),
    String(screen.height),
    String(screen.colorDepth),
    Intl.DateTimeFormat().resolvedOptions().timeZone || '',
    canvasSignal,
  ].join('|');

  cachedFingerprint = await sha256Hex(rawSignals);
  return cachedFingerprint;
}

export function saveVisitorToken(token: string): void {
  if (!token) return;
  try {
    localStorage.setItem(VISITOR_TOKEN_KEY, token);
  } catch {
    // ignore storage quota errors
  }
  try {
    const req = indexedDB.open('dj_angelo_store', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('meta');
    };
    req.onsuccess = () => {
      try {
        const tx = req.result.transaction('meta', 'readwrite');
        tx.objectStore('meta').put(token, VISITOR_TOKEN_KEY);
      } catch {
        // ignore
      }
    };
  } catch {
    // ignore
  }
}

export async function loadVisitorToken(): Promise<string> {
  try {
    const ls = localStorage.getItem(VISITOR_TOKEN_KEY);
    if (ls) return ls;
  } catch {
    // ignore
  }
  try {
    return await new Promise<string>((resolve) => {
      const req = indexedDB.open('dj_angelo_store', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta');
      };
      req.onsuccess = () => {
        try {
          const tx = req.result.transaction('meta', 'readonly');
          const getReq = tx.objectStore('meta').get(VISITOR_TOKEN_KEY);
          getReq.onsuccess = () => resolve(typeof getReq.result === 'string' ? getReq.result : '');
          getReq.onerror = () => resolve('');
        } catch {
          resolve('');
        }
      };
      req.onerror = () => resolve('');
    });
  } catch {
    return '';
  }
}

export async function visitorFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const [fp, vt] = await Promise.all([getVisitorFingerprint(), loadVisitorToken()]);
  const headers = new Headers(init.headers || {});
  headers.set('X-Visitor-FP', fp);
  if (vt) headers.set('X-Visitor-Token', vt);

  return fetch(input, {
    ...init,
    headers,
    credentials: 'include',
  });
}
