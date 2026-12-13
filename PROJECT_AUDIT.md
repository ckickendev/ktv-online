# KTV Online — Complete Source Code Audit & Technical Reference

> **Purpose:** A source-verified technical map of the `ktv-online` monorepo covering architecture, technologies, implemented features, REST APIs, Socket.IO events, database models, frontend pages/modules, background workers, and production limitations.
>
> **Audit Scope:** Inspected directly from `package.json` manifests, `apps/api/src/**`, `apps/web/src/**`, `packages/contracts/src/**`, `docker-compose*.yml`, and `docs/ARCHITECTURE.md` / `docs/DEVELOPMENT.md`.

---

## 1. Executive Summary — What This Project Actually Does

**KTV Online** (*"Your Virtual Hangout. Your Karaoke Night."*) is a full-stack, real-time virtual karaoke lounge and social hangout web application built as a **pnpm monorepo** with three workspaces:

1. **`@ktv/contracts` (`packages/contracts`)** — Shared TypeScript types, Zod validation schemas, Socket.IO event constants, and static 12×12 room layout definitions consumed by both backend and frontend.
2. **`@ktv/api` (`apps/api`)** — Persistent Node.js/Express REST API + Socket.IO realtime server + MongoDB/Mongoose persistence + LiveKit voice integration + background workers.
3. **`@ktv/web` (`apps/web`)** — Next.js 15 App Router frontend featuring room discovery, an interactive 2.5D isometric pixel-art virtual lounge, live WebRTC voice via LiveKit, synchronized karaoke playback & lyrics, virtual microphone queue/ownership, room chat/reactions/virtual gifts, friends & invitations, and singing history/stats.

---

## 2. Technology Stack & Exact Versions

### Monorepo & Tooling (Root `package.json`)
- **Package Manager:** `pnpm@12.16.1` (`pnpm-workspace.yaml`)
- **Runtime:** Node.js `>=20.0.0` (Node 22 recommended; ESM `"type": "module"` across packages)
- **Language:** TypeScript `^5.8.2`
- **Dev Runner / Formatter:** `concurrently ^9.1.2`, `prettier ^3.5.2`
- **Testing:** `vitest ^3.0.7` across all 3 workspaces (`@ktv/contracts`, `@ktv/api`, `@ktv/web`)
- **Containerization (DB only):** Docker Compose (`mongo:7.0` standalone in `docker-compose.yml` and single-node replica set `rs0` in `docker-compose.replica.yml`)

### Shared Contracts (`packages/contracts`)
- **Validation & Types:** `zod ^3.24.2`
- **Bundler:** `tsup ^8.4.0` (builds ESM + CJS + `.d.ts` declarations to `dist/`)
- **Boundary Rule:** Zero server-only runtime dependencies (`mongoose`, `bcrypt`, `jsonwebtoken`, `pino`).

### Backend (`apps/api`)
- **HTTP Framework:** `express ^4.21.2`
- **Realtime Transport:** `socket.io ^4.8.4` (attached to the same `http.Server` as Express)
- **Voice SFU SDK:** `livekit-server-sdk ^2.19.2` (room tokens, participant eviction, webhook verification)
- **Database ODM:** `mongoose ^8.10.1` (MongoDB 7.0)
- **Authentication & Crypto:** `jsonwebtoken ^9.0.2` (access + refresh JWTs), `bcrypt ^5.1.1` (password hashing), Node `crypto`
- **Validation:** `zod ^3.24.2`
- **Security & Middleware:** `helmet ^8.0.0`, `cors ^2.8.5`, `express-rate-limit ^7.5.0`, `dotenv ^16.4.7`
- **Logging:** `pino ^9.6.0`, `pino-http ^10.4.0`, `pino-pretty ^13.0.0`
- **Dev & Test Tooling:** `tsx ^4.19.3`, `vitest ^3.0.7`, `supertest ^7.0.0`, `socket.io-client ^4.8.4`, `eslint ^9.21.0`

### Frontend (`apps/web`)
- **Framework:** `next ^15.2.0` (App Router, `reactStrictMode: true`, `transpilePackages: ['@ktv/contracts']`)
- **UI Library:** `react ^19.0.0`, `react-dom ^19.0.0`
- **Styling:** Tailwind CSS v4 (`tailwindcss ^4.0.9`, `@tailwindcss/postcss ^4.0.9`), `clsx ^2.1.1`, `tailwind-merge ^3.0.1`
- **Icons:** `lucide-react ^0.475.0`
- **Client State:** `zustand ^5.0.3` (auth, app, voice, mic, spatial, scene-camera stores)
- **Server State / Caching:** `@tanstack/react-query ^5.66.7`
- **Forms & Validation:** `react-hook-form ^7.54.2`, `@hookform/resolvers ^4.1.0`, `zod ^3.24.2`
- **Realtime & Voice Clients:** `socket.io-client ^4.8.4`, `livekit-client ^2.23.0`, `@livekit/components-react ^2.9.25`
- **Browser Audio (Native APIs):** `HTMLAudioElement` for backing tracks, Web Audio API (`AudioContext`, `BiquadFilterNode`) for the 3-band Karaoke EQ and local mic input meter
- **2.5D Virtual Room Engine:** Custom React/DOM + isometric projection engine (2:1 isometric math, BFS pathfinding, depth sorting, procedural sprites — *note: despite Roadmap Sprint 4 mentioning Three.js/R3F as a future idea, the actual implemented virtual room uses a custom 2.5D isometric engine, not Three.js*)
- **Test Tooling:** `vitest ^3.0.7`, `jsdom ^26.0.0`, `@testing-library/react ^16.2.0`, `@testing-library/jest-dom ^6.6.3`

---

## 3. Repository Structure Map

```text
ktv-online/
├── apps/
│   ├── api/                        # Express + Socket.IO + Mongoose backend (:5001)
│   │   └── src/
│   │       ├── config/             # Zod-validated env config (env.ts)
│   │       ├── database/           # Mongo connection, transaction helpers, outbox TTL migration
│   │       ├── middlewares/        # Auth, cookie parser, correlation ID, rate limiter, error, Zod validation
│   │       ├── modules/            # Domain modules (controllers, services, routes, Mongoose models)
│   │       │   ├── auth/           # Login, refresh rotation, logout, SessionModel
│   │       │   ├── users/          # Registration, profile, preferences, UserModel
│   │       │   ├── rooms/          # Room lifecycle, membership, invitations, outbox, reconciliation
│   │       │   ├── chat/           # Messages & room activity timeline
│   │       │   ├── voice/          # LiveKit tokens, webhooks, presence store, eviction worker
│   │       │   ├── karaoke/        # Song catalog, audio streaming, lyrics, queue, playback, worker
│   │       │   ├── mic/            # Virtual microphone ownership & request queue
│   │       │   ├── spatial/        # Grid occupancy, BFS pathfinding, spatial publication coordinator
│   │       │   ├── history/        # User singing history, sessions, performance recaps
│   │       │   └── friends/        # Friend requests, search, live presence, direct lounge invites
│   │       ├── realtime/           # Socket.IO server, JWT handshake auth, room/chat/gift/reaction/karaoke/voice/friend handlers
│   │       ├── routes/             # /api/v1 router & health/readiness probes
│   │       ├── utils/              # JWT, Pino logger, shutdown lifecycle, response envelope
│   │       └── __tests__/          # 16 Vitest API/integration/realtime test suites
│   └── web/                        # Next.js 15 App Router frontend (:3000)
│       └── src/
│           ├── app/                # App Router pages (landing, auth, rooms, room studio, manage, friends, profile, invite)
│           ├── components/         # Shared UI, layout, auth guards, chat, rooms, profile, onboarding
│           ├── features/           # Domain feature modules:
│           │   ├── friends/        # Friends UI, live bar, pending invites inbox, social session starter
│           │   ├── history/        # Stats cards, session history, recap dialog, privacy settings
│           │   ├── karaoke/        # KaraokePlayer, LyricsStage, Queue, SongSearch, Gifts, ClockSync, Equalizer
│           │   ├── mic/            # MicOwnershipBar, HostMicRequestQueue, SingerControls, mic store & socket adapter
│           │   ├── rooms/          # Featured rooms, mock fallback, atmosphere presets, mic-stage adapter
│           │   ├── spatial/        # Spatial Zustand store, interpolation, socket adapter, useRoomSpatial
│           │   ├── virtual-room/   # 2.5D isometric engine, procedural sprites, RoomScene, SceneViewport
│           │   └── voice/          # LiveKit hook, MicrophoneStudioDialog, mic tester, voice controls
│           ├── hooks/              # Auth, room socket/state/chat, TanStack Query hooks
│           ├── lib/                # Fetch API client with auto refresh, token store, Socket.IO singleton
│           ├── providers/          # TanStack Query provider
│           ├── stores/             # Global app & auth Zustand stores
│           └── __tests__/          # 15 Vitest frontend unit/component test suites
├── packages/
│   └── contracts/                  # Shared Zod DTOs, SOCKET_EVENTS, LOUNGE_S1_12X12_LAYOUT
│       └── src/
│           └── __tests__/          # 2 Vitest contract test suites
├── infrastructure/
│   └── docker/mongo-init.js        # MongoDB init script
├── docs/                           # Architecture docs, sprint audits, runtime verification plans
├── docker-compose.yml              # Standalone MongoDB 7.0
└── docker-compose.replica.yml      # Single-node MongoDB 7.0 Replica Set (rs0) for ACID transactions
```

---

## 4. Backend Modules & Implemented Behavior (`apps/api`)

### 4.1 Startup, Middleware & Security (`src/app.ts`, `src/server.ts`, `src/config/env.ts`)
- **Env Validation (`env.ts`):** Validates env vars with Zod at boot. In `production` or `staging`, fails closed unless `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, and unique 32+ char `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` (not dev defaults) are explicitly set.
- **Database Topology Check (`database/transaction.ts`):** Runs a 5-second startup probe using `session.withTransaction(...)`. In `production` or `staging`, **standalone MongoDB is rejected (fail-closed)** because multi-document ACID transactions require a Replica Set. In `development`, standalone falls back to non-transactional best-effort mode.
- **Startup Tasks (`server.ts`):**
  1. Attaches Socket.IO to HTTP server.
  2. Connects MongoDB and probes transaction support.
  3. Seeds fixture songs via `songService.ensureSeedSongs()`.
  4. Runs `karaokeReconciliationService.reconcileAllActiveRooms()` to recover orphaned playback states.
  5. Starts `voiceEvictionWorker` (10s interval) and `karaokePlaybackWorker` (2s interval + precision timers).
- **HTTP Pipeline (`app.ts`):** `trust proxy = 1` → correlation ID (`x-request-id`) → `helmet()` → `cors({ credentials: true })` → `globalRateLimiter` → `cookieParserMiddleware` → `express.json({ limit: '1mb' })` (retains `rawBody` for LiveKit webhook verification) → `/api/v1` routes → 404 → error handler.
- **Graceful Shutdown:** Intercepts `SIGTERM` and `SIGINT`, flags shutting down (making `/health/ready` return 503), stops background workers, closes Socket.IO, closes HTTP server, disconnects MongoDB, with a 10s forced-exit fallback.

### 4.2 REST API Endpoints (Mounted under `/api/v1`)

#### Health & Operations (`routes/health.routes.ts`)
- `GET /health/live` — Liveness probe (process uptime).
- `GET /health/ready` — Readiness probe (returns 503 if DB disconnected, shutting down, or `production`/`staging` without replica set transactions).
- `GET /health` — Consolidated health status (`ok` / `degraded`, DB name/status).
- `GET /health/voice` — Checks whether LiveKit credentials are configured (200 vs 503).

#### Authentication & Users (`modules/auth/*`, `modules/users/*`)
- `POST /auth/register` & `POST /users/register` — User registration (`bcrypt` hashing).
- `POST /auth/login` — Email/password authentication, issues short-lived access JWT + 7-day refresh JWT stored hashed in `SessionModel` with `familyId` for token family tracking.
- `POST /auth/refresh` — Refresh token rotation & replay detection.
- `POST /auth/logout` — Revokes refresh session and disconnects active Socket.IO sockets (`disconnectSessionSockets`) + voice sessions.
- `GET /auth/me` — Current authenticated user.
- `PATCH /users/me` — Update display profile.
- `GET /users/me/preferences`, `PATCH /users/me/preferences` — Read/update karaoke & UI preferences.
- `GET /users/:id` — Public user profile view.

#### Rooms, Membership, Moderation & Invitations (`modules/rooms/*`)
- `GET /rooms` — Room discovery with search, category, status, visibility, pagination.
- `GET /rooms/my-rooms`, `GET /rooms/joined-rooms` — Host-owned and joined rooms.
- `POST /rooms` — Create room (`standard`, `vip`, `party`; `public`/`private`; capacity 2–50).
- `GET /rooms/:id`, `PATCH /rooms/:id`, `POST /rooms/:id/close` — Read, update settings/theme/atmosphere, close room (cascades cleanup to karaoke, mic ownership, spatial state, Socket.IO room).
- `GET /rooms/:id/state`, `GET /rooms/:id/version` — Authoritative room state snapshot (`stateVersion`) and lightweight version check.
- `GET /rooms/:id/members`, `GET /rooms/:id/membership` — Active members and current user's membership.
- `POST /rooms/:id/join`, `POST /rooms/:id/leave` — Join (public or via invitation token/ID) and leave room.
- **Moderation:**
  - `POST /rooms/:id/members/:userId/kick` — Evicts member across DB, Socket.IO (`evictKickedMember`), karaoke queue, spatial grid, and voice.
  - `POST /rooms/:id/members/:userId/reinstate` — Unban/reinstate kicked member.
  - `POST /rooms/:id/members/:userId/role` — Promote/demote (`host`, `moderator`, `member`).
  - `POST /rooms/:id/members/:userId/mute` — Server-side room mute.
  - `POST /rooms/:id/transfer-host` — Transfer host ownership.
  - `POST /rooms/:id/lock` — Lock/unlock room joins.
  - `POST /rooms/reconcile` — Admin-only room invariant reconciliation.
- **Invitations:**
  - `POST /rooms/:id/invitations`, `GET /rooms/:id/invitations`, `POST /rooms/:id/invitations/revoke`, `DELETE /rooms/:id/invitations`
  - `GET /invitations/:token` (rate-limited preview), `POST /invitations/:token/join`

#### Chat & Room Activity (`modules/chat/*`)
- `GET /rooms/:roomId/messages` — Cursor-paginated chat history.
- `DELETE /rooms/:roomId/messages/:messageId` — Host/moderator message deletion.
- `GET /rooms/:roomId/activities` — Room event timeline (joins, leaves, songs, moderation).

#### Voice — LiveKit (`modules/voice/*`)
- `POST /rooms/:roomId/voice/token` — Rate-limited LiveKit access token minting (`ktv_room_<roomId>`), registers voice session in `voiceSessionRegistry` and `voicePresenceStore`.
- `POST /webhooks/livekit` — LiveKit webhook receiver (deduplicated via `VoiceWebhookEventModel`, ordered via `VoiceParticipantSequenceModel`, schedules delayed/retryable cleanup via `VoiceEvictionTaskModel` + `VoiceEvictionWorker`).

#### Karaoke, Songs, Audio Streaming & Lyrics (`modules/karaoke/*`)
- `GET /songs/search`, `GET /songs/:songId` — Search & retrieve song catalog.
- `GET|POST /songs/:songId/audio/resolve` — Resolves stream URL (`SONG_AUDIO_UNAVAILABLE` for `metadata_only` commercial tracks).
- `GET|HEAD /songs/:songId/audio/stream` — Streams WAV audio with RFC 7233 HTTP `206 Partial Content` byte-range and suffix-range support for seeking.
- `GET /songs/:songId/lyrics` — Returns timed lyric lines/cues.
- `GET /rooms/:roomId/queue`, `POST /rooms/:roomId/queue`, `POST /rooms/:roomId/queue/reorder`, `DELETE /rooms/:roomId/queue/:itemId` — Room song queue management.
- `GET /rooms/:roomId/playback`, `POST /rooms/:roomId/playback/command` — Authoritative playback state (`playbackVersion`, `anchorStartedAt`, `positionMs`, `status`) and commands (`play`, `pause`, `resume`, `seek`, `skip`, `stop`).
- `GET /time` — Lightweight server timestamp for NTP-style client clock offset calculation.

#### Virtual Microphone Ownership (`modules/mic/*`)
- `GET /rooms/:roomId/mic` — Authoritative snapshot of current stage singer (`currentSingerSessionId`, `ownershipVersion`, pending request queue). All mic mutations (`request`, `cancel`, `approve`, `reject`, `release`) execute over Socket.IO with rate limiting (`mic-request.limiter.ts`) and disconnect-grace timers.

#### Multiplayer Spatial Grid (`modules/spatial/*`)
- `GET /rooms/:roomId/spatial` — Authoritative snapshot (`spatialVersion`, occupant positions, facing directions, postures, occupied seats).
- `spatial.pathfinder.ts` — Deterministic 4-directional orthogonal BFS pathfinder (max 32 steps, 180 ms/step, no diagonal corner-cutting) validated against `@ktv/contracts` `LOUNGE_S1_12X12_LAYOUT`.
- `spatial-publication.coordinator.ts` — Single-node serialized per-room Socket.IO emission queue enforcing monotonic `spatialVersion` and emitting `spatial:sync:required` on version gaps.

#### Friends & Social Presence (`modules/friends/*`)
- `GET /friends`, `GET /friends/search`, `DELETE /friends/:friendUserId`
- `GET /friends/requests/incoming`, `GET /friends/requests/outgoing`
- `POST /friends/request`, `POST /friends/request/:id/accept`, `POST /friends/request/:id/decline`, `POST /friends/request/:id/cancel`
- `GET /friends/invitations/pending`, `POST /friends/invitations/:id/dismiss`
- `POST /friends/invite-lounge-batch/:roomId`, `POST /friends/rooms/:roomId/invite`

#### History & Statistics (`modules/history/*`)
- `GET /history/my-songs` — User's past performances (`PerformanceModel`).
- `GET /history/my-sessions` — User's attended sessions (`SessionModel` in `history/`).
- `GET /history/my-stats` — Aggregated singing stats.
- `GET /history/sessions/:sessionId` — Session recap (with public/private attendance authorization).

### 4.3 MongoDB Data Models (Mongoose)
| Domain | Model(s) | Purpose |
|---|---|---|
| Auth / Users | `UserModel`, `SessionModel` (auth) | Accounts, roles, preferences, refresh token families & revocation |
| Rooms | `RoomModel`, `RoomMembershipModel`, `InvitationModel`, `RoomStateOutboxModel` | Rooms (`stateVersion`), member roles/mutes/bans, invite links, durable room state outbox with 7-day post-publish TTL |
| Chat | `MessageModel`, `ActivityModel` | Persistent room chat (soft-delete + reactions) & room activity timeline |
| Karaoke | `SongModel`, `RoomQueueItemModel`, `RoomPlaybackStateModel` | Song catalog, ordered room queue (`queueVersion`), authoritative playback clock (`playbackVersion`) |
| Mic | `MicOwnershipModel` | Single active stage singer lock (`ownershipVersion`, `currentSingerSessionId`) + pending mic requests |
| Spatial | `RoomSpatialStateModel`, `RoomMemberSpatialStateModel` | Room `spatialVersion` + each member's `(col, row)`, facing direction, posture, seatId, `lastClientSeq` |
| Voice | `VoiceEvictionTaskModel`, `VoiceWebhookEventModel`, `VoiceParticipantSequenceModel` | Durable LiveKit eviction queue, webhook idempotency, event sequencing |
| History | `PerformanceModel`, `KaraokeSessionModel` (in `history/session.model.ts`) | Completed songs, scores/metadata, lounge session recaps |
| Social | `FriendshipModel` | Friendships & pending/accepted/declined request states |

### 4.4 Socket.IO Realtime Events (`packages/contracts/src/realtime.ts`)
Authenticated via JWT in Socket.IO handshake (`socket.auth.ts`). Maintains per-user channels (`user:<id>`) and per-room channels.
- **Room & Presence:** `room:join`, `room:leave`, `room:presence:request`, `room:state:request` → `room:presence:snapshot`, `room:state:snapshot`, `room:state:event`, `room:member:joined/left/role-updated/muted/kicked`, `room:lock:updated`, `room:host:transferred`, `room:closed`, `presence:updated`.
- **Chat & Reactions:** `chat:message:send`, `chat:reaction:add`, `chat:reaction:remove`, `chat:message:delete` → `chat:message:new`, `chat:message:deleted`, `chat:reaction:updated`, `room:activity:new`, `chat:error`.
- **Karaoke & Clock Sync:** `karaoke:queue:add/remove/reorder`, `karaoke:playback:command`, `karaoke:state:request`, `karaoke:clock:sync` → `karaoke:queue:updated`, `karaoke:playback:updated`, `karaoke:snapshot`, `karaoke:clock:sync:response`, `karaoke:error`.
- **Stage Reactions & Virtual Gifts:** `stage:reaction:send`, `gift:send` → `stage:reaction:new`, `gift:new` (both rate-limited via `stage-reaction.limiter.ts` and `gift.limiter.ts`).
- **Virtual Mic:** `mic:request`, `mic:cancel`, `mic:approve`, `mic:reject`, `mic:release`, `mic:state:request` → `mic:state`, `mic:request:created`, `mic:request:cancelled`, `mic:ownership:changed`.
- **Spatial Multiplayer:** `spatial:state:request`, `spatial:move`, `spatial:seat:occupy`, `spatial:seat:vacate`, `spatial:move:request`, `spatial:interaction:request` → `spatial:state:snapshot`, `spatial:member:moved`, `spatial:member:seated`, `spatial:member:stood`, `spatial:member:departed`, `spatial:room:closed`, `spatial:sync:required`, `spatial:command:rejected`.
- **Voice Telemetry:** `voice:state:request`, `voice:speaking:update` → `voice:state:snapshot`, `voice:participant:joined/left/updated`.
- **Friends:** `friend:presence:request` → `friend:presence:updated`, `friend:request:received/accepted`, `friend:invitation:received`.

---

## 5. Frontend Application & Implemented Features (`apps/web`)

### 5.1 App Router Pages (`src/app/`)
| Route | Page | What It Does |
|---|---|---|
| `/` | `page.tsx` | Marketing landing page + `FeaturedRooms` (fetches live rooms, falls back to `MOCK_ROOMS` if empty/offline) |
| `/login` | `(auth)/login/page.tsx` | Email/password login form (`react-hook-form` + Zod) |
| `/register` | `(auth)/register/page.tsx` | Registration form |
| `/rooms` | `(platform)/rooms/page.tsx` | Room discovery lobby with search, category filters, status filters, room preview dialog |
| `/rooms/create` | `(platform)/rooms/create/page.tsx` | Create public/private/VIP/party room |
| `/rooms/[roomId]` | `(platform)/rooms/[roomId]/page.tsx` | **Main Virtual Lounge Studio** (~1,532 lines integrating 2.5D scene, karaoke player, lyrics, song queue, mic ownership bar, LiveKit voice controls, chat, gifts, reactions, moderation dialogs) |
| `/rooms/[roomId]/manage` | `(platform)/rooms/[roomId]/manage/page.tsx` | Host management dashboard (settings, member roles, invitations, lock/close) |
| `/my-rooms` | `(platform)/my-rooms/page.tsx` | Rooms owned or joined by current user |
| `/friends` | `(platform)/friends/page.tsx` | Friends list, online presence, friend requests, user search, batch social session starter |
| `/profile` | `(platform)/profile/page.tsx` | Profile editor, personal karaoke/audio preferences, singing history & stats, privacy settings |
| `/invite/[token]` | `invite/[token]/page.tsx` | Room invitation preview & one-click join flow |
| `/virtual-room-preview` | `(platform)/virtual-room-preview/page.tsx` | Standalone sandbox preview of the 2.5D isometric lounge engine |

### 5.2 Key Frontend Subsystems (`src/features/` & `src/lib/`)
- **API Client & Auth Refresh (`lib/api/client.ts`, `auth-refresh.ts`, `token-store.ts`):** Handles bearer access token injection, credentialed cookies, and serialized single-flight 401 token refresh retries.
- **2.5D Isometric Virtual Room (`features/virtual-room/`):**
  - `engine/isometric-projection.ts`: 2:1 isometric projection (`worldToScreen`, `screenToWorld`, pixel snapping).
  - `engine/depth-sorting.ts`: Topological/grid depth sorting (`LAYER_PRIORITIES`, `depthAnchor` support for raised stage vs. singer/mic stand).
  - `assets/procedural-sprites.tsx`: Procedural SVG/pixel-art sprites for stage, speakers, mic stand, velvet/VIP sofas, coffee table, and chibi avatars.
  - `components/scene/SceneViewport.tsx` & `RoomScene.tsx`: Interactive pan/zoom viewport, floor/wall/atmosphere layers, live `stagePresentation` (bound via `toStagePresentation` adapter from `useMicOwnership`), LiveKit speaking/voice aura indicators, and `spatial` multiplayer bindings.
- **Multiplayer Spatial Client (`features/spatial/`):** `useRoomSpatial` hook, Zustand store (`spatial.store.ts`), walk-path step interpolation (`spatial-interpolation.ts`), and Socket.IO adapter (`spatial-socket.adapter.ts`) wired into `rooms/[roomId]/page.tsx` and `VirtualRoomExperience.tsx`.
- **Karaoke Player, Clock Sync & EQ (`features/karaoke/`):**
  - `ClockSyncService`: Computes server/client clock offset using up to 8 RTT samples over Socket.IO and `GET /api/v1/time`, re-syncing on tab visibility change and every 60s.
  - `KaraokeEqualizerService`: Local Web Audio API 3-band EQ (`lowshelf @ 150 Hz`, `peaking @ 1500 Hz`, `highshelf @ 8000 Hz`) with presets (`flat`, `bass_boost`, `vocal_clarity`, `treble_boost`) attached strictly to the backing `HTMLAudioElement` (never touching LiveKit mic audio).
  - `KaraokePlayer`, `LyricsStage`, `RoomSongQueue`, `SongSearchDialog`, `SingerTurnIndicator`, `GiftSelectorDialog`, `StageGiftOverlay`.
- **Voice & Mic Studio (`features/voice/`):**
  - `useVoiceClient`: Connects to LiveKit SFU with token from `POST /rooms/:roomId/voice/token`, handles device selection, reconnects (max 3 attempts), throttled speaking telemetry, and store synchronization.
  - `useMicrophoneTester` & `MicrophoneStudioDialog`: Local Web Audio RMS/peak input meter (`silent`/`quiet`/`optimal`/`peaking`) and echo cancellation / noise suppression / auto-gain controls persisted in `localStorage`.

---

## 6. Automated Test Coverage (`vitest`)

The repository includes **33 Vitest test files** (not executed during this static audit):
- **Contracts (`packages/contracts/src/__tests__/`):** 2 suites (`contracts.test.ts`, `spatial-contracts.test.ts`).
- **Backend (`apps/api/src/__tests__/`):** 16 suites covering API smoke, auth security, refresh sessions, concurrency verification, integration hardening, karaoke transactions & reconciliation, mic ownership & lifecycle, realtime sockets, room discovery/management/membership/participation, spatial domain & realtime, and voice infrastructure.
- **Frontend (`apps/web/src/__tests__/`):** 15 suites covering API client, auth forms/refresh/session, route guards, query hooks, realtime sockets, room discovery/management/participation, mic ownership, mic-stage adapter, virtual room engine, voice infrastructure, and general web rendering.

---

## 7. Known Realities, Gaps & Production Constraints (Important for Auditing!)

1. **Song Catalog & Audio Is Fixture-Driven (Not Commercial Streaming):**
   - `SongCatalogProvider` (`FixtureCatalogProvider`) seeds **4 playable tracks** (`fix_auld_lang_syne`, `fix_amazing_grace`, `fix_scarborough_fair`, `fix_synth_groove`) whose WAV audio is procedurally synthesized in-memory by `FixtureAudioGenerator` (44.1 kHz, 16-bit stereo PCM) with timed lyrics in `fixture-lyrics.provider.ts`.
   - Commercial tracks (e.g., *Blinding Lights*) are seeded as **`audioAvailability: 'metadata_only'`** and intentionally fail audio resolution (`SONG_AUDIO_UNAVAILABLE`) until a licensed commercial audio provider is integrated.
2. **Single-Node In-Memory State (No Redis Adapter Yet):**
   - As documented in `docs/ARCHITECTURE.md` and `spatial-publication.coordinator.ts`, the following live in Node process memory: `RoomPresenceManager`, `globalPresenceManager`, `voicePresenceStore`, `voiceSessionRegistry`, `micRequestLimiter`, `SpatialPublicationCoordinator`, `SpatialCommandLimiter`, `stage-reaction.limiter`, `gift.limiter`, and `KaraokePlaybackWorker` precision timers.
   - **Implication:** Running **1 API instance** works cleanly; scaling horizontally to 2+ API replicas requires adding Redis Pub/Sub (`@socket.io/redis-adapter`), distributed locks/rate-limiters, and shared presence stores.
3. **Production/Staging Requires MongoDB Replica Set:**
   - `checkTransactionSupport()` in `apps/api/src/database/transaction.ts` **throws `UnsupportedTopologyError` and aborts boot** if `NODE_ENV` is `production` or `staging` and MongoDB is standalone (no replica set). Use MongoDB Atlas or `docker-compose.replica.yml`.
4. **LiveKit Is Required in Production/Staging:**
   - `EnvSchema` rejects startup in `production` or `staging` if `LIVEKIT_URL`, `LIVEKIT_API_KEY`, or `LIVEKIT_API_SECRET` are missing.
5. **Landing Page Fallback Uses Mock Rooms:**
   - `apps/web/src/features/rooms/featured-rooms.tsx` falls back to `MOCK_ROOMS` when the API returns 0 rooms or isn't reachable, which is helpful for previewing `/` but good to know when auditing live DB state.
6. **Outdated Architecture Doc Note vs. Reality:**
   - `docs/ARCHITECTURE.md` still notes S4.4 frontend spatial store & `VirtualRoomExperience` wiring as pending, whereas `apps/web/src/app/(platform)/rooms/[roomId]/page.tsx` and `VirtualRoomExperience.tsx` now import and wire `useRoomSpatial`, `useMicOwnership`, `toStagePresentation`, and `spatial` props directly.
7. **Deployment Files Not Yet Present:**
   - The repo includes `docker-compose.yml` and `docker-compose.replica.yml` for MongoDB only; there are currently no `Dockerfile`s, `render.yaml`, `vercel.json`, or GitHub Actions CI/CD workflows committed.

---

## 8. Quick Audit Commands

Run from `c:\Users\GIN\OneDrive\Documents\workspace\ktv-online`:

```powershell
# Type-check all workspaces
pnpm typecheck

# Lint all workspaces
pnpm lint

# Run all 33 Vitest test suites
pnpm test

# Production build check (contracts -> api -> web)
pnpm build
```
