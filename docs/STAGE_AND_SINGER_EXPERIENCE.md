# KTVOnline — Stage, Virtual Microphone Ownership & Official Singer Architecture

**Product Principle**: *"Every song is a performance. Every singer gets their moment."*  
**Sprint**: 3.1 + S3 Final Audit (Virtual Microphone Ownership & Official Singer 2.5D Stage)  
**Status**: `PARTIALLY INTEGRATED — S3.1–S3.4 & S3.5.1–S3.5.2 VERIFIED; S3.5.3 SCENE WIRING PENDING`

---

## 1. Overview & Experience Goals

The Stage & Singer Experience evolves KTVOnline from a functional virtual karaoke player into a live performance atmosphere.
Participants in the room instantly understand:
1. **Who is singing right now?**
   - The Stage Spotlight prominently features the current performer's avatar, display name, and live voice indicator.
2. **Which song is being performed?**
   - High-contrast, glowing song titles and synchronized lyrics anchor the main stage.
3. **Who is singing next?**
   - The "Up Next" teaser displays the upcoming performer and track, counting down to their turn.
4. **When will the next singer take over?**
   - Natural progression with clear handoff animations when tracks complete, skip, or transition.
5. **How can I join the singing queue?**
   - Prominent "Add Song" calls-to-action on the stage, sidebar queue, and mobile bottom bar, with instant position feedback (e.g., "Will be #3 in queue").
6. **What happens when the current singer finishes, skips, or leaves?**
   - Server-authoritative transitions automatically clean up queue items, advance playback to the next active member, or return gracefully to an inviting idle lounge stage.

---

## 2. Singer Role & Domain Taxonomy

To avoid confusion between who paid for / selected a track versus who is actually performing it, the system explicitly distinguishes four performer concepts:

```mermaid
flowchart LR
    subgraph Identities ["Performer Taxonomy"]
        Requester["1. Song Requester\n(item.requestedBy)\nWho queued the song"]
        Singer["2. Assigned Singer\n(item.singer)\nWho is designated to sing"]
        CurrentPerformer["3. Current Performer\nActive track lead vocal\non the stage"]
        NextPerformer["4. Next Performer\nEarliest queued member\nwaiting in line"]
    end
    Requester -->|Default assignment| Singer
    Singer -->|Stage Claimed| CurrentPerformer
    Singer -->|In Queue| NextPerformer
```

1. **Song Requester** (`item.requestedBy`):
   - The room member who found the song in the catalog and submitted it to the queue.
   - Retains permission to remove or cancel their queued track.
2. **Assigned Singer** (`item.singer`):
   - The room member designated to perform the song.
   - Defaults automatically to the `requestedBy` user when not explicitly assigned to a duet partner or another lounge member.
3. **Current Performer**:
   - The assigned singer of the currently playing track (`playback.currentItem.singer || playback.currentItem.requestedBy`).
   - Spotlighted on the main stage screen with microphone status and live audio wave.
4. **Next Performer**:
   - The assigned singer of the earliest upcoming item in queue (`nextUpItem.singer || nextUpItem.requestedBy`).
   - Receives the "You are Up Next!" alert when their moment approaches.

> [!IMPORTANT]
> **Karaoke Performer vs. S3 Official Room Singer**: Sections 2–6 describe the **Karaoke Engine** track-level performer roles (`requestedBy`, `singer`, `Current Performer`, `Next Performer`). Beginning in **Sprint S3**, room-level **Official Singer Ownership** (`MicOwnership.currentSingerId`) is an independent, backend-authoritative domain documented in Sections 7–11 below. Holding Virtual Microphone Ownership does **not** automatically alter the Karaoke song queue performer, and being the assigned singer of a Karaoke queue track does **not** grant Virtual Microphone Ownership.

---

## 3. Singer Performance Lifecycle

The performer moves through five deterministic states:

```mermaid
stateDiagram-v2
    [*] --> Idle: Queue empty / Room open
    Idle --> Preparing: Song queued / Stage activating
    Preparing --> Singing: Authoritative audio starts
    Singing --> Paused: Host or singer pauses
    Paused --> Singing: Playback resumed
    Singing --> Handoff: Track naturally completes or skipped
    Singing --> Departed: Singer departs / kicked
    Departed --> Handoff: Immediate track advance
    Handoff --> Preparing: Next queued track exists
    Handoff --> Idle: No more queued tracks
```

### State Definitions

| State | Playback / Queue Status | UI Representation | Microphone / Audio State |
| :--- | :--- | :--- | :--- |
| **Idle** | `status === 'idle'` | Empty stage banner: "Stage is open! Pick a song to take the spotlight." | Voice room active; mic muted or open chat |
| **Preparing** | `status === 'loading' \|\| status === 'buffering'` | Cyan spinner badge: "Preparing backing audio..." | Audio decoding; LiveKit ready |
| **Singing** | `status === 'playing'` | Glowing spotlight card, "Lead Vocal" badge, live soundwave | LiveKit `isSpeaking` triggers green live wave pulse |
| **Paused** | `status === 'paused'` | Amber pause banner: "Performance is paused. Resume when ready." | Audio element paused at anchor position |
| **Handoff** | Server transition tick | Smooth cross-fade to upcoming performer teaser | Authoritative timer triggers next track |

---

## 4. Voice Activity & LiveKit Integration

### The LiveKit Authoritative Principle
- **Authoritative Speaking**: Voice activity is derived strictly from LiveKit's `participant.isSpeaking` event or property.
- **Microphone Unmuted $\neq$ Speaking**: An unmuted microphone is NOT marked as speaking. This prevents phantom voice ripples when room background noise is present.
- **Backing Track Isolation**: The karaoke instrumental audio is played exclusively via browser `HTMLAudioElement` synchronizing with the server clock. It NEVER routes through the LiveKit voice publisher. This prevents acoustic distortion, echo cancellation suppression, and bandwidth saturation.

---

## 5. Audience Experience & Stage Reactions

To foster a communal lounge environment without creating unnecessary server load or database collections:
- **Audience Views**:
  - Clear label showing who is performing and who queued the track.
  - Dedicated "Up Next" preview showing the next artist in line.
- **Stage Cheer & Emoji Reactions**:
  - Interactive reaction bar featuring 👏, 🔥, ❤️, 🎉, and 🎤.
  - Clicking any cheer button generates floating, GPU-accelerated animated particles that gently drift upwards over the stage and dissolve (`animate-float-fade`).
  - Completely client-side, zero database persistence overhead, zero layout shifts.

---

## 6. Singer Handoff & Edge Case Handling

1. **Natural Track Completion**:
   - In-memory precision scheduler fires at `anchorStartedAt + durationMs`.
   - Polling fallback worker (`NaturalCompletionWorker`) provides resilience against node event loop drift.
   - Atomically completes active track and advances to next queued track.
2. **Host / Singer Skip or Stop**:
   - Host or singer issues authenticated playback command.
   - Version-fenced conditional write marks track `'skipped'` and advances stage.
3. **Singer Departure or Kick**:
   - If a member disconnects, leaves, or is kicked:
     - `handleMemberDeparted` immediately cancels any songs where they were the requester or designated singer.
     - If they were currently performing on stage, `advanceToNextTrack(roomId, { reason: 'singer_departed' })` immediately claims the next track or returns the stage cleanly to idle.
4. **Queue Reordering**:
   - Host can promote or demote upcoming queued tracks using monotonic version-checked reordering (`ReorderQueueDto`).

---

## 7. S3 Architecture — Virtual Microphone Ownership & Subsystem Boundaries

Sprint S3 introduces **Virtual Microphone Ownership** to establish a single authoritative **Official Room Singer** per room with host-moderated FIFO requests, deterministic lifecycle cleanup, and a pure presentation adapter (`StagePresentation`) targeting the 2.5D isometric virtual room stage.

```mermaid
flowchart TB
    subgraph Backend ["Express API + MongoDB + Socket.IO"]
        MicService["MicOwnershipService\n(MicOwnershipModel, ownershipVersion)"]
        RoomService["RoomService\n(RoomModel, stateVersion)"]
        KaraokeService["KaraokeService\n(RoomPlaybackState, playbackVersion / queueVersion)"]
        SocketGateway["Socket.IO Gateway\n(mic:state, room:state:*, karaoke:*)"]
        VoiceService["VoiceService\n(LiveKit Token & Eviction Worker)"]
    end

    subgraph Frontend ["Next.js RoomDetailPage"]
        MicHook["useMicOwnership + useMicStore\n(mic-socket.adapter.ts)"]
        StageAdapter["toStagePresentation()\n(mic-stage.adapter.ts)"]
        RoomStateHook["useRoomState\n(isRoomChannelJoined)"]
        KaraokeHook["useKaraokeRoom"]
        VoiceHook["useVoiceRoom\n(LiveKit WebRTC)"]
        VirtualRoom["VirtualRoomExperience -> RoomScene\n(2.5D Isometric Renderer)"]
    end

    MicService -->|"Authoritative MIC_STATE"| SocketGateway
    RoomService -->|"Authoritative ROOM_STATE"| SocketGateway
    KaraokeService -->|"Playback & Queue Events"| SocketGateway
    SocketGateway --> MicHook
    SocketGateway --> RoomStateHook
    SocketGateway --> KaraokeHook
    VoiceService -.->|"JWT Grants"| VoiceHook
    MicHook --> StageAdapter
    RoomStateHook -->|"members profile lookup"| StageAdapter
    StageAdapter -->|"stagePresentation prop (pending RoomScene wiring)"| VirtualRoom
    VoiceHook -.->|"voiceParticipantsMap (visual VAD/mute only)"| VirtualRoom
```

### 7.1 Separation of Responsibilities

| Subsystem | Authoritative Scope | Version / Fencing Coordinator | Persistence & Transport |
| :--- | :--- | :--- | :--- |
| **Mic Ownership** (`apps/api/src/modules/mic/`) | Single official room singer (`currentSingerId`) and bounded FIFO request queue (`pendingRequests`, max `20`) | `MicOwnership.ownershipVersion` + `currentSingerSessionId` | MongoDB `MicOwnership` collection + REST `/api/v1/rooms/:roomId/mic/*` + Socket.IO `mic:*` |
| **Socket.IO Control Plane** (`apps/api/src/realtime/`) | Authenticated room channel (`room:<roomId>`), command acknowledgements, and authoritative `mic:state` broadcasts | `lastBroadcastVersionByRoom` (single-node in-memory monotonic guard) | Ephemeral WebSocket transport + `RoomPresenceManager` |
| **LiveKit Voice Engine** (`apps/api/src/modules/voice/`) | WebRTC Opus audio streaming, microphone track publishing, remote audio subscription, and active speaker VAD | LiveKit JWT TTL (300s) + `VoiceParticipantSequenceModel` | LiveKit SFU (`ktv_room_<roomId>`) + durable `VoiceEvictionTaskModel` |
| **Karaoke Engine** (`apps/api/src/modules/karaoke/`) | Backing track playback, synchronized lyrics timeline, song queue ordering, and track-level Karaoke performer | `RoomPlaybackState.playbackVersion` + `queueVersion` + worker lease tokens | MongoDB `RoomPlaybackState` & `RoomQueueItem` + Socket.IO `karaoke:*` |
| **StagePresentation Adapter** (`apps/web/src/features/rooms/adapters/mic-stage.adapter.ts`) | Pure frontend projection mapping `MicOwnership` state + member profile metadata into `StagePresentation` for the 2.5D scene | Derived deterministically from `useMicStore` (`ownershipVersion`, `isInitialized`) | Client-side pure TypeScript function (zero network or store side effects) |

### 7.2 Explicit Domain Independence Invariants

Verified directly against backend and frontend source code (`e5184d0`), **Official Singer Ownership (`MicOwnership`) is strictly independent of**:

1. **Karaoke Performer / Current Track Singer**: Enqueuing, starting, skipping, or completing a song in `KaraokeService` never mutates `MicOwnershipModel`; acquiring or releasing the official room microphone never alters `RoomPlaybackState` or `RoomQueueItem`.
2. **LiveKit Microphone Publishing Permission**: LiveKit tokens issued by `VoiceTokenService` grant `canPublish: true` (`TrackSource.MICROPHONE`) to authenticated active room members regardless of `MicOwnership` status. Mic Ownership does not revoke or reissue LiveKit WebRTC publish grants.
3. **LiveKit Voice Connection State**: A room member can request, be approved for, hold, and release official singer ownership without joining LiveKit voice (`idle` / `disconnected`).
4. **LiveKit Speaking Indicators (`isSpeaking`)**: Speaking state originates solely from LiveKit VAD (`voiceParticipantsMap`) and acts strictly as a visual animation overlay on scene/UI avatars; it never mutates or infers `MicOwnership` state.

---

## 8. Virtual Microphone Ownership Lifecycle & Fencing

### 8.1 Domain States (`MicOwnershipStatus`)

`MicOwnershipService` (`apps/api/src/modules/mic/mic-ownership.service.ts`) computes status deterministically from the single per-room `MicOwnershipModel` document (`unique` index on `roomId`):

```mermaid
stateDiagram-v2
    [*] --> available: Room initialized (ownershipVersion = 1)
    available --> request_pending: Member requestMic() (queue 1..20)
    request_pending --> request_pending: Additional requestMic() / cancelRequest() / rejectRequest() (queue > 0)
    request_pending --> available: Last request cancelled, rejected, or cleaned up
    request_pending --> occupied: Host approveRequest(targetUserId) (assigns currentSingerSessionId)
    occupied --> occupied: Concurrent requestMic() / cancelRequest() / rejectRequest() / disconnect grace set or cleared
    occupied --> available: Voluntary releaseMic() / Host forceReleaseMic() / Grace expiry / Leave, Kick, Mute, Close (queue == 0)
    occupied --> request_pending: Voluntary releaseMic() / Host forceReleaseMic() / Grace expiry / Leave, Kick, Mute, Close (queue > 0)
```

- **`available`**: `currentSingerId === null` and `pendingRequests.length === 0`.
- **`request_pending`**: `currentSingerId === null` and `pendingRequests.length > 0` (FIFO ordered by `requestedAt`, capped at `MAX_PENDING_MIC_REQUESTS = 20`).
- **`occupied`**: `currentSingerId !== null` (at most **one** official singer per room). Members may continue submitting FIFO requests up to `20` while the mic is `occupied`.

### 8.2 Operations, Authorization & Lifecycle Cleanup

| Operation / Trigger | Caller / Origin | Preconditions & Fencing | State & Version Effect |
| :--- | :--- | :--- | :--- |
| **`requestMic`** | Active, non-muted room member | Room `status !== 'closed'`; active un-kicked membership; `isMuted !== true`; in-memory `micRequestLimiter` check (`5` actions / `10s`) | **Idempotent** if user is already `currentSingerId` or in `pendingRequests` (no DB write, `ownershipVersion` unchanged). Rejects with `409 MIC_QUEUE_FULL` if `pendingRequests.length >= 20`. Otherwise appends FIFO request and increments `ownershipVersion` by `+1`. |
| **`cancelRequest`** | Requesting member | Target user exists in `pendingRequests` (`404 MIC_REQUEST_NOT_FOUND` otherwise) | Pulls user from `pendingRequests`; increments `ownershipVersion` by `+1`. |
| **`approveRequest`** | Room host (`room.ownerId`) | Target user is active, non-muted member; `currentSingerId === null` (`409 MIC_ALREADY_OCCUPIED` otherwise); target in `pendingRequests` | Atomically sets `currentSingerId`, `currentSingerAssignedAt`, new UUID `currentSingerSessionId`, `disconnectGraceExpiresAt: null`, removes target from `pendingRequests`, and increments `ownershipVersion` by `+1`. Revalidates room/member post-grant and runs `compensateInvalidGrant` (`+1` version) if invalidated concurrently. |
| **`rejectRequest`** | Room host (`room.ownerId`) | Target user exists in `pendingRequests` | Removes target from `pendingRequests`; increments `ownershipVersion` by `+1`. |
| **`releaseMic`** | Current official singer (`currentSingerId`) | Caller matches `currentSingerId` (`403 MIC_NOT_CURRENT_SINGER`); optional `expectedSessionId` (`409 MIC_STALE_SESSION`) and `expectedOwnershipVersion` (`409 MIC_VERSION_CONFLICT`) | Clears `currentSingerId`, `currentSingerAssignedAt`, `currentSingerSessionId`, `disconnectGraceExpiresAt`, cancels grace timer, and increments `ownershipVersion` by `+1`. |
| **`forceReleaseMic`** | Room host (`room.ownerId`) | **Mandatory** `expectedSessionId` and `expectedOwnershipVersion` (`400` if omitted; `409 MIC_STALE_SESSION` / `409 MIC_VERSION_CONFLICT` if mismatched) | Clears current singer fields, cancels grace timer, and increments `ownershipVersion` by `+1`. Prevents delayed host clicks from evicting a newly approved singer. |
| **Disconnect Grace** (`10_000` ms) | `RoomPresenceManager` last-socket disconnect / reconnect | Active singer disconnects all room sockets (`markSingerDisconnected`) | Sets `disconnectGraceExpiresAt = now + 10s` (`+1` version) and arms a 10s timer. Reconnecting within 10s calls `clearSingerDisconnectGrace` (`+1` version). After 10s, if `presenceManager.isUserOnlineInRoom` is still `false`, `expireDisconnectedSinger` fences on `currentSingerId + currentSingerSessionId` and releases ownership (`+1` version). |
| **Member Leave / Kick / Mute** | `RoomService` (`leaveRoom`, `kickMember`, `muteMember`) | Invokes `cleanupMemberMicState(roomId, userId, reason)` | Atomically removes user from `pendingRequests` and/or clears `currentSingerId` (`+1` version iff mutated). Unmuting (`muteMember(..., false)`) does **not** alter mic ownership. |
| **Room Closure** | `RoomService.closeRoom` | Invokes `cleanupRoomMicState(roomId)` | Clears singer, empties `pendingRequests`, cancels room grace timers, and increments `ownershipVersion` by `+1` iff non-empty. |
| **Host Transfer** | `RoomService.transferHost` | `Room.ownerId` changes | Active `currentSingerId`, `currentSingerSessionId`, and `pendingRequests` are **preserved unchanged**; future host moderation checks authorize the new `ownerId`. |

### 8.3 Versioning, Session Fencing & Broadcast Coalescing

1. **Separate Domain Counters**: `MicOwnership.ownershipVersion` (persisted on `MicOwnershipModel`) is strictly separate from `Room.stateVersion` (persisted on `RoomModel`) and Karaoke's `playbackVersion` / `queueVersion` (persisted on `RoomPlaybackStateModel`).
2. **Atomic Pipeline CAS Updates**: Mutations use MongoDB aggregation-pipeline `findOneAndUpdate` filters so precondition checks, queue slicing/filtering, and `ownershipVersion: { $add: ['$ownershipVersion', 1] }` execute atomically within a single document write. Failed preconditions match zero documents and never increment `ownershipVersion`.
3. **Stale-Session Fencing (`currentSingerSessionId`)**: Every approval mints a fresh UUID `currentSingerSessionId`. Host force-release, voluntary fenced release, disconnect-grace expiry, and post-approval compensation all match `currentSingerSessionId` to eliminate ABA races if the same or another singer is granted the mic in rapid succession.
4. **Broadcast Monotonic Guard & Coalescing (`mic.events.ts`)**: `broadcastAuthoritativeMicSnapshot(io, roomId)` re-reads the latest committed snapshot via `micOwnershipService.getAuthoritativeSnapshot(roomId)` and suppresses emission when `snapshot.ownershipVersion <= lastBroadcastVersionByRoom.get(roomId)`. Consequently, an older snapshot is never broadcast after a newer one on the same Node.js process, and two rapid sequential mutations (`v11` then `v12`) may coalesce into a single `v12` `mic:state` broadcast to passive room listeners while each mutation caller still receives its own synchronous response/ack.

---

## 9. Frontend Integration & StagePresentation Boundary

### 9.1 Single-Mount Hook & Room Channel Gate (`useMicOwnership`)

- **Ownership Boundary**: `useMicOwnership` (`apps/web/src/features/mic/hooks/use-mic-ownership.ts`) is mounted **exactly once** per room view inside `RoomDetailPage` (`apps/web/src/app/(platform)/rooms/[roomId]/page.tsx`). Child UI components (`MicOwnershipBar`, `HostMicRequestQueue`, `MemberMicControls`, `SingerControls`, and `RoomMemberList`) are pure consumers of props passed down from `RoomDetailPage` and never mount duplicate socket listeners.
- **Confirmed Room Channel Gate**: `RoomDetailPage` computes `isSocketRoomReady = Boolean(isAuthenticated && isCurrentMember && isRoomChannelJoined && connectionStatus === 'connected')`, where `isRoomChannelJoined` is set only after `useRoomState` receives a successful `room:join` acknowledgement (`apps/web/src/hooks/use-room-state.ts`). Until `isSocketRoomReady` is `true`, `useMicOwnership` sets `canMutate = false` and `ensureMutationReady()` rejects client mutation calls before socket emission.
- **Resynchronization**: Initial hydration runs via REST `GET /api/v1/rooms/:roomId/mic` and Socket.IO `mic:state:request` once `isSocketRoomReady` becomes `true`. Reconnect recovery waits for `isSocketRoomReady` to return to `true` after `room:join` re-admission, and `document.visibilitychange` (`visibilityState === 'visible'`) triggers an authoritative resync.

### 9.2 Zustand Store (`useMicStore`) & Socket Adapter (`mic-socket.adapter.ts`)

- **Monotonic & Idempotent Store**: `useMicStore.applySnapshot` (`apps/web/src/features/mic/store/mic.store.ts`) enforces:
  1. Cross-room rejection (`snapshot.roomId !== state.roomId` when initialized for a room).
  2. Monotonic version fencing (`snapshot.ownershipVersion < state.ownershipVersion` ignored), preventing delayed REST responses from overwriting newer Socket.IO broadcasts.
  3. Equal-version idempotence (`snapshot.ownershipVersion === state.ownershipVersion` when `state.isInitialized` returns early without re-rendering).
- **Authoritative Snapshot Exclusivity**: Auxiliary notifications (`mic:request:created`, `mic:request:cancelled`, `mic:ownership:changed`) are handled solely for transient UX notices/logging and **never** mutate `useMicStore` ownership state.
- **Socket Adapter (`mic-socket.adapter.ts`)**: Centralizes listener subscription/cleanup and wraps client socket commands with a `10_000` ms (`MIC_ACK_TIMEOUT_MS`) acknowledgement timeout; if `mic:state:request` fails or times out, `useMicOwnership` falls back to REST `micApi.getMicState(roomId)`.

### 9.3 `toStagePresentation` Adapter & Verified Scene Wiring Status on `main` (`e5184d0`)

- **`mic-stage.adapter.ts` (`apps/web/src/features/rooms/adapters/mic-stage.adapter.ts`)**:
  - Pure, deterministic mapper `toStagePresentation(input)` returning `StagePresentation` (`status: 'empty' | 'occupied'`, `officialSinger: StageOfficialSinger | null`, `ownershipVersion: number`).
  - Returns frozen `EMPTY_STAGE_PRESENTATION` (`status: 'empty'`, `officialSinger: null`, `ownershipVersion: 0`) whenever `!isInitialized`, `ownershipVersion <= 0`, `status !== 'occupied'`, `!currentSingerId`, `!currentSinger`, or `currentSinger.userId !== currentSingerId`.
  - Enriches `avatarUrl` and fallback `displayName` / `username` from the room `members` roster without reading Karaoke or LiveKit state.
- **Verified Production Wiring Gap on `main` (`e5184d0`)**:
  - `RoomDetailPage` (`apps/web/src/app/(platform)/rooms/[roomId]/page.tsx`) computes `stagePresentation` via `toStagePresentation(...)` and passes `stagePresentation={stagePresentation}` to `<VirtualRoomExperience />`, alongside Karaoke's `currentSingerId` and `currentSingerName`.
  - **Current `VirtualRoomExperience.tsx` behavior (`e5184d0`)**: Destructures `stagePresentation: _stagePresentation` and **does not forward** `stagePresentation` into `<RoomScene />`.
  - **Current `RoomScene.tsx` behavior (`e5184d0`)**: Accepts no `stagePresentation` prop, always renders the static `chibi_singer_1` avatar from `DEFAULT_S1_ROOM_ENTITIES` (even when no official singer holds the mic), binds singer identity/name from Karaoke's `currentSingerId` / `currentSingerName` props, and does not clear `selectedEntityId` when mic ownership changes. Completing the S3.5.3 `VirtualRoomExperience -> RoomScene` wiring is tracked as a pending follow-up in Section 11.
- **Preview Compatibility**: `/virtual-room-preview` (`apps/web/src/app/(platform)/virtual-room-preview/page.tsx`) renders `<VirtualRoomExperience />` without `stagePresentation` (`undefined`), preserving standalone 2.5D scene preview rendering.

---

## 10. 2.5D Isometric Scene Rendering, Coordinate Convention & Depth Ordering

### 10.1 Coordinate Convention (`WorldPosition` vs. `ScreenPosition`)

All scene entities in `apps/web/src/features/virtual-room/engine/scene-types.ts` (as well as `@ktv/contracts` `SpatialPositionSchema`) use logical 2:1 diamond isometric grid coordinates on a `12 x 12` room grid (`DEFAULT_TILE_DIMENSIONS = { width: 64, height: 32 }`):

- **Logical Entity & Depth Anchor Coordinates (`WorldPosition`)**: `{ col: number, row: number, elevation: number }`.
- **Projected Pixel Coordinates (`ScreenPosition`)**: `worldToScreenSnapped(col, row, elevation)` (`apps/web/src/features/virtual-room/engine/isometric-projection.ts`) computes integer screen offsets:
  - `x = Math.round((col - row) * 32)`
  - `y = Math.round((col + row) * 16 - elevation)`
- **`{ x, y }` Discrepancy Clarification**: `{ x, y }` is **never** used for `SceneEntity.position` or `SceneEntity.depthAnchor` in source code. Any sprint report notation referencing `depthAnchor: { x: 2, y: 0 }` is a reporting error that conflates pixel `ScreenPosition` keys with logical `{ col, row, elevation }` grid coordinates.

### 10.2 Depth Calculation & DOM Z-Index Assignment

`depth-sorting.ts` (`apps/web/src/features/virtual-room/engine/depth-sorting.ts`) sorts entities back-to-front using:

1. **Anchor Resolution (`resolveDepthAnchor`)**:
   - Returns `entity.depthAnchor` when explicitly specified.
   - Otherwise, for multi-tile `footprint` (`widthCols`, `depthRows`), resolves to the front-most ground intersection corner `{ col: position.col + widthCols - 1, row: position.row + depthRows - 1, elevation: position.elevation }`.
   - Otherwise returns `entity.position`.
2. **Depth Score (`calculateDepth`)**:
   - `depth = (anchor.col + anchor.row) * 1000 + (entity.layerPriority ?? 0) + (anchor.elevation || 0) * 0.001`
   - Layer priorities: `FLOOR = 0`, `BACK_WALL = 10`, `FURNITURE = 30`, `AVATAR = 40`, `STAGE_ELEMENT = 50`, `ATMOSPHERE = 200`. Ties within `0.0001` break deterministically via `a.id.localeCompare(b.id)`.
3. **DOM Z-Index (`SceneRenderer.tsx`)**:
   - `SceneRenderer` maps sorted entities in array order (`index = 0..N-1`) to `style={{ zIndex: index + 20 }}`, placing all scene entities above `FloorLayer` (`0`) and `WallLayer` (`10`) and beneath `AtmosphereLayer` (`200`).

### 10.3 Verified Scene Entity Sort Order & `stage_platform_1` Occlusion Defect on `main` (`e5184d0`)

In `RoomScene.tsx` (`DEFAULT_S1_ROOM_ENTITIES`, lines 11–101) at `e5184d0`, `stage_platform_1` is defined at `position: { col: 4, row: 1, elevation: 0 }` with `footprint: { widthCols: 4, depthRows: 3 }`, `layerPriority: 50`, and **no `depthAnchor` property**.

| Sort Index | `zIndex` | Entity ID | `position` (`col, row, elev`) | Resolved Anchor (`col, row, elev`) | `layerPriority` | Calculated Depth | Layering Verification on `e5184d0` |
| :---: | :---: | :--- | :--- | :--- | :---: | :---: | :--- |
| `0` | `20` | `speaker_left` | `(3, 1, 0)` | `(3, 1, 0)` | `30` | `4030` | Behind stage right/center elements |
| `1` | `21` | `mic_stand_1` | `(5, 2, 14)` | `(5, 2, 14)` | `50` | `7050.014` | Behind `chibi_singer_1` (intended relative to singer) |
| `2` | `22` | `chibi_singer_1` | `(6, 2, 14)` | `(6, 2, 14)` | `40` | `8040.014` | In front of `mic_stand_1`, **occluded by `stage_platform_1`** |
| `3` | `23` | `speaker_right` | `(8, 1, 0)` | `(8, 1, 0)` | `30` | `9030` | Adjacent right of stage (`col 8`) |
| `4` | `24` | **`stage_platform_1`** | `(4, 1, 0)` (`4x3`) | **`(7, 3, 0)`** *(fallback)* | `50` | **`10050`** | **DEFECT**: Renders on top of `mic_stand_1` (`zIndex 21`) and `chibi_singer_1` (`zIndex 22`) |
| `5` | `25` | `coffee_table_1` | `(5, 6, 0)` (`2x1`) | `(6, 6, 0)` | `30` | `12030` | In front of stage; behind `chibi_audience_1` |
| `6` | `26` | `chibi_audience_1` | `(5, 7, 6)` | `(5, 7, 6)` | `40` | `12040.006` | **Note**: Sorts behind `sofa_main_1` (`zIndex 27`) because `sofa_main_1` front corner is `(6, 7)` |
| `7` | `27` | `sofa_main_1` | `(4, 7, 0)` (`3x1`) | `(6, 7, 0)` | `30` | `13030` | Front-most footprint corner `(6, 7)` exceeds `chibi_audience_1` `(5, 7)` |
| `8` | `28` | `sofa_vip_1` | `(8, 8, 0)` (`2x2`) | `(9, 9, 0)` | `30` | `18030` | Behind `chibi_vip_audience_2` (`zIndex 29`) |
| `9` | `29` | `chibi_vip_audience_2` | `(9, 9, 6)` | `(9, 9, 6)` | `40` | `18040.006` | In front of `sofa_vip_1` |

- **Intended Stage Fix (Pending S3.5.3 Commit)**: Assigning `depthAnchor: { col: 4, row: 1, elevation: 0 }` to `stage_platform_1` produces depth `(4 + 1) * 1000 + 50 = 5050` (`zIndex: 21`), placing `stage_platform_1` behind `mic_stand_1` (`7050.014`, `zIndex: 22`) and `chibi_singer_1` (`8040.014`, `zIndex: 23`).

### 10.4 Static Stage Microphone Stand vs. Avatar Handheld Microphone

`procedural-sprites.tsx` (`apps/web/src/features/virtual-room/assets/procedural-sprites.tsx`) maintains two distinct visual microphone concepts:

1. **Static Stage Microphone Stand (`mic_stand_1` -> `ProceduralMicrophoneStand`)**: A standalone scene prop entity positioned on the stage floor at `{ col: 5, row: 2, elevation: 14 }`. It remains part of the stage furniture regardless of whether an official singer is present.
2. **Avatar Handheld Microphone (`ProceduralChibiAvatar`)**: An inline SVG handheld mic element (`<g transform="translate(32, 28)">`) rendered directly inside the chibi avatar sprite **only** when `role === 'singer' || posture === 'singing'`. Audience avatars (`role="audience"`, `posture="sitting"`) never render the handheld microphone.

---

## 11. Known Limitations, Evidence Scope & Deferred Technical Debt

> [!WARNING]
> The following architectural limitations, missing integration commits, evidence gaps, and deferred defects reflect the verified repository state at `main` (`e5184d0`) and must not be treated as resolved until addressed in dedicated follow-up sprints.

1. **Single-Node In-Memory Registries (No Redis / Distributed Coordination)**:
   - `RoomPresenceManager` (`presenceManager`), `voicePresenceStore`, `voiceSessionRegistry`, `micRequestLimiter`, `MicOwnershipService.disconnectGraceTimers`, and `lastBroadcastVersionByRoom` (`mic.events.ts`) are all stored in process-local Node.js `Map` instances.
   - Multi-instance horizontal API scaling is **not** supported for ephemeral socket presence, disconnect-grace timers, per-user mic rate limiting, or Socket.IO broadcast deduplication without introducing Redis / shared pub-sub coordination.
2. **Unmerged S3.5.3 Official Singer Scene Wiring & Stage Depth Anchor on `main` (`e5184d0`)**:
   - `VirtualRoomExperience.tsx` currently ignores its `stagePresentation` prop (`_stagePresentation`), `RoomScene.tsx` still renders static `chibi_singer_1` driven by Karaoke singer props rather than `StagePresentation`, stale singer entity selection is not cleared on singer release/replacement, `stage_platform_1` lacks `depthAnchor: { col: 4, row: 1, elevation: 0 }` (causing `zIndex: 24` occlusion over `mic_stand_1` and `chibi_singer_1`), and no `mic-stage-scene` integration test file is present on `main`.
3. **S4 Persistent Multiplayer Spatial State Not Implemented**:
   - While `@ktv/contracts` defines `SpatialPositionSchema` and `SPATIAL_SOCKET_EVENTS` (`packages/contracts/src/spatial.ts`), backend persistence, seat occupancy locking, and multiplayer avatar movement synchronization are **not implemented** in S3; audience positions in `RoomScene` remain fixed template entities.
4. **S3.5.4 E2E Evidence Artifacts Unavailable in Repository (`10 -> 12` Version Gap Inconclusive from Raw Capture)**:
   - Neither the S3.5.3 / S3.5.4 sprint markdown reports nor any raw S3.5.4 E2E WebSocket frame captures, mutation logs, or JSON evidence bundles exist in the repository.
   - While backend source and integration tests prove `MicOwnershipModel` increments `ownershipVersion` by `+1` per committed write (and `broadcastAuthoritativeMicSnapshot` can coalesce back-to-back mutations such as `v11` + `v12` into a single `v12` `mic:state` room broadcast), whether `v11` in the external S3.5.4 run was coalesced on broadcast, compensated during an approval race, or omitted during report summarization remains **inconclusive without raw capture artifacts or an E2E rerun**.
5. **Unresolved Karaoke Transaction Consistency & Startup Reconciliation Issue (Deferred to S3.6)**:
   - Reported during S3.5.4 verification and confirmed by source inspection of `KaraokeService.advanceToNextTrack()` (`apps/api/src/modules/karaoke/karaoke.service.ts`): inside `runInTransaction(async (session) => ...)`, `getPlaybackSnapshot(roomId)` and `getQueueSnapshot(roomId)` are called **without forwarding `session`** (reading pre-commit data under replica set snapshot isolation), and Socket.IO broadcasts execute **inside** the retriable transaction callback prior to commit; additionally, `reconcileAllActiveRooms()` startup reconciliation of overdue rooms requires bounded convergence hardening.
   - **Status**: **UNRESOLVED and DEFERRED to Sprint S3.6** (strictly out of scope for the S3 Final Audit).
