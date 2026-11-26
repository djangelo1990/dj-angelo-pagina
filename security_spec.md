# Security Specification — DJ ANGELO Catálogo Musical

## 1. Data Invariants
1. **Track Identity & Ownership**: Every track document in `/tracks/{trackId}` must have a valid `id` matching `^[a-zA-Z0-9_\-]+$`, an `ownerId` matching `request.auth.uid`, and valid `createdAt` / `updatedAt` matching `request.time`.
2. **Admin Exclusivity**: Only verified admins (`djangelo19@gmail.com` with `email_verified == true` or a document in `/admins/{uid}`) may create, update, delete, or list inactive tracks.
3. **Public Read Isolation**: Unauthenticated visitors can only `get` or `list` tracks where `resource.data.isActive == true`. Draft/disabled tracks (`isActive == false`) are strictly hidden from public queries and direct document gets.
4. **No Self-Assigned Admin Roles**: No client may write to `/admins/{adminId}` to escalate privileges.
5. **No Permanent Audio URLs in Firestore**: Audio files are stored privately and streamed solely via server-authorized single-listen tokens.

## 2. Dirty Dozen Adversarial Payloads
1. **Shadow Field Injection on Track Create**: `{ ...validTrack, isVerified: true, adminOverride: true }` -> `PERMISSION_DENIED` (blocked by `keys().hasOnly(...)`).
2. **Missing Required Field on Track Create**: `{ id: "t1", title: "Test" }` -> `PERMISSION_DENIED` (blocked by `keys().hasAll(...)`).
3. **Unauthenticated Track Create**: Anonymous/unauthenticated `setDoc(/tracks/t1, validTrack)` -> `PERMISSION_DENIED`.
4. **Non-Admin Authenticated Track Create**: Authenticated user `attacker@gmail.com` attempting `setDoc(/tracks/t1, validTrack)` -> `PERMISSION_DENIED`.
5. **Unverified Admin Email Spoof**: User with `email: "djangelo19@gmail.com"` and `email_verified: false` -> `PERMISSION_DENIED`.
6. **Document ID Poisoning (Oversized/Regex Bypass)**: `setDoc(/tracks/../../etc/passwd, ...)` or 500-char ID -> `PERMISSION_DENIED` (blocked by `isValidId`).
7. **Title String Exhaustion**: `title` > 180 chars -> `PERMISSION_DENIED`.
8. **Invalid Storage Provider Enum**: `storageProvider: "public_s3"` -> `PERMISSION_DENIED`.
9. **Timestamp Forgery on Create**: `createdAt` set to past date instead of `request.time` -> `PERMISSION_DENIED`.
10. **Immutable Field Tampering on Update**: Modifying `createdAt` or `ownerId` on track update -> `PERMISSION_DENIED`.
11. **Public Read of Inactive Track**: Unauthenticated `getDoc(/tracks/inactiveTrack)` where `isActive == false` -> `PERMISSION_DENIED`.
12. **Self-Admin Escalation**: Authenticated non-admin writing `/admins/{uid}` with `role: "admin"` -> `PERMISSION_DENIED`.
