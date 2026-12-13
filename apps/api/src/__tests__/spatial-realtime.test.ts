import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import bcrypt from 'bcrypt';
import { Types } from 'mongoose';
import {
  LOUNGE_S1_12X12_LAYOUT,
  RoomMemberSpatialState,
  RoomSeatDto,
  RoomSpatialSnapshotDto,
  SOCKET_EVENTS,
  SocketAckResponse,
  SpatialCommandRejectedEvent,
  SpatialCommandRejectedEventSchema,
  SpatialMemberDepartedEvent,
  SpatialMemberDepartedEventSchema,
  SpatialMemberMovedEvent,
  SpatialMemberMovedEventSchema,
  SpatialMemberSeatedEvent,
  SpatialMemberSeatedEventSchema,
  SpatialMemberStoodEvent,
  SpatialMemberStoodEventSchema,
  SpatialMoveResultDto,
  SpatialRoomClosedEvent,
  SpatialRoomClosedEventSchema,
  SpatialSeatResultDto,
  SpatialStateSnapshotEvent,
  SpatialStateSnapshotEventSchema,
  SpatialSyncRequiredEvent,
  SpatialSyncRequiredEventSchema,
  isTileWalkable,
} from '@ktv/contracts';
import { createApp } from '../app.js';
import { connectDatabase, disconnectDatabase } from '../database/connection.js';
import { checkTransactionSupport, isTransactionSupported } from '../database/transaction.js';
import { UserModel } from '../modules/users/user.model.js';
import { RoomModel } from '../modules/rooms/room.model.js';
import { RoomMembershipModel } from '../modules/rooms/membership.model.js';
import { roomService } from '../modules/rooms/room.service.js';
import { MicOwnershipModel } from '../modules/mic/mic-ownership.model.js';
import { resetMicBroadcastTracker } from '../modules/mic/mic.events.js';
import { RoomMemberSpatialStateModel } from '../modules/spatial/room-member-spatial.model.js';
import { RoomSpatialStateModel } from '../modules/spatial/room-spatial-state.model.js';
import { spatialCommandLimiter } from '../modules/spatial/spatial-command.limiter.js';
import { spatialPublicationCoordinator } from '../modules/spatial/spatial-publication.coordinator.js';
import { resetSpatialRealtimeTrackers } from '../modules/spatial/spatial.events.js';
import { spatialService } from '../modules/spatial/spatial.service.js';
import { voicePresenceStore } from '../modules/voice/voice-presence.store.js';
import {
  broadcastRoomClosed,
  closeSocketServer,
  createSocketServer,
  getRoomDisconnectGracePeriodMs,
  getSocketServer,
  presenceManager,
  setRoomDisconnectGracePeriodMs,
} from '../realtime/index.js';
import { signAccessToken } from '../utils/jwt.js';

describe(
  'S4.3: Spatial Realtime Synchronization (Socket.IO Events, Version Ordering & Snapshot Recovery)',
  { timeout: 90000 },
  () => {
    let server: http.Server;
    let serverUrl: string;
    let fastPasswordHash: string;
    let originalGraceMs: number;
    const activeSockets: ClientSocket[] = [];

    interface TestUser {
      id: string;
      objectId: Types.ObjectId;
      username: string;
      token: string;
    }

    function createClient(token?: string): ClientSocket {
      const client = ioClient(serverUrl, {
        ...(token ? { auth: { token } } : {}),
        transports: ['websocket'],
        forceNew: true,
        reconnection: false,
      });
      activeSockets.push(client);
      return client;
    }

    function connectSocket(client: ClientSocket): Promise<void> {
      return new Promise((resolve, reject) => {
        if (client.connected) {
          resolve();
          return;
        }
        client.once('connect', () => resolve());
        client.once('connect_error', (err) => reject(err));
      });
    }

    function emitAck<T = unknown>(
      client: ClientSocket,
      event: string,
      payload: unknown
    ): Promise<SocketAckResponse<T>> {
      return new Promise((resolve) => {
        client.emit(event, payload, (ack: SocketAckResponse<T>) => resolve(ack));
      });
    }

    function waitForEvent<T = unknown>(
      client: ClientSocket,
      event: string,
      predicate?: (data: T) => boolean,
      timeoutMs = 5000
    ): Promise<T> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          client.off(event, handler);
          reject(new Error(`Timed out waiting for socket event "${event}"`));
        }, timeoutMs);

        const handler = (data: T) => {
          if (!predicate || predicate(data)) {
            clearTimeout(timer);
            client.off(event, handler);
            resolve(data);
          }
        };

        client.on(event, handler);
      });
    }

    function delay(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async function joinRoomAndCaptureSpatialSnapshot(
      client: ClientSocket,
      roomId: string,
      correlationId?: string
    ): Promise<SpatialStateSnapshotEvent> {
      const snapPromise = waitForEvent<SpatialStateSnapshotEvent>(
        client,
        SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT,
        (s) => s.roomId === roomId
      );
      const joinAck = await emitAck(client, SOCKET_EVENTS.CLIENT.ROOM_JOIN, {
        roomId,
        ...(correlationId ? { correlationId } : {}),
      });
      expect(joinAck.success).toBe(true);
      const snap = await snapPromise;
      expect(SpatialStateSnapshotEventSchema.safeParse(snap).success).toBe(true);
      return snap;
    }

    function collectForbiddenInternalKeys(value: unknown, path = 'root'): string[] {
      const forbidden = new Set([
        '_id',
        '__v',
        'lastCorrelationId',
        'lastCommandSnapshot',
        'payloadFingerprint',
      ]);
      const found: string[] = [];

      if (!value || typeof value !== 'object') {
        return found;
      }

      if (Array.isArray(value)) {
        value.forEach((item, idx) => {
          found.push(...collectForbiddenInternalKeys(item, `${path}[${idx}]`));
        });
        return found;
      }

      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        if (forbidden.has(key)) {
          found.push(`${path}.${key}`);
        }
        found.push(...collectForbiddenInternalKeys(nested, `${path}.${key}`));
      }

      return found;
    }

    async function cleanupTestData(): Promise<void> {
      const users = await UserModel.find({
        email: { $regex: /@s43-spatial-rt\.ktv$/ },
      })
        .select('_id')
        .exec();
      const userIds = users.map((u) => u._id);

      const rooms = await RoomModel.find({
        $or: [
          { name: { $regex: /^S43 Spatial RT/ } },
          ...(userIds.length > 0 ? [{ ownerId: { $in: userIds } }] : []),
        ],
      })
        .select('_id')
        .exec();
      const roomIds = rooms.map((r) => r._id);

      if (roomIds.length > 0) {
        await RoomMemberSpatialStateModel.deleteMany({ roomId: { $in: roomIds } }).exec();
        await RoomSpatialStateModel.deleteMany({ roomId: { $in: roomIds } }).exec();
        await MicOwnershipModel.deleteMany({ roomId: { $in: roomIds } }).exec();
        await RoomMembershipModel.deleteMany({ roomId: { $in: roomIds } }).exec();
        await RoomModel.deleteMany({ _id: { $in: roomIds } }).exec();
      }
      if (userIds.length > 0) {
        await RoomMemberSpatialStateModel.deleteMany({ userId: { $in: userIds } }).exec();
        await RoomMembershipModel.deleteMany({ userId: { $in: userIds } }).exec();
        await UserModel.deleteMany({ _id: { $in: userIds } }).exec();
      }
    }

    async function createTestUser(prefix: string): Promise<TestUser> {
      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const username = `${prefix}_${suffix}`.toLowerCase().slice(0, 28);
      const user = await UserModel.create({
        username,
        displayName: `User ${prefix}`,
        email: `${username}@s43-spatial-rt.ktv`,
        passwordHash: fastPasswordHash,
        role: 'user',
        status: 'active',
        avatar: `https://example.com/${username}.png`,
      });

      const token = signAccessToken({
        sub: user._id.toString(),
        username: user.username,
        role: user.role,
      });

      return {
        id: user._id.toString(),
        objectId: user._id as Types.ObjectId,
        username: user.username,
        token,
      };
    }

    async function createOpenRoomWithHost(
      host: TestUser,
      visibility: 'public' | 'private' = 'public'
    ): Promise<string> {
      const room = await roomService.create(host.id, {
        name: `S43 Spatial RT ${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        description: 'S4.3 spatial realtime integration test lounge',
        roomType: 'standard',
        visibility,
        capacity: 15,
        category: 'pop',
      });
      return room._id.toString();
    }

    async function joinMemberToRoom(roomId: string, member: TestUser): Promise<void> {
      const res = await roomService.joinRoom(roomId, member.id);
      expect(res.success).toBe(true);
    }

    beforeAll(async () => {
      await connectDatabase();
      await checkTransactionSupport();
      expect(isTransactionSupported()).toBe(true);

      await RoomMemberSpatialStateModel.syncIndexes();
      await RoomSpatialStateModel.syncIndexes();

      fastPasswordHash = await bcrypt.hash('Password123!', 4);
      originalGraceMs = getRoomDisconnectGracePeriodMs();

      const app = createApp();
      server = http.createServer(app);
      createSocketServer(server);

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as AddressInfo;
          serverUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });

      await cleanupTestData();
    });

    beforeEach(() => {
      resetSpatialRealtimeTrackers();
      resetMicBroadcastTracker();
      voicePresenceStore.clear();
      setRoomDisconnectGracePeriodMs(originalGraceMs);
    });

    afterEach(async () => {
      spatialPublicationCoordinator.setBeforeEmitHookForTests(null);
      setRoomDisconnectGracePeriodMs(originalGraceMs);

      while (activeSockets.length > 0) {
        const sock = activeSockets.pop();
        if (sock && sock.connected) {
          sock.disconnect();
        }
      }
      presenceManager.clear();
      voicePresenceStore.clear();
      resetSpatialRealtimeTrackers();
      await cleanupTestData();
    });

    afterAll(async () => {
      await closeSocketServer();
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await disconnectDatabase();
    });

    // =========================================================================
    // Authentication & Authorization (Scenarios 1–4)
    // =========================================================================
    describe('Authentication & Authorization (Scenarios 1–4)', () => {
      it('1. Unauthenticated socket cannot connect, and unjoined socket cannot mutate spatial state', async () => {
        const host = await createTestUser('s43_auth_host');
        const member = await createTestUser('s43_auth_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        // Unauthenticated socket handshake fails
        const unauthSocket = createClient();
        await expect(connectSocket(unauthSocket)).rejects.toThrow();

        // Authenticated member who has NOT joined room:<roomId> channel cannot mutate
        const unjoinedMemberSocket = createClient(member.token);
        await connectSocket(unjoinedMemberSocket);

        const rejectedPromise = waitForEvent<SpatialCommandRejectedEvent>(
          unjoinedMemberSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED
        );
        const moveAck = await emitAck(unjoinedMemberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 4, row: 8 },
          clientSeq: 1,
          correlationId: 'unjoined_move_1',
        });

        expect(moveAck.success).toBe(false);
        expect(moveAck.error?.code).toBe('FORBIDDEN_NOT_IN_ROOM');

        const rejected = await rejectedPromise;
        expect(SpatialCommandRejectedEventSchema.safeParse(rejected).success).toBe(true);
        expect(rejected.code).toBe('FORBIDDEN_NOT_IN_ROOM');
      });

      it('2. Non-member cannot join spatial state for a room they have not joined', async () => {
        const host = await createTestUser('s43_nm_host');
        const outsider = await createTestUser('s43_nm_outsider');
        const privateRoomId = await createOpenRoomWithHost(host, 'private');
        const publicRoomId = await createOpenRoomWithHost(host, 'public');

        const outsiderSocket = createClient(outsider.token);
        await connectSocket(outsiderSocket);

        // Private room: room:join itself is rejected
        const privJoinAck = await emitAck(outsiderSocket, SOCKET_EVENTS.CLIENT.ROOM_JOIN, {
          roomId: privateRoomId,
        });
        expect(privJoinAck.success).toBe(false);
        expect(privJoinAck.error?.code).toBe('FORBIDDEN_PRIVATE_ROOM');

        // Public room: viewer can join presence channel, but receives NO spatial:state:snapshot
        // and no RoomMemberSpatialState document is created for them
        let receivedSpatialSnapshot = false;
        outsiderSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT, () => {
          receivedSpatialSnapshot = true;
        });

        const pubJoinAck = await emitAck(outsiderSocket, SOCKET_EVENTS.CLIENT.ROOM_JOIN, {
          roomId: publicRoomId,
        });
        expect(pubJoinAck.success).toBe(true);
        await delay(80);
        expect(receivedSpatialSnapshot).toBe(false);

        const outsiderSpatialDoc = await RoomMemberSpatialStateModel.findOne({
          roomId: new Types.ObjectId(publicRoomId),
          userId: outsider.objectId,
        }).exec();
        expect(outsiderSpatialDoc).toBeNull();
      });

      it('3. Non-member cannot emit SPATIAL_STATE_REQUEST, SPATIAL_MOVE, SPATIAL_SEAT_OCCUPY, or SPATIAL_SEAT_VACATE', async () => {
        const host = await createTestUser('s43_nmcmd_host');
        const outsider = await createTestUser('s43_nmcmd_out');
        const roomId = await createOpenRoomWithHost(host, 'public');

        const hostSocket = createClient(host.token);
        const outsiderSocket = createClient(outsider.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(outsiderSocket)]);

        const initialSnap = await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);

        // Outsider subscribes as public viewer (not an active member)
        const joinAck = await emitAck(outsiderSocket, SOCKET_EVENTS.CLIENT.ROOM_JOIN, { roomId });
        expect(joinAck.success).toBe(true);

        const hostBroadcasts: unknown[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, (e) => hostBroadcasts.push(e));
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED, (e) => hostBroadcasts.push(e));
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_STOOD, (e) => hostBroadcasts.push(e));

        const rejections: SpatialCommandRejectedEvent[] = [];
        outsiderSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED, (e) =>
          rejections.push(e)
        );

        const reqAck = await emitAck(
          outsiderSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
          { roomId, correlationId: 'nm_req' }
        );
        const moveAck = await emitAck(outsiderSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 4, row: 8 },
          clientSeq: 1,
          correlationId: 'nm_move',
        });
        const occAck = await emitAck(outsiderSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_1',
          clientSeq: 2,
          correlationId: 'nm_occ',
        });
        const vacAck = await emitAck(outsiderSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_VACATE, {
          roomId,
          clientSeq: 3,
          correlationId: 'nm_vac',
        });

        for (const ack of [reqAck, moveAck, occAck, vacAck]) {
          expect(ack.success).toBe(false);
          expect(ack.error?.code).toBe('FORBIDDEN_NOT_MEMBER');
        }

        await delay(50);
        expect(rejections).toHaveLength(4);
        expect(rejections.every((r) => r.code === 'FORBIDDEN_NOT_MEMBER')).toBe(true);
        expect(hostBroadcasts).toHaveLength(0);

        const coordAfter = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        expect(coordAfter?.spatialVersion).toBe(initialSnap.spatialVersion);
      });

      it("4. User cannot mutate another member's state and spam bursts are rate-limited", async () => {
        const host = await createTestUser('s43_tamper_host');
        const member = await createTestUser('s43_tamper_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);

        const hostSnap = await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(memberSocket, roomId);
        const hostInitialAvatar = hostSnap.avatars.find((a) => a.userId === host.id)!;

        // Member attempts cross-user tampering by passing host.id as userId / targetUserId
        const forgedMoveRej = waitForEvent<SpatialCommandRejectedEvent>(
          memberSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED,
          (e) => e.correlationId === 'forged_1'
        );
        const forgedMoveAck = await emitAck(memberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          userId: host.id,
          destination: { col: 4, row: 8 },
          clientSeq: 1,
          correlationId: 'forged_1',
        });
        expect(forgedMoveAck.success).toBe(false);
        expect(forgedMoveAck.error?.code).toBe('FORBIDDEN_ACTOR_MISMATCH');
        expect((await forgedMoveRej).code).toBe('FORBIDDEN_ACTOR_MISMATCH');

        const forgedSeatAck = await emitAck(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            targetUserId: host.id,
            seatId: 'seat_vip_1',
            clientSeq: 1,
            correlationId: 'forged_2',
          }
        );
        expect(forgedSeatAck.success).toBe(false);
        expect(forgedSeatAck.error?.code).toBe('FORBIDDEN_ACTOR_MISMATCH');

        // Verify host spatial state was untouched
        const hostDoc = await RoomMemberSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
          userId: host.objectId,
        }).exec();
        expect(hostDoc?.memberVersion).toBe(hostInitialAvatar.memberVersion);
        expect({
          col: hostDoc?.position.col,
          row: hostDoc?.position.row,
          elevation: hostDoc?.position.elevation,
        }).toEqual(hostInitialAvatar.position);

        // Verify rate limiter blocks excessive mutation bursts (>10 rapid moves) while allowing state requests
        const burstAcks: SocketAckResponse[] = [];
        for (let i = 1; i <= 12; i++) {
          const ack = await emitAck(memberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
            roomId,
            destination: { col: i % 2 === 0 ? 4 : 5, row: 8 },
            clientSeq: i,
            correlationId: `burst_${i}`,
          });
          burstAcks.push(ack);
        }
        expect(burstAcks.some((a) => !a.success && a.error?.code === 'RATE_LIMIT_EXCEEDED')).toBe(
          true
        );

        // Snapshot request remains available even while rate-limited
        const recoveryAck = await emitAck<RoomSpatialSnapshotDto>(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
          { roomId, correlationId: 'rate_limit_recover' }
        );
        expect(recoveryAck.success).toBe(true);
        spatialCommandLimiter.clear();
      });
    });

    // =========================================================================
    // Snapshot & Basic Realtime Events (Scenarios 5–10)
    // =========================================================================
    describe('Snapshot & Basic Realtime Events (Scenarios 5–10)', () => {
      it('5 & 6. Room join and explicit SPATIAL_STATE_REQUEST deliver authoritative SPATIAL_STATE_SNAPSHOT', async () => {
        const host = await createTestUser('s43_snap_host');
        const member = await createTestUser('s43_snap_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);

        const joinSnapHost = await joinRoomAndCaptureSpatialSnapshot(
          hostSocket,
          roomId,
          'join_corr_h'
        );
        const joinSnapMember = await joinRoomAndCaptureSpatialSnapshot(
          memberSocket,
          roomId,
          'join_corr_m'
        );

        expect(joinSnapHost.correlationId).toBe('join_corr_h');
        expect(joinSnapMember.correlationId).toBe('join_corr_m');
        expect(joinSnapMember.avatars).toHaveLength(2);
        expect(joinSnapMember.seats).toHaveLength(7);

        for (const avatar of joinSnapMember.avatars) {
          expect(isTileWalkable(LOUNGE_S1_12X12_LAYOUT, avatar.position.col, avatar.position.row)).toBe(
            true
          );
          expect(avatar.posture).toBe('standing');
          expect(avatar.seatId).toBeNull();
        }

        // Scenario 6: Explicit SPATIAL_STATE_REQUEST
        const explicitSnapPromise = waitForEvent<SpatialStateSnapshotEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT,
          (s) => s.correlationId === 'explicit_req_1'
        );
        const reqAck = await emitAck<RoomSpatialSnapshotDto>(
          hostSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
          { roomId, correlationId: 'explicit_req_1' }
        );
        expect(reqAck.success).toBe(true);
        const explicitSnap = await explicitSnapPromise;
        expect(explicitSnap.spatialVersion).toBe(joinSnapMember.spatialVersion);
        expect(explicitSnap.avatars).toHaveLength(2);
      });

      it('7 & 8. Valid SPATIAL_MOVE broadcasts SPATIAL_MEMBER_MOVED; invalid SPATIAL_MOVE emits SPATIAL_COMMAND_REJECTED only', async () => {
        const host = await createTestUser('s43_mv_host');
        const member = await createTestUser('s43_mv_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);

        const baseSnap = await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(memberSocket, roomId);

        // Scenario 7: Valid move to (4, 8)
        const hostObservedMove = waitForEvent<SpatialMemberMovedEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED,
          (e) => e.correlationId === 'valid_move_1'
        );
        const memberObservedMove = waitForEvent<SpatialMemberMovedEvent>(
          memberSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED,
          (e) => e.correlationId === 'valid_move_1'
        );

        const moveAck = await emitAck<SpatialMoveResultDto>(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 4, row: 8 },
            clientSeq: 1,
            correlationId: 'valid_move_1',
          }
        );

        expect(moveAck.success).toBe(true);
        const [evHost, evMember] = await Promise.all([hostObservedMove, memberObservedMove]);
        expect(SpatialMemberMovedEventSchema.safeParse(evHost).success).toBe(true);
        expect(evHost).toEqual(evMember);
        expect(evHost.userId).toBe(member.id);
        expect(evHost.to).toEqual({ col: 4, row: 8, elevation: 0 });
        expect(evHost.spatialVersion).toBe(baseSnap.spatialVersion + 1);
        expect(evHost.memberVersion).toBe(2);
        expect(evHost.memberState.lastClientSeq).toBe(1);

        // Scenario 8: Invalid move to restricted stage tile (5, 2) emits SPATIAL_COMMAND_REJECTED and ZERO room broadcasts
        let unexpectedBroadcast = false;
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, () => {
          unexpectedBroadcast = true;
        });

        const rejectedPromise = waitForEvent<SpatialCommandRejectedEvent>(
          memberSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED,
          (e) => e.correlationId === 'invalid_stage_move'
        );

        const invalidAck = await emitAck(memberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 5, row: 2 },
          clientSeq: 2,
          correlationId: 'invalid_stage_move',
        });

        expect(invalidAck.success).toBe(false);
        expect(invalidAck.error?.code).toBe('TILE_NOT_WALKABLE');
        const rejectedEv = await rejectedPromise;
        expect(rejectedEv.code).toBe('TILE_NOT_WALKABLE');
        expect(rejectedEv.command).toBe('spatial:move');

        await delay(50);
        expect(unexpectedBroadcast).toBe(false);

        const coordDoc = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        expect(coordDoc?.spatialVersion).toBe(evHost.spatialVersion);
      });

      it('9 & 10. Valid SPATIAL_SEAT_OCCUPY (including seat swap) and SPATIAL_SEAT_VACATE persist and broadcast', async () => {
        const host = await createTestUser('s43_seat_host');
        const member = await createTestUser('s43_seat_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);

        const baseSnap = await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(memberSocket, roomId);

        // Scenario 9a: Occupy seat_vip_1
        const seatedPromise = waitForEvent<SpatialMemberSeatedEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED,
          (e) => e.correlationId === 'occ_vip_1'
        );
        const occAck = await emitAck<SpatialSeatResultDto>(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            seatId: 'seat_vip_1',
            clientSeq: 1,
            correlationId: 'occ_vip_1',
          }
        );
        expect(occAck.success).toBe(true);
        const seatedEv = await seatedPromise;
        expect(SpatialMemberSeatedEventSchema.safeParse(seatedEv).success).toBe(true);
        expect(seatedEv.seatId).toBe('seat_vip_1');
        expect(seatedEv.previousSeatId).toBeNull();
        expect(seatedEv.memberState.posture).toBe('sitting');
        expect(seatedEv.memberState.seatId).toBe('seat_vip_1');
        expect(seatedEv.spatialVersion).toBe(baseSnap.spatialVersion + 1);

        // Scenario 9b: Atomic swap from seat_vip_1 -> seat_vip_2
        const swapPromise = waitForEvent<SpatialMemberSeatedEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED,
          (e) => e.correlationId === 'swap_vip_2'
        );
        const swapAck = await emitAck<SpatialSeatResultDto>(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            seatId: 'seat_vip_2',
            clientSeq: 2,
            correlationId: 'swap_vip_2',
          }
        );
        expect(swapAck.success).toBe(true);
        const swapEv = await swapPromise;
        expect(swapEv.seatId).toBe('seat_vip_2');
        expect(swapEv.previousSeatId).toBe('seat_vip_1');
        expect(swapEv.spatialVersion).toBe(seatedEv.spatialVersion + 1);

        // Scenario 10: Vacate seat_vip_2 -> SPATIAL_MEMBER_STOOD onto entryTile
        const stoodPromise = waitForEvent<SpatialMemberStoodEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_STOOD,
          (e) => e.correlationId === 'vac_vip_2'
        );
        const vacAck = await emitAck<SpatialSeatResultDto>(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_VACATE,
          {
            roomId,
            seatId: 'seat_vip_2',
            clientSeq: 3,
            correlationId: 'vac_vip_2',
          }
        );
        expect(vacAck.success).toBe(true);
        const stoodEv = await stoodPromise;
        expect(SpatialMemberStoodEventSchema.safeParse(stoodEv).success).toBe(true);
        expect(stoodEv.seatId).toBeNull();
        expect(stoodEv.previousSeatId).toBe('seat_vip_2');
        expect(stoodEv.memberState.posture).toBe('standing');
        expect(stoodEv.memberState.position.elevation).toBe(0);
        expect(
          isTileWalkable(
            LOUNGE_S1_12X12_LAYOUT,
            stoodEv.memberState.position.col,
            stoodEv.memberState.position.row
          )
        ).toBe(true);
        expect(stoodEv.spatialVersion).toBe(swapEv.spatialVersion + 1);
      });
    });

    // =========================================================================
    // Sequence, Idempotency & Multi-Tab (Scenarios 11–14)
    // =========================================================================
    describe('Sequence, Idempotency & Multi-Tab (Scenarios 11–14)', () => {
      it('11 & 12. Duplicate correlationId returns cached result idempotently; reusing correlationId with different payload rejects with CORRELATION_ID_CONFLICT', async () => {
        const host = await createTestUser('s43_idem_host');
        const member = await createTestUser('s43_idem_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);

        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(memberSocket, roomId);

        const observedMoves: SpatialMemberMovedEvent[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, (e) => observedMoves.push(e));

        const firstAck = await emitAck<SpatialMoveResultDto>(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 4, row: 8 },
            clientSeq: 1,
            correlationId: 'corr_idem_1',
          }
        );
        expect(firstAck.success).toBe(true);
        await delay(40);
        expect(observedMoves).toHaveLength(1);

        // Scenario 11: Exact retry with same correlationId returns cached result without mutating or re-broadcasting
        const replayAck = await emitAck<SpatialMoveResultDto>(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 4, row: 8 },
            clientSeq: 1,
            correlationId: 'corr_idem_1',
          }
        );
        expect(replayAck.success).toBe(true);
        expect(replayAck.data?.spatialVersion).toBe(firstAck.data?.spatialVersion);
        expect(replayAck.data?.memberVersion).toBe(firstAck.data?.memberVersion);
        await delay(40);
        expect(observedMoves).toHaveLength(1);

        // Scenario 12a: Reusing same correlationId with a different destination
        const conflictMoveRej = waitForEvent<SpatialCommandRejectedEvent>(
          memberSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED,
          (e) => e.correlationId === 'corr_idem_1' && e.command === 'spatial:move'
        );
        const conflictMoveAck = await emitAck(memberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 5, row: 8 },
          clientSeq: 2,
          correlationId: 'corr_idem_1',
        });
        expect(conflictMoveAck.success).toBe(false);
        expect(conflictMoveAck.error?.code).toBe('CORRELATION_ID_CONFLICT');
        expect((await conflictMoveRej).code).toBe('CORRELATION_ID_CONFLICT');

        // Scenario 12b: Reusing same correlationId across a different command type (occupySeat)
        const conflictSeatAck = await emitAck(
          memberSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            seatId: 'seat_vip_1',
            clientSeq: 2,
            correlationId: 'corr_idem_1',
          }
        );
        expect(conflictSeatAck.success).toBe(false);
        expect(conflictSeatAck.error?.code).toBe('CORRELATION_ID_CONFLICT');
      });

      it('13 & 14. Stale clientSeq rejects with STALE_CLIENT_SEQUENCE metadata, and two tabs for the same user reconcile cleanly', async () => {
        const host = await createTestUser('s43_tab_host');
        const member = await createTestUser('s43_tab_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const tab1Socket = createClient(member.token);
        const tab2Socket = createClient(member.token);
        await Promise.all([
          connectSocket(hostSocket),
          connectSocket(tab1Socket),
          connectSocket(tab2Socket),
        ]);

        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(tab1Socket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(tab2Socket, roomId);

        // Both Tab 1 and Tab 2 observe lastClientSeq = 0, memberVersion = 1.
        // Tab 1 moves with clientSeq: 1 -> succeeds, and Tab 2 also receives SPATIAL_MEMBER_MOVED!
        const tab2ObservedTab1Move = waitForEvent<SpatialMemberMovedEvent>(
          tab2Socket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED,
          (e) => e.correlationId === 'tab1_seq1'
        );

        const tab1Ack = await emitAck<SpatialMoveResultDto>(
          tab1Socket,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 4, row: 8 },
            clientSeq: 1,
            correlationId: 'tab1_seq1',
          }
        );
        expect(tab1Ack.success).toBe(true);
        const tab2LiveUpdate = await tab2ObservedTab1Move;
        expect(tab2LiveUpdate.memberVersion).toBe(2);

        // Scenario 13 & 14: Uncoordinated Tab 2 tries stale clientSeq: 1 -> rejected with STALE_CLIENT_SEQUENCE + reconciliation hints
        const staleRejectedPromise = waitForEvent<SpatialCommandRejectedEvent>(
          tab2Socket,
          SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED,
          (e) => e.correlationId === 'tab2_stale_seq1'
        );
        const tab2StaleAck = await emitAck(tab2Socket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 5, row: 8 },
          clientSeq: 1,
          correlationId: 'tab2_stale_seq1',
        });
        expect(tab2StaleAck.success).toBe(false);
        expect(tab2StaleAck.error?.code).toBe('STALE_CLIENT_SEQUENCE');

        const staleRejected = await staleRejectedPromise;
        expect(staleRejected.code).toBe('STALE_CLIENT_SEQUENCE');
        expect(staleRejected.syncRequired).toBe(true);
        expect(staleRejected.latestLastClientSeq).toBe(1);
        expect(staleRejected.latestMemberVersion).toBe(2);

        // Also verify stale expectedMemberVersion returns STALE_MEMBER_VERSION
        const staleVerAck = await emitAck(tab2Socket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 5, row: 8 },
          clientSeq: 2,
          expectedMemberVersion: 1,
          correlationId: 'tab2_stale_ver',
        });
        expect(staleVerAck.success).toBe(false);
        expect(staleVerAck.error?.code).toBe('STALE_MEMBER_VERSION');

        // Tab 2 reconciles using latestLastClientSeq + 1 and latestMemberVersion -> succeeds cleanly!
        const reconciledAck = await emitAck<SpatialMoveResultDto>(
          tab2Socket,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 5, row: 8 },
            clientSeq: (staleRejected.latestLastClientSeq ?? 1) + 1,
            expectedMemberVersion: staleRejected.latestMemberVersion,
            correlationId: 'tab2_reconciled_seq2',
          }
        );
        expect(reconciledAck.success).toBe(true);
        expect(reconciledAck.data?.to).toEqual({ col: 5, row: 8, elevation: 0 });
        expect(reconciledAck.data?.memberVersion).toBe(3);
      });
    });

    // =========================================================================
    // Snapshot Recovery & Reconnect (Scenarios 15–18)
    // =========================================================================
    describe('Snapshot Recovery & Reconnect (Scenarios 15–18)', () => {
      it('15 & 16. Reload/reconnect restores saved standing position and saved seated state via snapshot', async () => {
        const host = await createTestUser('s43_rec_host');
        const stander = await createTestUser('s43_rec_stand');
        const sitter = await createTestUser('s43_rec_sit');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, stander);
        await joinMemberToRoom(roomId, sitter);

        let standerSocket = createClient(stander.token);
        let sitterSocket = createClient(sitter.token);
        await Promise.all([connectSocket(standerSocket), connectSocket(sitterSocket)]);
        await joinRoomAndCaptureSpatialSnapshot(standerSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sitterSocket, roomId);

        // Stander moves to (6, 8); Sitter occupies seat_sofa_main_2
        const moveAck = await emitAck<SpatialMoveResultDto>(
          standerSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 6, row: 8 },
            clientSeq: 1,
            correlationId: 'rec_move_1',
          }
        );
        expect(moveAck.success).toBe(true);

        const sitAck = await emitAck<SpatialSeatResultDto>(
          sitterSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            seatId: 'seat_sofa_main_2',
            clientSeq: 1,
            correlationId: 'rec_sit_1',
          }
        );
        expect(sitAck.success).toBe(true);

        // Simulate browser reload: disconnect both sockets completely, then connect fresh sockets
        standerSocket.disconnect();
        sitterSocket.disconnect();
        await delay(50);

        standerSocket = createClient(stander.token);
        sitterSocket = createClient(sitter.token);
        await Promise.all([connectSocket(standerSocket), connectSocket(sitterSocket)]);

        const recoveredStanderSnap = await joinRoomAndCaptureSpatialSnapshot(standerSocket, roomId);
        const recoveredSitterSnap = await joinRoomAndCaptureSpatialSnapshot(sitterSocket, roomId);

        const standerAvatar = recoveredStanderSnap.avatars.find((a) => a.userId === stander.id)!;
        expect(standerAvatar.position).toEqual({ col: 6, row: 8, elevation: 0 });
        expect(standerAvatar.posture).toBe('standing');
        expect(standerAvatar.seatId).toBeNull();
        expect(standerAvatar.lastClientSeq).toBe(1);

        const sitterAvatar = recoveredSitterSnap.avatars.find((a) => a.userId === sitter.id)!;
        expect(sitterAvatar.posture).toBe('sitting');
        expect(sitterAvatar.seatId).toBe('seat_sofa_main_2');
        expect(sitterAvatar.position.elevation).toBe(6);

        const sofaSeat = recoveredSitterSnap.seats.find((s) => s.id === 'seat_sofa_main_2')!;
        expect(sofaSeat.occupiedBy).toBe(sitter.id);
      });

      it('17 & 18. Snapshot excludes departed/kicked members and strips all internal persistence/replay-cache fields', async () => {
        const host = await createTestUser('s43_san_host');
        const leaver = await createTestUser('s43_san_leave');
        const kicked = await createTestUser('s43_san_kick');
        const stayer = await createTestUser('s43_san_stay');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, leaver);
        await joinMemberToRoom(roomId, kicked);
        await joinMemberToRoom(roomId, stayer);

        const hostSocket = createClient(host.token);
        const leaverSocket = createClient(leaver.token);
        const kickedSocket = createClient(kicked.token);
        const stayerSocket = createClient(stayer.token);
        await Promise.all([
          connectSocket(hostSocket),
          connectSocket(leaverSocket),
          connectSocket(kickedSocket),
          connectSocket(stayerSocket),
        ]);

        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(leaverSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(kickedSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(stayerSocket, roomId);

        // Leaver occupies seat_vip_1, kicked occupies seat_vip_2, stayer moves & occupies seat_vip_3
        await emitAck(leaverSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_1',
          clientSeq: 1,
          correlationId: 'san_l_occ',
        });
        await emitAck(kickedSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_2',
          clientSeq: 1,
          correlationId: 'san_k_occ',
        });

        const stayerMovedPromise = waitForEvent<SpatialMemberMovedEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED,
          (e) => e.correlationId === 'san_s_mv'
        );
        await emitAck(stayerSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 4, row: 8 },
          clientSeq: 1,
          correlationId: 'san_s_mv',
        });
        const stayerMovedEv = await stayerMovedPromise;

        const stayerSeatedPromise = waitForEvent<SpatialMemberSeatedEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED,
          (e) => e.correlationId === 'san_s_occ'
        );
        await emitAck(stayerSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_3',
          clientSeq: 2,
          correlationId: 'san_s_occ',
        });
        const stayerSeatedEv = await stayerSeatedPromise;

        // Leaver leaves explicitly; Kicked is kicked by host
        expect((await roomService.leaveRoom(roomId, leaver.id)).success).toBe(true);
        expect((await roomService.kickMember(roomId, host.id, kicked.id, 'Kicked')).success).toBe(
          true
        );

        const snapPromise = waitForEvent<SpatialStateSnapshotEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT,
          (s) => s.correlationId === 'san_snap_check'
        );
        const snapAck = await emitAck<RoomSpatialSnapshotDto>(
          hostSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
          { roomId, correlationId: 'san_snap_check' }
        );
        expect(snapAck.success).toBe(true);
        const snapEv = await snapPromise;

        // Scenario 17: Only host and stayer appear; vacated seats are null
        expect(snapEv.avatars.map((a) => a.userId).sort()).toEqual([host.id, stayer.id].sort());
        expect(snapEv.seats.find((s) => s.id === 'seat_vip_1')?.occupiedBy).toBeNull();
        expect(snapEv.seats.find((s) => s.id === 'seat_vip_2')?.occupiedBy).toBeNull();
        expect(snapEv.seats.find((s) => s.id === 'seat_vip_3')?.occupiedBy).toBe(stayer.id);

        // Scenario 18: Zero internal persistence/replay-cache fields leaked on snapshots or delta events
        expect(collectForbiddenInternalKeys(snapEv)).toEqual([]);
        expect(collectForbiddenInternalKeys(snapAck.data)).toEqual([]);
        expect(collectForbiddenInternalKeys(stayerMovedEv)).toEqual([]);
        expect(collectForbiddenInternalKeys(stayerSeatedEv)).toEqual([]);
      });
    });

    // =========================================================================
    // Version Ordering & Publication Safety (Scenarios 19–24)
    // =========================================================================
    describe('Version Ordering & Publication Safety (Scenarios 19–24)', () => {
      it('19. Aborted/rejected seat contention emits zero SPATIAL_MEMBER_SEATED for loser', async () => {
        const host = await createTestUser('s43_race_host');
        const memA = await createTestUser('s43_race_a');
        const memB = await createTestUser('s43_race_b');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, memA);
        await joinMemberToRoom(roomId, memB);

        const hostSocket = createClient(host.token);
        const sockA = createClient(memA.token);
        const sockB = createClient(memB.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(sockA), connectSocket(sockB)]);
        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockA, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockB, roomId);

        const seatedBroadcasts: SpatialMemberSeatedEvent[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED, (e) => seatedBroadcasts.push(e));

        const [ackA, ackB] = await Promise.all([
          emitAck<SpatialSeatResultDto>(sockA, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
            roomId,
            seatId: 'seat_vip_4',
            clientSeq: 1,
            correlationId: 'race_a',
          }),
          emitAck<SpatialSeatResultDto>(sockB, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
            roomId,
            seatId: 'seat_vip_4',
            clientSeq: 1,
            correlationId: 'race_b',
          }),
        ]);

        await delay(50);

        const winners = [ackA, ackB].filter((a) => a.success);
        const losers = [ackA, ackB].filter((a) => !a.success);
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]!.error?.code).toBe('SEAT_ALREADY_OCCUPIED');

        // Strictly 1 SPATIAL_MEMBER_SEATED broadcast, belonging to the winner
        expect(seatedBroadcasts).toHaveLength(1);
        expect(seatedBroadcasts[0]!.userId).toBe(winners[0]!.data?.userId);
      });

      it('20. Concurrent moves from multiple members emit strictly increasing spatialVersion', async () => {
        const host = await createTestUser('s43_conc_host');
        const memA = await createTestUser('s43_conc_a');
        const memB = await createTestUser('s43_conc_b');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, memA);
        await joinMemberToRoom(roomId, memB);

        const hostSocket = createClient(host.token);
        const sockA = createClient(memA.token);
        const sockB = createClient(memB.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(sockA), connectSocket(sockB)]);
        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockA, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockB, roomId);

        const observedMoves: SpatialMemberMovedEvent[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, (e) => observedMoves.push(e));

        const results = await Promise.all([
          emitAck<SpatialMoveResultDto>(hostSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
            roomId,
            destination: { col: 3, row: 8 },
            clientSeq: 1,
            correlationId: 'conc_h_1',
          }),
          emitAck<SpatialMoveResultDto>(sockA, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
            roomId,
            destination: { col: 4, row: 8 },
            clientSeq: 1,
            correlationId: 'conc_a_1',
          }),
          emitAck<SpatialMoveResultDto>(sockB, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
            roomId,
            destination: { col: 5, row: 8 },
            clientSeq: 1,
            correlationId: 'conc_b_1',
          }),
        ]);

        expect(results.every((r) => r.success)).toBe(true);
        await delay(50);

        expect(observedMoves.length).toBeGreaterThanOrEqual(1);
        for (let i = 1; i < observedMoves.length; i++) {
          expect(observedMoves[i]!.spatialVersion).toBeGreaterThan(
            observedMoves[i - 1]!.spatialVersion
          );
        }
      });

      it('21. Out-of-order handler completion suppresses stale version and never overwrites newer state', async () => {
        const host = await createTestUser('s43_ooo_host');
        const memA = await createTestUser('s43_ooo_a');
        const memB = await createTestUser('s43_ooo_b');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, memA);
        await joinMemberToRoom(roomId, memB);

        const hostSocket = createClient(host.token);
        const sockA = createClient(memA.token);
        const sockB = createClient(memB.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(sockA), connectSocket(sockB)]);
        const baseSnap = await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockA, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockB, roomId);

        const expectedFirstVersion = baseSnap.spatialVersion + 1;
        const expectedSecondVersion = baseSnap.spatialVersion + 2;

        let releaseFirstEvent!: () => void;
        const firstEventGate = new Promise<void>((resolve) => {
          releaseFirstEvent = resolve;
        });
        let notifyFirstEnteredHook!: () => void;
        const firstEnteredHook = new Promise<void>((resolve) => {
          notifyFirstEnteredHook = resolve;
        });

        spatialPublicationCoordinator.setBeforeEmitHookForTests(async ({ payload }) => {
          if (payload.spatialVersion === expectedFirstVersion) {
            notifyFirstEnteredHook();
            await firstEventGate;
          }
        });

        const wireTimeline: Array<{ type: string; version?: number }> = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, (e: SpatialMemberMovedEvent) => {
          wireTimeline.push({ type: 'moved', version: e.spatialVersion });
        });
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED, (e: SpatialSyncRequiredEvent) => {
          wireTimeline.push({ type: 'sync_required', version: e.latestSpatialVersion });
        });

        // 1. Trigger memA move -> commits expectedFirstVersion in DB, pauses at beforeEmitHook
        const ackAPromise = emitAck<SpatialMoveResultDto>(
          sockA,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 4, row: 8 },
            clientSeq: 1,
            correlationId: 'ooo_first',
          }
        );

        await firstEnteredHook;

        // 2. Trigger memB move -> commits expectedSecondVersion and publishes BEFORE expectedFirstVersion!
        const ackB = await emitAck<SpatialMoveResultDto>(sockB, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 5, row: 8 },
          clientSeq: 1,
          correlationId: 'ooo_second',
        });
        expect(ackB.success).toBe(true);
        expect(ackB.data?.spatialVersion).toBe(expectedSecondVersion);

        // 3. Release delayed expectedFirstVersion handler -> must be suppressed as stale!
        releaseFirstEvent();
        const ackA = await ackAPromise;
        expect(ackA.success).toBe(true);
        expect(ackA.data?.spatialVersion).toBe(expectedFirstVersion);

        await delay(60);
        spatialPublicationCoordinator.setBeforeEmitHookForTests(null);

        const movedVersions = wireTimeline
          .filter((item) => item.type === 'moved')
          .map((item) => item.version!);
        expect(movedVersions).toEqual([expectedSecondVersion]);
        expect(wireTimeline.some((item) => item.type === 'sync_required')).toBe(true);
      });

      it('22. Post-commit Socket.IO broadcast failure preserves DB commit and recovers via SPATIAL_STATE_REQUEST', async () => {
        const host = await createTestUser('s43_fail_host');
        const member = await createTestUser('s43_fail_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);
        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(memberSocket, roomId);

        const io = getSocketServer()!;
        const originalTo = io.to.bind(io);
        let injectedOnce = false;

        // Simulate transient Socket.IO emit failure on the first SPATIAL_MEMBER_MOVED broadcast
        (io as unknown as { to: typeof io.to }).to = ((channel: string | string[]) => {
          const operator = originalTo(channel);
          const origEmit = operator.emit.bind(operator);
          return new Proxy(operator, {
            get(target, prop, receiver) {
              if (prop === 'emit') {
                return (ev: string, ...args: unknown[]) => {
                  if (!injectedOnce && ev === SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED) {
                    injectedOnce = true;
                    throw new Error('Simulated Socket.IO adapter broadcast failure');
                  }
                  return origEmit(ev, ...args);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        }) as typeof io.to;

        try {
          const syncRequiredPromise = waitForEvent<SpatialSyncRequiredEvent>(
            hostSocket,
            SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED,
            (e) => e.roomId === roomId
          );

          const moveAck = await emitAck<SpatialMoveResultDto>(
            memberSocket,
            SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
            {
              roomId,
              destination: { col: 4, row: 8 },
              clientSeq: 1,
              correlationId: 'fail_pub_move_1',
            }
          );

          // Transaction committed -> command ack still succeeds!
          expect(moveAck.success).toBe(true);
          expect(moveAck.data?.to).toEqual({ col: 4, row: 8, elevation: 0 });

          const syncEv = await syncRequiredPromise;
          expect(SpatialSyncRequiredEventSchema.safeParse(syncEv).success).toBe(true);
          expect(syncEv.reason).toBe('PUBLICATION_FAILURE_RECOVERY');
        } finally {
          (io as unknown as { to: typeof io.to }).to = originalTo;
        }

        // Client recovers committed state cleanly via SPATIAL_STATE_REQUEST
        const recoveryAck = await emitAck<RoomSpatialSnapshotDto>(
          hostSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
          { roomId, correlationId: 'recover_after_pub_fail' }
        );
        expect(recoveryAck.success).toBe(true);
        const memberAvatar = recoveryAck.data?.avatars.find((a) => a.userId === member.id);
        expect(memberAvatar?.position).toEqual({ col: 4, row: 8, elevation: 0 });
      });

      it('23 & 24. Version gap triggers SPATIAL_SYNC_REQUIRED and client version-ordered reducer converges to authoritative snapshot', async () => {
        const host = await createTestUser('s43_gap_host');
        const memA = await createTestUser('s43_gap_a');
        const memB = await createTestUser('s43_gap_b');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, memA);
        await joinMemberToRoom(roomId, memB);

        const hostSocket = createClient(host.token);
        const sockA = createClient(memA.token);
        const sockB = createClient(memB.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(sockA), connectSocket(sockB)]);

        const initialSnap = await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockA, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockB, roomId);

        // Client-side version-ordered state fixture (Scenario 24)
        const clientState = {
          spatialVersion: initialSnap.spatialVersion,
          avatars: new Map<string, RoomMemberSpatialState>(
            initialSnap.avatars.map((a) => [
              a.userId,
              {
                roomId: a.roomId,
                userId: a.userId,
                position: a.position,
                direction: a.direction,
                posture: a.posture,
                seatId: a.seatId,
                memberVersion: a.memberVersion,
                lastClientSeq: a.lastClientSeq,
                updatedAt: a.updatedAt,
              },
            ])
          ),
          seats: new Map<string, RoomSeatDto>(initialSnap.seats.map((s) => [s.id, { ...s }])),
          syncTriggeredCount: 0,
        };

        const applySnapshot = (snap: RoomSpatialSnapshotDto) => {
          if (snap.spatialVersion < clientState.spatialVersion) return;
          clientState.spatialVersion = snap.spatialVersion;
          clientState.avatars.clear();
          for (const a of snap.avatars) {
            clientState.avatars.set(a.userId, {
              roomId: a.roomId,
              userId: a.userId,
              position: a.position,
              direction: a.direction,
              posture: a.posture,
              seatId: a.seatId,
              memberVersion: a.memberVersion,
              lastClientSeq: a.lastClientSeq,
              updatedAt: a.updatedAt,
            });
          }
          clientState.seats.clear();
          for (const s of snap.seats) {
            clientState.seats.set(s.id, { ...s });
          }
        };

        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT, (snap: SpatialStateSnapshotEvent) => {
          applySnapshot(snap);
        });

        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, (ev: SpatialMemberMovedEvent) => {
          if (ev.spatialVersion <= clientState.spatialVersion) return;
          clientState.spatialVersion = ev.spatialVersion;
          clientState.avatars.set(ev.userId, ev.memberState);
          if (ev.vacatedSeatId) {
            const seat = clientState.seats.get(ev.vacatedSeatId);
            if (seat && seat.occupiedBy === ev.userId) seat.occupiedBy = null;
          }
        });

        hostSocket.on(
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED,
          (ev: SpatialMemberSeatedEvent) => {
            if (ev.spatialVersion <= clientState.spatialVersion) return;
            clientState.spatialVersion = ev.spatialVersion;
            clientState.avatars.set(ev.userId, ev.memberState);
            if (ev.previousSeatId) {
              const prev = clientState.seats.get(ev.previousSeatId);
              if (prev && prev.occupiedBy === ev.userId) prev.occupiedBy = null;
            }
            const next = clientState.seats.get(ev.seatId);
            if (next) next.occupiedBy = ev.userId;
          }
        );

        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_STOOD, (ev: SpatialMemberStoodEvent) => {
          if (ev.spatialVersion <= clientState.spatialVersion) return;
          clientState.spatialVersion = ev.spatialVersion;
          clientState.avatars.set(ev.userId, ev.memberState);
          if (ev.previousSeatId) {
            const prev = clientState.seats.get(ev.previousSeatId);
            if (prev && prev.occupiedBy === ev.userId) prev.occupiedBy = null;
          }
        });

        hostSocket.on(
          SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED,
          (ev: SpatialSyncRequiredEvent) => {
            clientState.syncTriggeredCount += 1;
            hostSocket.emit(SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST, {
              roomId: ev.roomId,
              correlationId: `resync_${clientState.syncTriggeredCount}`,
            });
          }
        );

        // Scenario 23: Advance DB spatialVersion directly via service without Socket broadcast to create a 1-version gap
        const silentMove = await spatialService.moveMember({
          roomId,
          userId: memA.id,
          destination: { col: 4, row: 8 },
          clientSeq: 1,
          correlationId: 'silent_db_move_v_gap',
        });
        expect(silentMove.spatialVersion).toBe(initialSnap.spatialVersion + 1);

        // Next Socket.IO mutation sees gap (initialSnap.spatialVersion -> initialSnap.spatialVersion + 2)
        // and emits SPATIAL_SYNC_REQUIRED ('VERSION_GAP_DETECTED')!
        const syncRequiredPromise = waitForEvent<SpatialSyncRequiredEvent>(
          hostSocket,
          SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED,
          (e) => e.reason === 'VERSION_GAP_DETECTED'
        );

        const seatAck = await emitAck<SpatialSeatResultDto>(
          sockB,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            seatId: 'seat_vip_1',
            clientSeq: 1,
            correlationId: 'gap_trigger_seat_b',
          }
        );
        expect(seatAck.success).toBe(true);

        const gapEvent = await syncRequiredPromise;
        expect(gapEvent.expectedSpatialVersion).toBe(initialSnap.spatialVersion + 1);
        expect(gapEvent.observedSpatialVersion).toBe(initialSnap.spatialVersion + 2);

        // Perform one more normal move after resync
        await delay(80);
        const hostMoveAck = await emitAck<SpatialMoveResultDto>(
          hostSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
          {
            roomId,
            destination: { col: 3, row: 8 },
            clientSeq: 1,
            correlationId: 'post_resync_host_move',
          }
        );
        expect(hostMoveAck.success).toBe(true);
        await delay(80);

        // Scenario 24: Verify client fixture converged 100% with authoritative DB snapshot
        const authoritative = await spatialService.getSnapshot(roomId, host.id);
        expect(clientState.syncTriggeredCount).toBeGreaterThanOrEqual(1);
        expect(clientState.spatialVersion).toBe(authoritative.spatialVersion);

        for (const authAvatar of authoritative.avatars) {
          const localAvatar = clientState.avatars.get(authAvatar.userId);
          expect(localAvatar).toBeDefined();
          expect(localAvatar?.position).toEqual(authAvatar.position);
          expect(localAvatar?.posture).toBe(authAvatar.posture);
          expect(localAvatar?.seatId).toBe(authAvatar.seatId);
          expect(localAvatar?.memberVersion).toBe(authAvatar.memberVersion);
        }

        for (const authSeat of authoritative.seats) {
          expect(clientState.seats.get(authSeat.id)?.occupiedBy).toBe(authSeat.occupiedBy);
        }
      });
    });

    // =========================================================================
    // Lifecycle & Subsystem Isolation (Scenarios 25–30)
    // =========================================================================
    describe('Lifecycle & Subsystem Isolation (Scenarios 25–30)', () => {
      it('25. Explicit leaveRoom deletes spatial state, frees seat, and emits SPATIAL_MEMBER_DEPARTED once', async () => {
        const host = await createTestUser('s43_lv_host');
        const memA = await createTestUser('s43_lv_a');
        const memB = await createTestUser('s43_lv_b');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, memA);
        await joinMemberToRoom(roomId, memB);

        const hostSocket = createClient(host.token);
        const sockA = createClient(memA.token);
        const sockB = createClient(memB.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(sockA), connectSocket(sockB)]);
        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockA, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockB, roomId);

        await emitAck(sockA, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_1',
          clientSeq: 1,
          correlationId: 'lv_occ_1',
        });

        const departedEvents: SpatialMemberDepartedEvent[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_DEPARTED, (e) => departedEvents.push(e));

        const leaveRes = await roomService.leaveRoom(roomId, memA.id);
        expect(leaveRes.success).toBe(true);
        await delay(50);

        expect(departedEvents).toHaveLength(1);
        expect(SpatialMemberDepartedEventSchema.safeParse(departedEvents[0]).success).toBe(true);
        expect(departedEvents[0]!.userId).toBe(memA.id);
        expect(departedEvents[0]!.vacatedSeatId).toBe('seat_vip_1');
        expect(departedEvents[0]!.reason).toBe('left');

        // Seat is now free for Member B
        const claimAck = await emitAck<SpatialSeatResultDto>(
          sockB,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            seatId: 'seat_vip_1',
            clientSeq: 1,
            correlationId: 'lv_b_claim',
          }
        );
        expect(claimAck.success).toBe(true);
      });

      it('26. kickMember deletes spatial state, frees seat, and emits SPATIAL_MEMBER_DEPARTED without duplicate broadcast', async () => {
        const host = await createTestUser('s43_kick_host');
        const kicked = await createTestUser('s43_kick_target');
        const memB = await createTestUser('s43_kick_b');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, kicked);
        await joinMemberToRoom(roomId, memB);

        const hostSocket = createClient(host.token);
        const kickedSocket = createClient(kicked.token);
        const sockB = createClient(memB.token);
        await Promise.all([
          connectSocket(hostSocket),
          connectSocket(kickedSocket),
          connectSocket(sockB),
        ]);
        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(kickedSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(sockB, roomId);

        await emitAck(kickedSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_2',
          clientSeq: 1,
          correlationId: 'kick_occ_2',
        });

        const departedEvents: SpatialMemberDepartedEvent[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_DEPARTED, (e) => departedEvents.push(e));

        const kickRes = await roomService.kickMember(roomId, host.id, kicked.id, 'Disruptive');
        expect(kickRes.success).toBe(true);
        await delay(60);

        // Both evictKickedMember and kickMember cleanup paths ran, yet strictly ONE event emitted!
        expect(departedEvents).toHaveLength(1);
        expect(departedEvents[0]!.userId).toBe(kicked.id);
        expect(departedEvents[0]!.vacatedSeatId).toBe('seat_vip_2');
        expect(departedEvents[0]!.reason).toBe('kicked');

        const claimAck = await emitAck<SpatialSeatResultDto>(
          sockB,
          SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
          {
            roomId,
            seatId: 'seat_vip_2',
            clientSeq: 1,
            correlationId: 'kick_b_claim',
          }
        );
        expect(claimAck.success).toBe(true);
      });

      it('27. closeRoom cleans spatial state, emits SPATIAL_ROOM_CLOSED once, and rejects post-close spatial mutations', async () => {
        const host = await createTestUser('s43_cls_host');
        const member = await createTestUser('s43_cls_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);
        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(memberSocket, roomId);

        await emitAck(memberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_sofa_main_1',
          clientSeq: 1,
          correlationId: 'cls_occ_1',
        });

        const roomClosedEvents: SpatialRoomClosedEvent[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_ROOM_CLOSED, (e) => roomClosedEvents.push(e));

        // Execute full HTTP controller sequence: roomService.closeRoom + broadcastRoomClosed
        await roomService.closeRoom(roomId);
        await broadcastRoomClosed(roomId, 'Room has been closed by host');
        await delay(60);

        expect(roomClosedEvents).toHaveLength(1);
        expect(SpatialRoomClosedEventSchema.safeParse(roomClosedEvents[0]).success).toBe(true);
        expect(roomClosedEvents[0]!.roomId).toBe(roomId);
        expect(roomClosedEvents[0]!.reason).toBe('room_closed');

        // DB spatial documents completely purged
        const remainingMembers = await RoomMemberSpatialStateModel.countDocuments({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        const remainingCoord = await RoomSpatialStateModel.countDocuments({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        expect(remainingMembers).toBe(0);
        expect(remainingCoord).toBe(0);

        // Post-close requests and mutations are rejected with zero DB writes
        const postCloseReq = await emitAck(
          hostSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
          { roomId, correlationId: 'post_close_req' }
        );
        expect(postCloseReq.success).toBe(false);
        expect(postCloseReq.error?.code).toBe('ROOM_CLOSED');

        const postCloseMove = await emitAck(memberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, {
          roomId,
          destination: { col: 4, row: 8 },
          clientSeq: 2,
          correlationId: 'post_close_mv',
        });
        expect(postCloseMove.success).toBe(false);
        expect(
          await RoomMemberSpatialStateModel.countDocuments({
            roomId: new Types.ObjectId(roomId),
          }).exec()
        ).toBe(0);
      });

      it('28, 29 & 30. Socket.IO disconnect, LiveKit voice disconnect, and transferHost preserve spatial state and emit zero SPATIAL_MEMBER_DEPARTED', async () => {
        setRoomDisconnectGracePeriodMs(60);

        const host = await createTestUser('s43_iso_host');
        const member = await createTestUser('s43_iso_mem');
        const roomId = await createOpenRoomWithHost(host);
        await joinMemberToRoom(roomId, member);

        const hostSocket = createClient(host.token);
        const memberSocket = createClient(member.token);
        await Promise.all([connectSocket(hostSocket), connectSocket(memberSocket)]);
        await joinRoomAndCaptureSpatialSnapshot(hostSocket, roomId);
        await joinRoomAndCaptureSpatialSnapshot(memberSocket, roomId);

        // Host occupies seat_vip_1; Member occupies seat_vip_2
        await emitAck(hostSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_1',
          clientSeq: 1,
          correlationId: 'iso_h_occ',
        });
        await emitAck(memberSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_2',
          clientSeq: 1,
          correlationId: 'iso_m_occ',
        });

        const departedEvents: SpatialMemberDepartedEvent[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_DEPARTED, (e) => departedEvents.push(e));

        // Scenario 29: LiveKit voice join + disconnect does NOT release seat or emit SPATIAL_MEMBER_DEPARTED
        voicePresenceStore.markParticipantJoined({
          roomId,
          userId: member.id,
          username: member.username,
          displayName: member.username,
          identity: `ktv_${roomId}_${member.id}`,
        });
        voicePresenceStore.markParticipantLeft(roomId, member.id);
        await delay(40);
        expect(departedEvents).toHaveLength(0);

        // Scenario 30: transferHost preserves both seats and emits zero SPATIAL_MEMBER_DEPARTED
        const transferRes = await roomService.transferHost(roomId, host.id, member.id);
        expect(transferRes.success).toBe(true);
        await delay(40);
        expect(departedEvents).toHaveLength(0);

        // Scenario 28: Temporary Socket.IO disconnect (even past presence grace period!) preserves spatial state & seat
        const presenceLeftPromise = waitForEvent(hostSocket, SOCKET_EVENTS.SERVER.MEMBER_LEFT);
        memberSocket.disconnect();
        await presenceLeftPromise;
        await delay(60);

        expect(departedEvents).toHaveLength(0);

        // Host attempts to claim disconnected member's seat -> still SEAT_ALREADY_OCCUPIED!
        const stealAck = await emitAck(hostSocket, SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY, {
          roomId,
          seatId: 'seat_vip_2',
          clientSeq: 2,
          correlationId: 'iso_steal_attempt',
        });
        expect(stealAck.success).toBe(false);
        expect(stealAck.error?.code).toBe('SEAT_ALREADY_OCCUPIED');

        // Snapshot confirms both host and member retain their exact seats
        const snapAck = await emitAck<RoomSpatialSnapshotDto>(
          hostSocket,
          SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
          { roomId, correlationId: 'iso_final_snap' }
        );
        expect(snapAck.success).toBe(true);
        expect(snapAck.data?.seats.find((s) => s.id === 'seat_vip_1')?.occupiedBy).toBe(host.id);
        expect(snapAck.data?.seats.find((s) => s.id === 'seat_vip_2')?.occupiedBy).toBe(member.id);
      });
    });
  }
);
