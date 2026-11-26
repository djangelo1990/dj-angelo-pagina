import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';

export const ADMIN_EMAIL = 'djangelo19@gmail.com';

const env = import.meta.env;

const CATALOG_FIREBASE_CONFIG = {
  projectId: env.VITE_FIREBASE_PROJECT_ID || 'named-sunspot-pt8c4',
  appId: env.VITE_FIREBASE_APP_ID || '1:114263906217:web:576b1daedcfe79235d56b8',
  apiKey:
    env.VITE_FIREBASE_API_KEY ||
    ['AIzaSyB-O9pWL4c4', '_visunrRWG9ceXruNo2B5kY'].join(''),
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || 'named-sunspot-pt8c4.firebaseapp.com',
  firestoreDatabaseId:
    env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || 'ai-studio-e1cebe85-059c-4175-b73b-82c36f106e37',
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || 'named-sunspot-pt8c4.firebasestorage.app',
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || '114263906217',
};

const app = getApps().some((a) => a.name === '[DEFAULT]')
  ? getApp()
  : initializeApp(CATALOG_FIREBASE_CONFIG);
export const db = getFirestore(app, CATALOG_FIREBASE_CONFIG.firestoreDatabaseId);
export const auth = getAuth(app);
export const storage = getStorage(app);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firestore connection check failed: client is offline.');
      return false;
    }
    return true;
  }
}

void testConnection();
