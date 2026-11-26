export interface CatalogTrack {
  id: string;
  trackNumber: number;
  orderIndex: number;
  title: string;
  originalAudioFilename: string;
  originalCoverFilename: string;
  coverUrl: string;
  storageProvider: 'server' | 'firebase';
  firebaseAudioPath: string;
  durationSeconds: number;
  fileSizeBytes: number;
  isActive: boolean;
  ownerId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface VisitorTrackStatus {
  status: 'in_progress' | 'completed';
  accumulatedPlaySeconds: number;
  resumePositionSeconds: number;
}

export interface AdminTrackStat {
  startedCount: number;
  completedCount: number;
  inProgressCount: number;
  audioReady: boolean;
}

export interface CloudStorageStatus {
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
}

export interface AdminStatsResponse {
  totalStarted: number;
  totalCompleted: number;
  statsByTrack: Record<string, AdminTrackStat>;
  cloudStorage?: CloudStorageStatus;
}
