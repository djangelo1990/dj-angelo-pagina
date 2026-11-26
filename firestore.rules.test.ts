/**
 * Security Rule Validation Specification for DJ ANGELO – CATÁLOGO MUSICAL
 * Documents and verifies the "Dirty Dozen" adversarial payloads against firestore.rules.
 */

export interface DirtyDozenCase {
  id: string;
  description: string;
  actor: 'anonymous' | 'nonAdminUser' | 'spoofedUnverifiedAdmin' | 'verifiedAdmin';
  operation: 'create' | 'update' | 'get' | 'list' | 'delete';
  path: string;
  payload?: Record<string, unknown>;
  expectedResult: 'PERMISSION_DENIED';
}

export const dirtyDozenCases: DirtyDozenCase[] = [
  {
    id: 'DD-01',
    description: 'Shadow field injection on track create',
    actor: 'verifiedAdmin',
    operation: 'create',
    path: 'tracks/track_001',
    payload: { id: 'track_001', isVerified: true, adminOverride: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-02',
    description: 'Missing required fields on track create',
    actor: 'verifiedAdmin',
    operation: 'create',
    path: 'tracks/track_002',
    payload: { id: 'track_002', title: 'Incomplete Track' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-03',
    description: 'Unauthenticated visitor attempting track create',
    actor: 'anonymous',
    operation: 'create',
    path: 'tracks/track_003',
    payload: { id: 'track_003', title: 'Unauthorized' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-04',
    description: 'Non-admin authenticated user attempting track create',
    actor: 'nonAdminUser',
    operation: 'create',
    path: 'tracks/track_004',
    payload: { id: 'track_004', title: 'Non-Admin Track' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-05',
    description: 'Email spoofing with email_verified=false',
    actor: 'spoofedUnverifiedAdmin',
    operation: 'create',
    path: 'tracks/track_005',
    payload: { id: 'track_005', title: 'Spoofed Admin' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-06',
    description: 'Path / ID poisoning with invalid characters',
    actor: 'verifiedAdmin',
    operation: 'create',
    path: 'tracks/invalid$id!with*badchars',
    payload: { id: 'invalid$id!with*badchars', title: 'Poisoned' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-07',
    description: 'Oversized title string exceeding 180 chars',
    actor: 'verifiedAdmin',
    operation: 'create',
    path: 'tracks/track_007',
    payload: { id: 'track_007', title: 'A'.repeat(200) },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-08',
    description: 'Invalid storageProvider enum injection',
    actor: 'verifiedAdmin',
    operation: 'create',
    path: 'tracks/track_008',
    payload: { id: 'track_008', storageProvider: 'public_s3' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-09',
    description: 'Client-forged createdAt timestamp on create',
    actor: 'verifiedAdmin',
    operation: 'create',
    path: 'tracks/track_009',
    payload: { id: 'track_009', createdAt: '2020-01-01T00:00:00Z' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-10',
    description: 'Mutating immutable ownerId or createdAt on update',
    actor: 'verifiedAdmin',
    operation: 'update',
    path: 'tracks/track_001',
    payload: { ownerId: 'someoneElseUid' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-11',
    description: 'Unauthenticated visitor reading inactive track',
    actor: 'anonymous',
    operation: 'get',
    path: 'tracks/inactive_track',
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-12',
    description: 'Privilege escalation attempt on /admins collection',
    actor: 'nonAdminUser',
    operation: 'create',
    path: 'admins/attacker_uid',
    payload: { uid: 'attacker_uid', email: 'attacker@evil.com', role: 'admin' },
    expectedResult: 'PERMISSION_DENIED',
  },
];
