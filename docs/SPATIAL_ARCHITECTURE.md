# KTV Online — Persistent Multiplayer Spatial & Realtime Architecture (S4.2–S4.3)

**Document:** Persistent Multiplayer Spatial & Realtime Synchronization Specification  
**Scope:** S4.2 Backend Spatial Domain & S4.3 Socket.IO Realtime Synchronization  
**Status:** Backend Domain & Socket.IO Realtime Verified (Frontend S4.4 Pending)

---

## 1. Domain Overview & Independence Boundaries

The Persistent Multiplayer Spatial System provides server-authoritative 2.5D avatar positioning, BFS grid movement validation, persistent seat ownership, and version-fenced Socket.IO synchronization across open KTV rooms.

### Strict Subsystem Independence
- **Room Membership Gate:** All spatial reads and mutations require an open room (`Room.status !== 'closed'`) and an active, non-kicked `RoomMembership` (`status === 'active' && kickedAt === null`).
- **LiveKit Voice Independence:** Spatial snapshots, movement, and seating operate **independently** of LiveKit voice participation. Members who have not joined voice or who disconnect from LiveKit retain their spatial state and seats.
- **Mic Ownership & Karaoke Independence:** Floor movement (`lounge_s1_12x12`) excludes the restricted stage region (`col 4..7, row 1..3`) and does not mutate `MicOwnership` or Karaoke playback/queue state.

---

## 2. Canonical Room Layout & Persistence Model (S4.2)

- **Canonical Layout (`lounge_s1_12x12`):** Defined in `packages/contracts/src/spatial-layout.ts` (`12 × 12` logical grid, `64 × 32` isometric tiles, 18 deterministic spawn tiles in `col 2..7, row 9..11`, and 7 designated seats at `elevation: 6` with adjacent walkable `entryTile` coordinates at `elevation: 0`). Screen pixel coordinates are never persisted.
- **`RoomSpatialState` (`room_spatial_states`):** Per-room coordinator document storing `{ roomId, layoutId, spatialVersion }`. Incremented inside the same MongoDB multi-document ACID transaction as every spatial state mutation.
- **`RoomMemberSpatialState` (`room_member_spatial_states`):** Per-member document storing `{ roomId, userId, position, direction, posture, seatId, memberVersion, lastClientSeq, lastCorrelationId, lastCommandSnapshot }`.
  - Unique compound index `{ roomId: 1, userId: 1 }` prevents duplicate member spatial records.
  - Partial unique index `{ roomId: 1, seatId: 1 }` (`partialFilterExpression: { seatId: { $type: 'string' } }`) enforces single-occupant seat ownership at the storage engine level while permitting arbitrary standing members (`seatId: null`).
- **DTO Sanitization:** `toRoomMemberSpatialStateDto()` strips internal persistence and replay-cache fields (`_id`, `__v`, `lastCorrelationId`, `lastCommandSnapshot`) from all REST and Socket.IO payloads.

---

## 3. Spatial Socket.IO Event Catalog (S4.3)

All command and event payloads are validated with shared Zod schemas in `packages/contracts/src/spatial.ts` and registered in `SOCKET_EVENTS` (`packages/contracts/src/realtime.ts`).

### 3.1 Client → Server Commands

| Constant | Event Name | Schema | Rate Limited | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `SPATIAL_STATE_REQUEST` | `spatial:state:request` | `SpatialStateRequestCommandSchema` | No | Request authoritative `spatial:state:snapshot` for recovery/resync |
| `SPATIAL_MOVE` | `spatial:move` | `SpatialMoveSocketCommandSchema` | Yes | Validate BFS walk path (auto-vacating seat if seated) and persist destination |
| `SPATIAL_SEAT_OCCUPY` | `spatial:seat:occupy` | `SpatialSeatOccupySocketCommandSchema` | Yes | Atomically claim or swap into `seatId` |
| `SPATIAL_SEAT_VACATE` | `spatial:seat:vacate` | `SpatialSeatVacateSocketCommandSchema` | Yes | Vacate current seat onto `seat.entryTile` |

*(Legacy alias `spatial:move:request` routes to the `spatial:move` handler for backward compatibility.)*

### 3.2 Server → Client Events

| Constant | Event Name | Target | Schema | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `SPATIAL_STATE_SNAPSHOT` | `spatial:state:snapshot` | Requesting `socket` | `SpatialStateSnapshotEventSchema` | Full room spatial state (`spatialVersion`, active `avatars`, derived `seats`, `serverTimestamp`) |
| `SPATIAL_MEMBER_MOVED` | `spatial:member:moved` | `room:<roomId>` | `SpatialMemberMovedEventSchema` | Committed BFS movement transition (`from`, `to`, `path`, `startedAt`, `durationMs`, `vacatedSeatId`, `memberState`, `spatialVersion`, `memberVersion`) |
| `SPATIAL_MEMBER_SEATED` | `spatial:member:seated` | `room:<roomId>` | `SpatialMemberSeatedEventSchema` | Committed seat occupation or atomic seat swap (`seatId`, `previousSeatId`, `memberState`, `spatialVersion`, `memberVersion`) |
| `SPATIAL_MEMBER_STOOD` | `spatial:member:stood` | `room:<roomId>` | `SpatialMemberStoodEventSchema` | Committed seat vacation (`previousSeatId`, `memberState`, `spatialVersion`, `memberVersion`) |
| `SPATIAL_MEMBER_DEPARTED` | `spatial:member:departed` | `room:<roomId>` | `SpatialMemberDepartedEventSchema` | Member spatial removal + seat release on explicit `left` or `kicked` |
| `SPATIAL_ROOM_CLOSED` | `spatial:room:closed` | `room:<roomId>` | `SpatialRoomClosedEventSchema` | Final room spatial teardown notification (`finalSpatialVersion`, `reason: 'room_closed'`) |
| `SPATIAL_SYNC_REQUIRED` | `spatial:sync:required` | `room:<roomId>` | `SpatialSyncRequiredEventSchema` | Advises clients to emit `spatial:state:request` after a version gap or post-commit broadcast error |
| `SPATIAL_COMMAND_REJECTED` | `spatial:command:rejected` | Requesting `socket` | `SpatialCommandRejectedEventSchema` | Structured rejection (`code`, `message`, optional `latestMemberVersion` / `latestLastClientSeq` / `latestSpatialVersion`, `syncRequired`) |

---

## 4. Authorization & Abuse Protection Rules

1. **Authenticated Identity Binding:** Handshake JWT middleware populates `socket.data.user`. Every spatial handler derives the acting `userId` strictly from `socket.data.user.id`. Inbound client schemas use `.strict()` and disallow `userId`; any raw payload supplying a mismatched `userId` or `targetUserId` is immediately rejected with `FORBIDDEN_ACTOR_MISMATCH`.
2. **Socket Channel & Active Membership Enforcement:**
   - Mutation commands (`spatial:move`, `spatial:seat:occupy`, `spatial:seat:vacate`) require the socket to have joined `room:<roomId>` (`FORBIDDEN_NOT_IN_ROOM` otherwise) **and** verify inside the MongoDB transaction that the room is open (`ROOM_CLOSED`) and the user holds an active, non-kicked `RoomMembership` (`FORBIDDEN_NOT_MEMBER`).
   - `spatial:state:request` verifies open room + active, non-kicked membership before returning `SPATIAL_STATE_SNAPSHOT`.
3. **Per-User Command Rate Limiting (`SpatialCommandLimiter`):**
   - Token-bucket limiter keyed by `${roomId}:${userId}` (default burst: `10` mutation commands per `4000ms` window, ~2.5 commands/sec sustained) rejects spam bursts with `RATE_LIMIT_EXCEEDED` before hitting MongoDB transactions.
   - `spatial:state:request` is exempt so clients can always recover state.
4. **Error Sanitization:** `SpatialDomainError` instances map to typed `SpatialErrorCode` values in both `SPATIAL_COMMAND_REJECTED` and `SocketAckResponse`. Unexpected exceptions log server-side and emit generic `INTERNAL_ERROR` without stack traces or raw MongoDB details.

---

## 5. Snapshot & Reconnect Recovery Protocol

1. **Automatic Join Hydration:** During `room:join` (`apps/api/src/realtime/room.events.ts`), active room members and hosts automatically receive `SPATIAL_STATE_SNAPSHOT` after lazy spatial state initialization (`ensureActiveMembersInitialized`) and transactional snapshot assembly (`getAuthoritativeSnapshot`). Public non-member viewers are skipped.
2. **Explicit Snapshot Recovery (`spatial:state:request` & `GET /api/v1/rooms/:roomId/spatial`):** Clients can request an authoritative snapshot at any time (after reconnect, reload, `SPATIAL_SYNC_REQUIRED`, or `STALE_CLIENT_SEQUENCE` / `STALE_MEMBER_VERSION` rejection).
3. **Snapshot Consistency Guarantees:**
   - Assembled inside a MongoDB transaction reading `RoomSpatialState`, active `RoomMembership` documents (`status: 'active', kickedAt: null`), and `RoomMemberSpatialState` documents together.
   - Departed or kicked users are excluded from `avatars`, and `seats[].occupiedBy` is derived solely from active seated members.

---

## 6. Per-Room Version Ordering & Publication Failure Recovery

### 6.1 Post-Commit Publication Boundary
`SpatialService` executes every mutation inside `runInTransaction(session)` and returns only **after** the transaction commits. If validation fails or a transaction aborts (e.g., `SEAT_ALREADY_OCCUPIED`, `TILE_NOT_WALKABLE`, `STALE_CLIENT_SEQUENCE`), zero room broadcasts are emitted.

### 6.2 `SpatialPublicationCoordinator` (`spatial-publication.coordinator.ts`)
Within a single API Node.js process, `SpatialPublicationCoordinator` maintains a per-room promise chain (`queueByRoom`) and monotonic version watermark (`lastPublishedVersionByRoom`):

1. **Stale Suppression:** If concurrent handlers finish out of commit order (e.g., `spatialVersion = 22` reaches publication before `spatialVersion = 21`), `22` is published first (`lastPublishedVersion = 22`), and when `21` arrives (`21 <= 22`), it is suppressed so an older version never overwrites newer state on the wire.
2. **Version Gap Detection (`VERSION_GAP_DETECTED`):** When `prevVersion > 0` and an incoming event has `spatialVersion > prevVersion + 1` (for example, `22` arrives while `lastPublishedVersion === 20`), the coordinator publishes `22` **and** emits `SPATIAL_SYNC_REQUIRED` (`expectedSpatialVersion: 21, observedSpatialVersion: 22, latestSpatialVersion: 22`) to `room:<roomId>` so clients fetch `SPATIAL_STATE_SNAPSHOT` to pick up any skipped intermediate member mutation.
3. **Post-Commit Publication Failure Isolation (`PUBLICATION_FAILURE_RECOVERY`):** If `io.to(channel).emit(...)` throws after DB commit:
   - The committed MongoDB state is preserved and the caller still receives its committed `SocketAckResponse`.
   - `lastPublishedVersion` is **not** advanced, ensuring subsequent mutations also detect the gap.
   - A best-effort `SPATIAL_SYNC_REQUIRED` (`reason: 'PUBLICATION_FAILURE_RECOVERY'`) is emitted to `room:<roomId>`.

---

## 7. Multi-Tab & Duplicate Command Sequencing Rules

- **`clientSeq` (Per-Member Monotonic Sequence):** Commands with `clientSeq <= lastClientSeq` (with a new `correlationId`) are rejected with `STALE_CLIENT_SEQUENCE` (`syncRequired: true`), returning `{ latestMemberVersion, latestLastClientSeq, latestSpatialVersion }` in `SPATIAL_COMMAND_REJECTED` so multi-tab or reconnecting clients can reconcile immediately.
- **`expectedMemberVersion` (Optimistic Concurrency):** When supplied, mismatches reject with `STALE_MEMBER_VERSION` (`syncRequired: true`) and reconciliation metadata.
- **`correlationId` Idempotent Replay & Payload Fingerprinting:**
  - `lastCommandSnapshot` stores a deterministic `payloadFingerprint` (`move:<col>,<row>`, `occupy_seat:<seatId>`, `vacate_seat:<seatId?>`).
  - Retrying the **same** command payload with the **same** `correlationId` returns the cached committed result idempotently without re-mutating MongoDB or emitting duplicate broadcasts.
  - Reusing the **same** `correlationId` with a **different** command or target coordinate/seat is rejected with `CORRELATION_ID_CONFLICT` (`409`).

---

## 8. Lifecycle Realtime Events & Non-Destructive Transitions

| Lifecycle Transition | Persistence Effect | Realtime Spatial Broadcast |
| :--- | :--- | :--- |
| **Explicit Leave (`RoomService.leaveRoom`)** | Deletes `RoomMemberSpatialState`, frees seat, increments `spatialVersion` | `SPATIAL_MEMBER_DEPARTED` (`reason: 'left'`, emitted once) |
| **Host/Moderator Kick (`kickMember` / `evictKickedMember`)** | Deletes `RoomMemberSpatialState`, frees seat, increments `spatialVersion` | `SPATIAL_MEMBER_DEPARTED` (`reason: 'kicked'`, emitted once via atomic `removed` guard) |
| **Room Close (`closeRoom` / `broadcastRoomClosed`)** | Deletes all room `RoomMemberSpatialState` + `RoomSpatialState` docs; clears in-memory trackers | `SPATIAL_ROOM_CLOSED` (`reason: 'room_closed'`, emitted once via atomic `closed` guard) |
| **Temporary Socket.IO Disconnect** | **Preserved** (position, posture, and `seatId` remain intact) | **None** (`SPATIAL_MEMBER_DEPARTED` is never emitted) |
| **LiveKit Voice Disconnect** | **Preserved** | **None** |
| **Host Transfer (`transferHost`)** | **Preserved** | **None** |

---

## 9. Known Limitations & Deferred Scope

1. **Single-Node In-Memory Publication Ordering (No Outbox / No Redis Yet):** `SpatialPublicationCoordinator` and `SpatialCommandLimiter` operate in process memory for a single backend instance. Unlike `RoomStateOutbox`, spatial events do not yet use a durable MongoDB outbox or Redis pub/sub adapter: if the Node.js process crashes in the narrow window after MongoDB transaction commit and before Socket.IO emission, clients recover full authoritative state upon reconnecting (`room:join` -> `SPATIAL_STATE_SNAPSHOT`) or via `spatial:state:request`. Horizontal multi-instance Socket.IO scaling via Redis is deferred.
2. **Frontend S4.4 Pending:** Frontend Zustand spatial store hydration, click-to-move / seat interaction commands, client path interpolation, and `RoomScene` / S3.5.3 `StagePresentation` scene wiring remain scoped to S4.4+.
