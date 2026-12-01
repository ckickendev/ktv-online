import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import bcrypt from 'bcrypt';
import mongoose, { ClientSession, Types } from 'mongoose';
import {
  KaraokePlaybackUpdatedPayload,
  KaraokePlaybackUpdatedPayloadSchema,
  KaraokeQueueUpdatedPayload,
  KaraokeQueueUpdatedPayloadSchema,
  PlaybackStateDto,
  RoomQueueSnapshotDto,
  SOCKET_EVENTS,
  SocketAckResponse,
} from '@ktv/contracts';
import { createApp } from '../app.js';
import { connectDatabase, disconnectDatabase } from '../database/connection.js';
import {
  checkTransactionSupport,
  setTransactionSupported,
} from '../database/transaction.js';
import { UserModel } from '../modules/users/user.model.js';
import { RoomModel } from '../modules/rooms/room.model.js';
import { RoomMembershipModel } from '../modules/rooms/membership.model.js';
import { SongModel } from '../modules/karaoke/song.model.js';
import { RoomQueueItemModel } from '../modules/karaoke/room-queue-item.model.js';
import { RoomPlaybackStateModel } from '../modules/karaoke/room-playback-state.model.js';
import { karaokeService } from '../modules/karaoke/karaoke.service.js';
import { karaokeReconciliationService } from '../modules/karaoke/karaoke-reconciliation.service.js';
import { karaokePlaybackWorker } from '../modules/karaoke/karaoke-playback.worker.js';
import { karaokeHistoryService } from '../modules/history/history.service.js';
import { KaraokeSessionModel } from '../modules/history/session.model.js';
import { KaraokePerformanceModel } from '../modules/history/performance.model.js';
import {
  closeSocketServer,
  createSocketServer,
  getSocketServer,
} from '../realtime/index.js';
import { signAccessToken } from '../utils/jwt.js';

describe(
  'S3.6: Karaoke Transaction Consistency & Startup Reconciliation',
  { timeout: 60000 },
  () => {
    const app = createApp();
    let server: http.Server;
    let serverUrl: string;
    let fastPasswordHash: string;
    let initialTxSupported = false;

    const activeSockets: ClientSocket[] = [];
    const trackedRoomIds = new Set<string>();
    const createdSongIds = new Set<string>();

    interface TestUser {
      id: string;
      objectId: Types.ObjectId;
      username: string;
      token: string;
    }

    interface TestSong {
      id: string;
      objectId: Types.ObjectId;
      title: string;
      durationMs: number;
    }

    function createClient(token: string): ClientSocket {
      const client = ioClient(serverUrl, {
        auth: { token },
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

    async function joinRoomChannel(client: ClientSocket, roomId: string): Promise<void> {
      await connectSocket(client);
      const joinAck = await emitAck(client, SOCKET_EVENTS.CLIENT.ROOM_JOIN, { roomId });
      expect(joinAck.success).toBe(true);
    }

    async function createTestUser(prefix: string): Promise<TestUser> {
      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const username = `s36_${prefix}_${suffix}`.toLowerCase().slice(0, 28);
      const email = `${username}@s36-karaoke-test.ktv`;

      const user = await UserModel.create({
        username,
        displayName: `Singer ${prefix}`,
        email,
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

    async function createTestSong(
      label: string,
      options: {
        durationMs?: number;
        audioAvailability?: 'audio_available' | 'audio_unavailable';
      } = {}
    ): Promise<TestSong> {
      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const durationMs = options.durationMs ?? 180000;
      const song = await SongModel.create({
        provider: 'fixture',
        providerSongId: `s36_song_${label}_${suffix}`,
        title: `S36 ${label} ${suffix}`,
        artist: 'S36 Test Artist',
        durationMs,
        language: 'en',
        genre: 'pop',
        mediaAvailability: 'available',
        audioAvailability: options.audioAvailability ?? 'audio_available',
        lyricsAvailability: 'timed_available',
        licenseClassification: 'development_fixture',
      });
      createdSongIds.add(song._id.toString());
      return {
        id: song._id.toString(),
        objectId: song._id as Types.ObjectId,
        title: song.title,
        durationMs,
      };
    }

    async function createRoomWithHost(host: TestUser): Promise<string> {
      const room = await RoomModel.create({
        name: `S36 Karaoke Room ${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        ownerId: host.objectId,
        visibility: 'public',
        capacity: 50,
        status: 'idle',
        currentParticipantsCount: 1,
        stateVersion: 1,
      });
      const roomId = room._id.toString();
      trackedRoomIds.add(roomId);

      await RoomMembershipModel.create({
        roomId: room._id,
        userId: host.objectId,
        role: 'host',
        status: 'active',
      });

      return roomId;
    }

    async function addRoomMember(
      roomId: string,
      user: TestUser,
      role: 'member' | 'moderator' = 'member'
    ): Promise<void> {
      await RoomMembershipModel.create({
        roomId: new Types.ObjectId(roomId),
        userId: user.objectId,
        role,
        status: 'active',
      });
      await RoomModel.updateOne(
        { _id: new Types.ObjectId(roomId) },
        { $inc: { currentParticipantsCount: 1 } }
      ).exec();
    }

    async function cleanupS36Artifacts(): Promise<void> {
      for (const roomId of trackedRoomIds) {
        karaokePlaybackWorker.cancelPrecisionTimer(roomId);
      }

      const testUsers = await UserModel.find({
        email: { $regex: /@s36-karaoke-test\.ktv$/ },
      })
        .select('_id')
        .exec();
      const userIds = testUsers.map((u) => u._id);

      const testRooms = await RoomModel.find({
        $or: [
          { name: { $regex: /^S36 Karaoke Room/ } },
          ...(userIds.length > 0 ? [{ ownerId: { $in: userIds } }] : []),
        ],
      })
        .select('_id')
        .exec();

      const allRoomObjectIds = [
        ...testRooms.map((r) => r._id as Types.ObjectId),
        ...Array.from(trackedRoomIds)
          .filter((id) => Types.ObjectId.isValid(id))
          .map((id) => new Types.ObjectId(id)),
      ];

      if (allRoomObjectIds.length > 0) {
        await RoomQueueItemModel.deleteMany({ roomId: { $in: allRoomObjectIds } }).exec();
        await RoomPlaybackStateModel.deleteMany({ roomId: { $in: allRoomObjectIds } }).exec();
        await KaraokePerformanceModel.deleteMany({ roomId: { $in: allRoomObjectIds } }).exec();
        await KaraokeSessionModel.deleteMany({ roomId: { $in: allRoomObjectIds } }).exec();
        await RoomMembershipModel.deleteMany({ roomId: { $in: allRoomObjectIds } }).exec();
        await RoomModel.deleteMany({ _id: { $in: allRoomObjectIds } }).exec();
      }

      await SongModel.deleteMany({
        providerSongId: { $regex: /^s36_song_/ },
      }).exec();

      if (userIds.length > 0) {
        await RoomMembershipModel.deleteMany({ userId: { $in: userIds } }).exec();
        await UserModel.deleteMany({ _id: { $in: userIds } }).exec();
      }

      trackedRoomIds.clear();
      createdSongIds.clear();
    }

    beforeAll(async () => {
      await connectDatabase();
      initialTxSupported = await checkTransactionSupport();
      fastPasswordHash = await bcrypt.hash('TestPass123!', 4);
      await cleanupS36Artifacts();

      server = http.createServer(app);
      createSocketServer(server);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = server.address() as AddressInfo;
      serverUrl = `http://127.0.0.1:${addr.port}`;
    }, 30000);

    beforeEach(() => {
      setTransactionSupported(initialTxSupported);
      vi.restoreAllMocks();
    });

    afterEach(async () => {
      while (activeSockets.length > 0) {
        const sock = activeSockets.pop();
        if (sock?.connected) {
          sock.disconnect();
        }
      }
      for (const roomId of trackedRoomIds) {
        karaokePlaybackWorker.cancelPrecisionTimer(roomId);
      }
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await karaokePlaybackWorker.stop();
      await closeSocketServer();
      if (server) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
      setTransactionSupported(initialTxSupported);
      await cleanupS36Artifacts();
      await disconnectDatabase();
    }, 30000);

    // =========================================================================
    // 1. TRANSACTION CONSISTENCY
    // =========================================================================
    describe('Transaction Consistency & Broadcast Boundaries', () => {
      it('1. advanceToNextTrack() forwards the active transaction session to snapshot reads and relevant queries', async () => {
        const host = await createTestUser('tx_sess_host');
        const roomId = await createRoomWithHost(host);
        const song1 = await createTestSong('TrackOne');
        const song2 = await createTestSong('TrackTwo');

        await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        const enq2 = await karaokeService.addToQueue(roomId, host.id, { songId: song2.id });

        const origGetPlayback = karaokeService.getPlaybackSnapshot.bind(karaokeService);
        const origGetQueue = karaokeService.getQueueSnapshot.bind(karaokeService);
        const origGetOrCreate = karaokeService.getOrCreatePlaybackState.bind(karaokeService);

        const observedPlaybackSessions: Array<ClientSession | null | undefined> = [];
        const observedQueueSessions: Array<ClientSession | null | undefined> = [];
        const observedStateSessions: Array<ClientSession | null | undefined> = [];
        let uncommittedOutsideStatusDuringSnapshot: string | null = null;
        let uncommittedOutsideCurrentItemId: string | null = null;

        vi.spyOn(karaokeService, 'getOrCreatePlaybackState').mockImplementation(
          async (targetRoomId, session) => {
            observedStateSessions.push(session);
            return origGetOrCreate(targetRoomId, session);
          }
        );

        vi.spyOn(karaokeService, 'getPlaybackSnapshot').mockImplementation(
          async (targetRoomId, opts) => {
            observedPlaybackSessions.push(opts?.session);
            if (initialTxSupported && opts?.session) {
              // Verify true snapshot isolation: outside the transaction session, Track 1 is still committed
              const outsideDoc = await RoomPlaybackStateModel.findOne({
                roomId: new Types.ObjectId(targetRoomId),
              }).exec();
              uncommittedOutsideStatusDuringSnapshot = outsideDoc?.status ?? null;
              uncommittedOutsideCurrentItemId = outsideDoc?.currentQueueItemId?.toString() ?? null;
            }
            return origGetPlayback(targetRoomId, opts);
          }
        );

        vi.spyOn(karaokeService, 'getQueueSnapshot').mockImplementation(
          async (targetRoomId, opts) => {
            observedQueueSessions.push(opts?.session);
            return origGetQueue(targetRoomId, opts);
          }
        );

        const beforePlayback = await RoomPlaybackStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        const firstQueueItemId = beforePlayback!.currentQueueItemId!.toString();

        const result = await karaokeService.advanceToNextTrack(roomId, {
          expectedPlaybackVersion: beforePlayback!.playbackVersion,
          expectedCurrentQueueItemId: firstQueueItemId,
          reason: 'host_skip',
        });

        expect(result).not.toBeNull();
        expect(observedPlaybackSessions).toHaveLength(1);
        expect(observedQueueSessions).toHaveLength(1);
        expect(observedStateSessions.length).toBeGreaterThanOrEqual(2);

        if (initialTxSupported) {
          const playbackSess = observedPlaybackSessions[0];
          const queueSess = observedQueueSessions[0];
          expect(playbackSess).toBeTruthy();
          expect(playbackSess).toBe(queueSess);
          for (const s of observedStateSessions) {
            expect(s).toBe(playbackSess);
          }
          // Before transaction commit, outside non-session read still saw Track 1 while session read saw Track 2
          expect(uncommittedOutsideStatusDuringSnapshot).toBe('playing');
          expect(uncommittedOutsideCurrentItemId).toBe(firstQueueItemId);
        } else {
          expect(observedPlaybackSessions[0]).toBeNull();
          expect(observedQueueSessions[0]).toBeNull();
        }

        expect(result!.playback.currentQueueItemId).toBe(enq2.addedItem.id);
        expect(result!.playback.currentItem?.song.id).toBe(song2.id);
      });

      it('2 & 3. playback and queue snapshots (and broadcasts) after skip reflect newly committed state', async () => {
        const host = await createTestUser('skip_host');
        const listener = await createTestUser('skip_listener');
        const roomId = await createRoomWithHost(host);
        await addRoomMember(roomId, listener);

        const song1 = await createTestSong('SkipOne');
        const song2 = await createTestSong('SkipTwo');
        const song3 = await createTestSong('SkipThree');

        const add1 = await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        const add2 = await karaokeService.addToQueue(roomId, listener.id, { songId: song2.id });
        const add3 = await karaokeService.addToQueue(roomId, host.id, { songId: song3.id });

        expect(add1.playback.currentQueueItemId).toBe(add1.addedItem.id);

        const listenerSocket = createClient(listener.token);
        await joinRoomChannel(listenerSocket, roomId);

        const playbackEvents: KaraokePlaybackUpdatedPayload[] = [];
        const queueEvents: KaraokeQueueUpdatedPayload[] = [];

        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_PLAYBACK_UPDATED, (p) => {
          if (p.roomId === roomId) playbackEvents.push(p);
        });
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_QUEUE_UPDATED, (q) => {
          if (q.roomId === roomId) queueEvents.push(q);
        });

        const res = await request(app)
          .post(`/api/v1/rooms/${roomId}/playback/command`)
          .set('Authorization', `Bearer ${host.token}`)
          .send({
            command: 'skip',
            expectedPlaybackVersion: add1.playback.playbackVersion,
          });

        expect(res.status).toBe(200);
        const body = res.body as { playback: PlaybackStateDto; queue: RoomQueueSnapshotDto };

        // 2. Playback snapshot reflects newly committed Track 2
        expect(body.playback.status).toBe('playing');
        expect(body.playback.currentQueueItemId).toBe(add2.addedItem.id);
        expect(body.playback.currentItem?.id).toBe(add2.addedItem.id);
        expect(body.playback.currentItem?.song.id).toBe(song2.id);
        expect(body.playback.playbackVersion).toBe(add1.playback.playbackVersion + 1);

        // 3. Queue snapshot reflects committed queue (Track 1 skipped & removed from active list, Track 3 rebalanced to pos 1)
        expect(body.queue.totalCount).toBe(2);
        expect(body.queue.queueVersion).toBe(add3.queue.queueVersion + 1);
        expect(body.queue.items.map((i) => i.id)).toEqual([
          add2.addedItem.id,
          add3.addedItem.id,
        ]);
        expect(body.queue.items[0]?.status).toBe('playing');
        expect(body.queue.items[0]?.position).toBe(0);
        expect(body.queue.items[1]?.status).toBe('queued');
        expect(body.queue.items[1]?.position).toBe(1);

        // Wait briefly for Socket.IO delivery to listener
        await new Promise((r) => setTimeout(r, 80));

        expect(playbackEvents).toHaveLength(1);
        expect(queueEvents).toHaveLength(1);
        expect(playbackEvents[0]?.playback.currentQueueItemId).toBe(add2.addedItem.id);
        expect(playbackEvents[0]?.playback.currentItem?.song.id).toBe(song2.id);
        expect(playbackEvents[0]?.playback.playbackVersion).toBe(body.playback.playbackVersion);
        expect(queueEvents[0]?.queue.items.map((i) => i.id)).toEqual([
          add2.addedItem.id,
          add3.addedItem.id,
        ]);
        expect(queueEvents[0]?.queue.queueVersion).toBe(body.queue.queueVersion);
      });

      it('4. an aborted transaction produces no success broadcast and no post-commit side effects', async () => {
        const host = await createTestUser('abort_host');
        const listener = await createTestUser('abort_listener');
        const roomId = await createRoomWithHost(host);
        await addRoomMember(roomId, listener);

        const song1 = await createTestSong('AbortOne');
        const song2 = await createTestSong('AbortTwo');

        const add1 = await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        await karaokeService.addToQueue(roomId, listener.id, { songId: song2.id });

        const hostSocket = createClient(host.token);
        const listenerSocket = createClient(listener.token);
        await joinRoomChannel(hostSocket, roomId);
        await joinRoomChannel(listenerSocket, roomId);

        const playbackBroadcasts: KaraokePlaybackUpdatedPayload[] = [];
        const queueBroadcasts: KaraokeQueueUpdatedPayload[] = [];
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_PLAYBACK_UPDATED, (p) => {
          if (p.roomId === roomId) playbackBroadcasts.push(p);
        });
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_QUEUE_UPDATED, (q) => {
          if (q.roomId === roomId) queueBroadcasts.push(q);
        });

        const historyFinishSpy = vi.spyOn(karaokeHistoryService, 'recordPerformanceFinished');
        const historyStartSpy = vi.spyOn(karaokeHistoryService, 'recordPerformanceStarted');

        // Force failure inside advanceToNextTrack's transaction before commit
        vi.spyOn(RoomModel.prototype, 'save').mockRejectedValueOnce(
          new Error('SIMULATED_TX_ABORT_BEFORE_COMMIT')
        );

        const ack = await emitAck(hostSocket, SOCKET_EVENTS.CLIENT.KARAOKE_PLAYBACK_COMMAND, {
          roomId,
          command: 'skip',
          expectedPlaybackVersion: add1.playback.playbackVersion,
        });

        expect(ack.success).toBe(false);
        await new Promise((r) => setTimeout(r, 80));

        expect(playbackBroadcasts).toHaveLength(0);
        expect(queueBroadcasts).toHaveLength(0);
        expect(historyFinishSpy).not.toHaveBeenCalled();
        expect(historyStartSpy).not.toHaveBeenCalled();

        if (initialTxSupported) {
          // Verify ACID rollback preserved Track 1 as playing
          const postPlayback = await karaokeService.getPlaybackSnapshot(roomId);
          expect(postPlayback.currentQueueItemId).toBe(add1.addedItem.id);
          expect(postPlayback.status).toBe('playing');
          expect(postPlayback.playbackVersion).toBe(add1.playback.playbackVersion);
        }
      });

      it('5. a retried transaction does not produce duplicate broadcasts or duplicate side effects', async () => {
        const host = await createTestUser('retry_host');
        const listener = await createTestUser('retry_listener');
        const roomId = await createRoomWithHost(host);
        await addRoomMember(roomId, listener);

        const song1 = await createTestSong('RetryOne');
        const song2 = await createTestSong('RetryTwo');

        const add1 = await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        const add2 = await karaokeService.addToQueue(roomId, listener.id, { songId: song2.id });

        const hostSocket = createClient(host.token);
        const listenerSocket = createClient(listener.token);
        await joinRoomChannel(hostSocket, roomId);
        await joinRoomChannel(listenerSocket, roomId);

        const playbackBroadcasts: KaraokePlaybackUpdatedPayload[] = [];
        const queueBroadcasts: KaraokeQueueUpdatedPayload[] = [];
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_PLAYBACK_UPDATED, (p) => {
          if (p.roomId === roomId) playbackBroadcasts.push(p);
        });
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_QUEUE_UPDATED, (q) => {
          if (q.roomId === roomId) queueBroadcasts.push(q);
        });

        const historyFinishSpy = vi.spyOn(karaokeHistoryService, 'recordPerformanceFinished');
        const historyStartSpy = vi.spyOn(karaokeHistoryService, 'recordPerformanceStarted');

        if (initialTxSupported) {
          // Provoke a genuine MongoDB WriteConflict (TransientTransactionError) on attempt 1
          // so MongoDB's ClientSession.withTransaction retries the callback naturally on attempt 2!
          const origCommit =
            RoomPlaybackStateModel.commitConditionalPlaybackTransition.bind(
              RoomPlaybackStateModel
            );
          let callbackAttempts = 0;

          vi.spyOn(
            RoomPlaybackStateModel,
            'commitConditionalPlaybackTransition'
          ).mockImplementation(async (targetRoomId, expectedVer, update, opts) => {
            callbackAttempts++;
            if (callbackAttempts === 1) {
              // Concurrent non-session touch on the same RoomPlaybackState document causes a real WriteConflict in session
              await RoomPlaybackStateModel.updateOne(
                { roomId: new Types.ObjectId(String(targetRoomId)) },
                { $set: { lastTransitionId: 'external_concurrent_touch' } }
              ).exec();
            }
            return origCommit(targetRoomId, expectedVer, update, opts);
          });

          const ack = await emitAck<{
            playback: PlaybackStateDto;
            queue: RoomQueueSnapshotDto;
          }>(hostSocket, SOCKET_EVENTS.CLIENT.KARAOKE_PLAYBACK_COMMAND, {
            roomId,
            command: 'skip',
            expectedPlaybackVersion: add1.playback.playbackVersion,
          });

          expect(ack.success).toBe(true);
          expect(callbackAttempts).toBeGreaterThanOrEqual(2);
          expect(ack.data?.playback.currentQueueItemId).toBe(add2.addedItem.id);
          expect(ack.data?.playback.playbackVersion).toBe(add1.playback.playbackVersion + 1);
        } else {
          // Standalone fallback: simulate transient retry wrapper invoking callback twice where first attempt throws before commit
          const origStartSession = mongoose.startSession.bind(mongoose);
          setTransactionSupported(true);
          let attempts = 0;

          vi.spyOn(mongoose, 'startSession').mockImplementation((async () => {
            return {
              withTransaction: async (fn: (s: ClientSession) => Promise<void>) => {
                attempts++;
                try {
                  await fn(null as unknown as ClientSession);
                } catch {
                  attempts++;
                  await fn(null as unknown as ClientSession);
                }
              },
              endSession: async () => {},
            } as unknown as ClientSession;
          }) as typeof mongoose.startSession);

          const origFindById = RoomModel.findById.bind(RoomModel);
          let failedOnce = false;
          vi.spyOn(RoomModel, 'findById').mockImplementation(((id: unknown) => {
            if (!failedOnce) {
              failedOnce = true;
              return {
                session: () => ({
                  exec: async () => {
                    throw new Error('TransientTransactionError');
                  },
                }),
              } as never;
            }
            return origFindById(id as never);
          }) as typeof RoomModel.findById);

          try {
            const ack = await emitAck<{
              playback: PlaybackStateDto;
              queue: RoomQueueSnapshotDto;
            }>(hostSocket, SOCKET_EVENTS.CLIENT.KARAOKE_PLAYBACK_COMMAND, {
              roomId,
              command: 'skip',
              expectedPlaybackVersion: add1.playback.playbackVersion,
            });
            expect(ack.success).toBe(true);
            expect(attempts).toBe(2);
            expect(ack.data?.playback.currentQueueItemId).toBe(add2.addedItem.id);
          } finally {
            setTransactionSupported(initialTxSupported);
            vi.spyOn(mongoose, 'startSession').mockImplementation(origStartSession);
          }
        }

        await new Promise((r) => setTimeout(r, 80));

        expect(playbackBroadcasts).toHaveLength(1);
        expect(queueBroadcasts).toHaveLength(1);
        expect(historyFinishSpy).toHaveBeenCalledTimes(1);
        expect(historyStartSpy).toHaveBeenCalledTimes(1);
      });

      it('6. a successful transaction produces expected valid Socket.IO events exactly once', async () => {
        const host = await createTestUser('once_host');
        const listener = await createTestUser('once_listener');
        const roomId = await createRoomWithHost(host);
        await addRoomMember(roomId, listener);

        const song1 = await createTestSong('OnceOne');
        const song2 = await createTestSong('OnceTwo');

        const add1 = await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        const add2 = await karaokeService.addToQueue(roomId, listener.id, { songId: song2.id });

        const hostSocket = createClient(host.token);
        const listenerSocket = createClient(listener.token);
        await joinRoomChannel(hostSocket, roomId);
        await joinRoomChannel(listenerSocket, roomId);

        const playbackBroadcasts: KaraokePlaybackUpdatedPayload[] = [];
        const queueBroadcasts: KaraokeQueueUpdatedPayload[] = [];
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_PLAYBACK_UPDATED, (p) => {
          if (p.roomId === roomId) playbackBroadcasts.push(p);
        });
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_QUEUE_UPDATED, (q) => {
          if (q.roomId === roomId) queueBroadcasts.push(q);
        });

        const ack = await emitAck<{
          playback: PlaybackStateDto;
          queue: RoomQueueSnapshotDto;
        }>(hostSocket, SOCKET_EVENTS.CLIENT.KARAOKE_PLAYBACK_COMMAND, {
          roomId,
          command: 'skip',
          expectedPlaybackVersion: add1.playback.playbackVersion,
        });

        expect(ack.success).toBe(true);
        await new Promise((r) => setTimeout(r, 80));

        expect(playbackBroadcasts).toHaveLength(1);
        expect(queueBroadcasts).toHaveLength(1);
        expect(KaraokePlaybackUpdatedPayloadSchema.safeParse(playbackBroadcasts[0]).success).toBe(
          true
        );
        expect(KaraokeQueueUpdatedPayloadSchema.safeParse(queueBroadcasts[0]).success).toBe(true);
        expect(playbackBroadcasts[0]?.playback.currentQueueItemId).toBe(add2.addedItem.id);
        expect(playbackBroadcasts[0]?.command).toBe('skip');
        expect(playbackBroadcasts[0]?.initiatedByUserId).toBe(host.id);
      });

      it('7. a broadcast failure after commit does not report the database transaction as rolled back (HTTP & Socket)', async () => {
        const host = await createTestUser('pubfail_host');
        const roomId = await createRoomWithHost(host);
        const song1 = await createTestSong('PubFailOne');
        const song2 = await createTestSong('PubFailTwo');
        const song3 = await createTestSong('PubFailThree');

        const add1 = await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        const add2 = await karaokeService.addToQueue(roomId, host.id, { songId: song2.id });
        const add3 = await karaokeService.addToQueue(roomId, host.id, { songId: song3.id });

        const hostSocket = createClient(host.token);
        await joinRoomChannel(hostSocket, roomId);

        const socketErrors: unknown[] = [];
        hostSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_ERROR, (e) => socketErrors.push(e));

        const io = getSocketServer()!;
        const ioToSpy = vi.spyOn(io, 'to').mockImplementation(() => {
          throw new Error('SIMULATED_SOCKET_ADAPTER_FAILURE');
        });

        try {
          // 7a. HTTP command succeeds with 200 and committed payload despite broadcast failure
          const httpRes = await request(app)
            .post(`/api/v1/rooms/${roomId}/playback/command`)
            .set('Authorization', `Bearer ${host.token}`)
            .send({
              command: 'skip',
              expectedPlaybackVersion: add1.playback.playbackVersion,
            });

          expect(httpRes.status).toBe(200);
          expect(httpRes.body.playback.currentQueueItemId).toBe(add2.addedItem.id);

          // 7b. Socket command succeeds with ack.success === true and zero karaoke:error events despite broadcast failure
          const sockAck = await emitAck<{
            playback: PlaybackStateDto;
            queue: RoomQueueSnapshotDto;
          }>(hostSocket, SOCKET_EVENTS.CLIENT.KARAOKE_PLAYBACK_COMMAND, {
            roomId,
            command: 'skip',
            expectedPlaybackVersion: httpRes.body.playback.playbackVersion,
          });

          expect(sockAck.success).toBe(true);
          expect(sockAck.data?.playback.currentQueueItemId).toBe(add3.addedItem.id);
          expect(socketErrors).toHaveLength(0);
        } finally {
          ioToSpy.mockRestore();
        }

        // Confirm authoritative DB state matches both committed transitions
        const dbPlayback = await karaokeService.getPlaybackSnapshot(roomId);
        expect(dbPlayback.currentQueueItemId).toBe(add3.addedItem.id);
        expect(dbPlayback.status).toBe('playing');
      });
    });

    // =========================================================================
    // 2. PLAYBACK EDGE CASES
    // =========================================================================
    describe('Playback Edge Cases', () => {
      it('8. advancing with an empty queue preserves idle state deterministically', async () => {
        const host = await createTestUser('empty_host');
        const roomId = await createRoomWithHost(host);

        const initial = await karaokeService.getPlaybackSnapshot(roomId);
        expect(initial.status).toBe('idle');
        expect(initial.currentQueueItemId).toBeNull();

        const result = await karaokeService.advanceToNextTrack(roomId, {
          expectedPlaybackVersion: initial.playbackVersion,
          reason: 'play_idle',
        });

        expect(result).not.toBeNull();
        expect(result!.playback.status).toBe('idle');
        expect(result!.playback.currentQueueItemId).toBeNull();
        expect(result!.playback.currentItem).toBeNull();
        expect(result!.queue.items).toEqual([]);
        expect(result!.queue.totalCount).toBe(0);
      });

      it('9. advancing after the final track completes the track, clears stage metadata, and returns to idle', async () => {
        const host = await createTestUser('final_host');
        const roomId = await createRoomWithHost(host);
        const finalSong = await createTestSong('FinalSong');

        const added = await karaokeService.addToQueue(roomId, host.id, { songId: finalSong.id });
        expect(added.playback.status).toBe('playing');

        const adv = await karaokeService.advanceToNextTrack(roomId, {
          expectedPlaybackVersion: added.playback.playbackVersion,
          expectedCurrentQueueItemId: added.addedItem.id,
          reason: 'natural_completion',
        });

        expect(adv).not.toBeNull();
        expect(adv!.playback.status).toBe('idle');
        expect(adv!.playback.currentQueueItemId).toBeNull();
        expect(adv!.playback.anchorStartedAt).toBeNull();
        expect(adv!.queue.items).toEqual([]);
        expect(adv!.queue.totalCount).toBe(0);

        const completedDoc = await RoomQueueItemModel.findById(added.addedItem.id).exec();
        expect(completedDoc?.status).toBe('completed');
        expect(completedDoc?.completedAt).toBeInstanceOf(Date);

        const updatedRoom = await RoomModel.findById(roomId).exec();
        expect(updatedRoom?.currentSongTitle).toBeNull();
        expect(updatedRoom?.currentSingerName).toBeNull();
      });

      it('10. handles repeated queue entries for the same song and returns to idle after queue exhaustion (no phantom auto-loop)', async () => {
        const host = await createTestUser('repeat_host');
        const roomId = await createRoomWithHost(host);
        const repeatedSong = await createTestSong('RepeatedAnthem');

        // Enqueue the exact same song twice back-to-back
        const firstEntry = await karaokeService.addToQueue(roomId, host.id, {
          songId: repeatedSong.id,
        });
        const secondEntry = await karaokeService.addToQueue(roomId, host.id, {
          songId: repeatedSong.id,
        });

        expect(firstEntry.addedItem.id).not.toBe(secondEntry.addedItem.id);
        expect(firstEntry.playback.currentQueueItemId).toBe(firstEntry.addedItem.id);

        // First advance activates second queued entry of the same song
        const adv1 = await karaokeService.advanceToNextTrack(roomId, {
          expectedPlaybackVersion: firstEntry.playback.playbackVersion,
          expectedCurrentQueueItemId: firstEntry.addedItem.id,
          reason: 'natural_completion',
        });

        expect(adv1).not.toBeNull();
        expect(adv1!.playback.status).toBe('playing');
        expect(adv1!.playback.currentQueueItemId).toBe(secondEntry.addedItem.id);
        expect(adv1!.playback.currentItem?.song.id).toBe(repeatedSong.id);
        expect(adv1!.queue.items.map((i) => i.id)).toEqual([secondEntry.addedItem.id]);

        // Second advance exhausts queue and transitions to idle without re-looping
        const adv2 = await karaokeService.advanceToNextTrack(roomId, {
          expectedPlaybackVersion: adv1!.playback.playbackVersion,
          expectedCurrentQueueItemId: secondEntry.addedItem.id,
          reason: 'natural_completion',
        });

        expect(adv2).not.toBeNull();
        expect(adv2!.playback.status).toBe('idle');
        expect(adv2!.playback.currentQueueItemId).toBeNull();
        expect(adv2!.queue.items).toEqual([]);
      });

      it('11. marks missing/deleted catalog song as failed during advancement and cleanly selects next valid track (or idle)', async () => {
        const host = await createTestUser('deleted_song_host');
        const roomId = await createRoomWithHost(host);
        const song1 = await createTestSong('ValidFirst');
        const songDeleted = await createTestSong('SoonDeleted');
        const song3 = await createTestSong('ValidThird');

        const add1 = await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        const addDeleted = await karaokeService.addToQueue(roomId, host.id, {
          songId: songDeleted.id,
        });
        const add3 = await karaokeService.addToQueue(roomId, host.id, { songId: song3.id });

        // Delete songDeleted from catalog while it is sitting in queue at position 1
        await SongModel.deleteOne({ _id: songDeleted.objectId }).exec();

        const adv = await karaokeService.advanceToNextTrack(roomId, {
          expectedPlaybackVersion: add1.playback.playbackVersion,
          expectedCurrentQueueItemId: add1.addedItem.id,
          reason: 'host_skip',
        });

        expect(adv).not.toBeNull();
        expect(adv!.playback.status).toBe('playing');
        expect(adv!.playback.currentQueueItemId).toBe(add3.addedItem.id);
        expect(adv!.playback.currentItem?.song.id).toBe(song3.id);
        expect(adv!.queue.items.map((i) => i.id)).toEqual([add3.addedItem.id]);

        const deletedQueueItem = await RoomQueueItemModel.findById(
          addDeleted.addedItem.id
        ).exec();
        expect(deletedQueueItem?.status).toBe('failed');
        expect(deletedQueueItem?.position).toBe(0);

        // Also test when the ONLY remaining queued song has its catalog entry deleted -> transitions cleanly to idle
        const songDeletedOnly = await createTestSong('SoonDeletedOnly');
        const addDeletedOnly = await karaokeService.addToQueue(roomId, host.id, {
          songId: songDeletedOnly.id,
        });
        await SongModel.deleteOne({ _id: songDeletedOnly.objectId }).exec();

        const advToIdle = await karaokeService.advanceToNextTrack(roomId, {
          expectedPlaybackVersion: adv!.playback.playbackVersion,
          expectedCurrentQueueItemId: add3.addedItem.id,
          reason: 'natural_completion',
        });

        expect(advToIdle).not.toBeNull();
        expect(advToIdle!.playback.status).toBe('idle');
        expect(advToIdle!.playback.currentQueueItemId).toBeNull();
        expect(advToIdle!.queue.items).toEqual([]);

        const deletedOnlyItem = await RoomQueueItemModel.findById(
          addDeletedOnly.addedItem.id
        ).exec();
        expect(deletedOnlyItem?.status).toBe('failed');
      });
    });

    // =========================================================================
    // 3. STARTUP RECONCILIATION
    // =========================================================================
    describe('Startup Reconciliation Safety', () => {
      it('12 & 13. reconciles an overdue active room deterministically and running twice does not advance state twice', async () => {
        const host = await createTestUser('rec_overdue_host');
        const roomId = await createRoomWithHost(host);
        const song1 = await createTestSong('OverdueOne', { durationMs: 60000 });
        const song2 = await createTestSong('QueuedTwo', { durationMs: 180000 });
        const song3 = await createTestSong('QueuedThree', { durationMs: 180000 });

        const add1 = await karaokeService.addToQueue(roomId, host.id, { songId: song1.id });
        const add2 = await karaokeService.addToQueue(roomId, host.id, { songId: song2.id });
        const add3 = await karaokeService.addToQueue(roomId, host.id, { songId: song3.id });
        karaokePlaybackWorker.cancelPrecisionTimer(roomId);

        // Backdate anchorStartedAt & playbackExpiresAt so Song 1 is overdue
        const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
        await RoomPlaybackStateModel.updateOne(
          { roomId: new Types.ObjectId(roomId) },
          {
            $set: {
              anchorStartedAt: tenMinAgo,
              playbackExpiresAt: new Date(tenMinAgo.getTime() + song1.durationMs),
            },
          }
        ).exec();

        const listenerSocket = createClient(host.token);
        await joinRoomChannel(listenerSocket, roomId);

        const playbackBroadcasts: KaraokePlaybackUpdatedPayload[] = [];
        const queueBroadcasts: KaraokeQueueUpdatedPayload[] = [];
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_PLAYBACK_UPDATED, (p) => {
          if (p.roomId === roomId) playbackBroadcasts.push(p);
        });
        listenerSocket.on(SOCKET_EVENTS.SERVER.KARAOKE_QUEUE_UPDATED, (q) => {
          if (q.roomId === roomId) queueBroadcasts.push(q);
        });

        // Pass 1: Reconcile overdue room -> completes Song 1, starts Song 2
        const pass1 = await karaokeReconciliationService.reconcileAllActiveRooms();
        const roomRes1 = pass1.details.find((d) => d.roomId === roomId);

        expect(roomRes1).toBeDefined();
        expect(roomRes1?.inconsistenciesDetected).toContain(
          'PLAYBACK_OVERDUE_FOR_NATURAL_COMPLETION'
        );
        expect(roomRes1?.actionTaken).toBe('OVERDUE_PLAYBACK_COMPLETED');
        expect(roomRes1?.reconciled).toBe(true);

        const snapAfterPass1 = await karaokeService.getKaraokeSnapshot(roomId);
        expect(snapAfterPass1.playback.status).toBe('playing');
        expect(snapAfterPass1.playback.currentQueueItemId).toBe(add2.addedItem.id);
        expect(snapAfterPass1.queue.items.map((i) => i.id)).toEqual([
          add2.addedItem.id,
          add3.addedItem.id,
        ]);
        expect(snapAfterPass1.queue.items[1]?.position).toBe(1);

        const item1Doc = await RoomQueueItemModel.findById(add1.addedItem.id).exec();
        expect(item1Doc?.status).toBe('completed');

        await new Promise((r) => setTimeout(r, 80));
        expect(playbackBroadcasts).toHaveLength(1);
        expect(queueBroadcasts).toHaveLength(1);

        // Pass 2: Running reconciliation immediately again must be a strict no-op (does NOT advance Song 2 -> Song 3)
        const pass2 = await karaokeReconciliationService.reconcileAllActiveRooms();
        const roomRes2 = pass2.details.find((d) => d.roomId === roomId);

        expect(roomRes2).toBeDefined();
        expect(roomRes2?.inconsistenciesDetected).toEqual([]);
        expect(roomRes2?.actionTaken).toBe('NONE');
        expect(roomRes2?.reconciled).toBe(false);

        const snapAfterPass2 = await karaokeService.getKaraokeSnapshot(roomId);
        expect(snapAfterPass2.playback.currentQueueItemId).toBe(add2.addedItem.id);
        expect(snapAfterPass2.playback.playbackVersion).toBe(
          snapAfterPass1.playback.playbackVersion
        );
        expect(snapAfterPass2.queue.queueVersion).toBe(snapAfterPass1.queue.queueVersion);

        await new Promise((r) => setTimeout(r, 80));
        expect(playbackBroadcasts).toHaveLength(1);
        expect(queueBroadcasts).toHaveLength(1);
      });

      it('14. reconciles overdue exhausted queues, ineligible queues, and orphaned room states without unbounded loops', async () => {
        const host = await createTestUser('exhaust_host');
        const departedSinger = await createTestUser('departed_singer');

        // Room A: Overdue playing song with empty queue
        const roomEmptyQueue = await createRoomWithHost(host);
        const songA = await createTestSong('ExhaustA', { durationMs: 30000 });
        await karaokeService.addToQueue(roomEmptyQueue, host.id, { songId: songA.id });
        karaokePlaybackWorker.cancelPrecisionTimer(roomEmptyQueue);

        // Room B: Overdue playing song where the only queued song belongs to a departed member
        const roomIneligibleNext = await createRoomWithHost(host);
        await addRoomMember(roomIneligibleNext, departedSinger);
        const songB1 = await createTestSong('ExhaustB1', { durationMs: 30000 });
        const songB2 = await createTestSong('ExhaustB2', { durationMs: 30000 });
        await karaokeService.addToQueue(roomIneligibleNext, host.id, { songId: songB1.id });
        await karaokeService.addToQueue(roomIneligibleNext, departedSinger.id, {
          songId: songB2.id,
        });
        karaokePlaybackWorker.cancelPrecisionTimer(roomIneligibleNext);
        await RoomMembershipModel.updateOne(
          { roomId: new Types.ObjectId(roomIneligibleNext), userId: departedSinger.objectId },
          { $set: { status: 'left', leftAt: new Date() } }
        ).exec();

        // Room C: Orphaned karaoke state whose Room document was deleted
        const orphanRoomId = new Types.ObjectId();
        trackedRoomIds.add(orphanRoomId.toString());
        const pastAnchor = new Date(Date.now() - 5 * 60 * 1000);
        await RoomPlaybackStateModel.create({
          roomId: orphanRoomId,
          currentQueueItemId: null,
          status: 'playing',
          positionMs: 0,
          anchorStartedAt: pastAnchor,
          playbackExpiresAt: new Date(pastAnchor.getTime() + 30000),
          playbackVersion: 1,
          queueVersion: 1,
        });

        for (const rId of [roomEmptyQueue, roomIneligibleNext]) {
          await RoomPlaybackStateModel.updateOne(
            { roomId: new Types.ObjectId(rId) },
            {
              $set: {
                anchorStartedAt: pastAnchor,
                playbackExpiresAt: new Date(pastAnchor.getTime() + 30000),
              },
            }
          ).exec();
        }

        const summary1 = await karaokeReconciliationService.reconcileAllActiveRooms();
        expect(summary1.inconsistentRoomsCount).toBeGreaterThanOrEqual(3);

        for (const rId of [roomEmptyQueue, roomIneligibleNext, orphanRoomId.toString()]) {
          const pb = await RoomPlaybackStateModel.findOne({
            roomId: new Types.ObjectId(rId),
          }).exec();
          expect(pb?.status).toBe('idle');
          expect(pb?.currentQueueItemId).toBeNull();

          const activeItems = await RoomQueueItemModel.countDocuments({
            roomId: new Types.ObjectId(rId),
            status: { $in: ['playing', 'queued'] },
          }).exec();
          expect(activeItems).toBe(0);
        }

        // Second sweep finds zero active/inconsistent rooms among these three
        const summary2 = await karaokeReconciliationService.reconcileAllActiveRooms();
        for (const rId of [roomEmptyQueue, roomIneligibleNext, orphanRoomId.toString()]) {
          expect(summary2.details.find((d) => d.roomId === rId)).toBeUndefined();
        }
      });

      it('15. isolates per-room failures so one failing room does not block other eligible rooms', async () => {
        const host = await createTestUser('iso_host');
        const roomFail = await createRoomWithHost(host);
        const roomHealthy = await createRoomWithHost(host);

        const songFail = await createTestSong('IsoFail', { durationMs: 30000 });
        const songOk1 = await createTestSong('IsoOk1', { durationMs: 30000 });
        const songOk2 = await createTestSong('IsoOk2', { durationMs: 180000 });

        await karaokeService.addToQueue(roomFail, host.id, { songId: songFail.id });
        await karaokeService.addToQueue(roomHealthy, host.id, { songId: songOk1.id });
        const okNext = await karaokeService.addToQueue(roomHealthy, host.id, {
          songId: songOk2.id,
        });
        karaokePlaybackWorker.cancelPrecisionTimer(roomFail);
        karaokePlaybackWorker.cancelPrecisionTimer(roomHealthy);

        const pastAnchor = new Date(Date.now() - 5 * 60 * 1000);
        for (const rId of [roomFail, roomHealthy]) {
          await RoomPlaybackStateModel.updateOne(
            { roomId: new Types.ObjectId(rId) },
            {
              $set: {
                anchorStartedAt: pastAnchor,
                playbackExpiresAt: new Date(pastAnchor.getTime() + 30000),
              },
            }
          ).exec();
        }

        const origAdvance = karaokeService.advanceToNextTrack.bind(karaokeService);
        vi.spyOn(karaokeService, 'advanceToNextTrack').mockImplementation(
          async (targetRoomId, opts) => {
            if (targetRoomId === roomFail) {
              throw new Error('SIMULATED_ROOM_RECONCILE_FAILURE');
            }
            return origAdvance(targetRoomId, opts);
          }
        );

        const summary = await karaokeReconciliationService.reconcileAllActiveRooms();
        const okDetail = summary.details.find((d) => d.roomId === roomHealthy);

        expect(okDetail).toBeDefined();
        expect(okDetail?.actionTaken).toBe('OVERDUE_PLAYBACK_COMPLETED');
        expect(okDetail?.reconciled).toBe(true);

        const healthySnap = await karaokeService.getPlaybackSnapshot(roomHealthy);
        expect(healthySnap.status).toBe('playing');
        expect(healthySnap.currentQueueItemId).toBe(okNext.addedItem.id);
      });

      it('16. reconciliation publishes only committed state and suppresses broadcasts when aborted', async () => {
        const host = await createTestUser('rec_pub_host');
        const roomAbort = await createRoomWithHost(host);
        const roomCommit = await createRoomWithHost(host);

        const sAbort1 = await createTestSong('RecAbort1', { durationMs: 30000 });
        const sAbort2 = await createTestSong('RecAbort2', { durationMs: 180000 });
        const sCommit1 = await createTestSong('RecCommit1', { durationMs: 30000 });
        const sCommit2 = await createTestSong('RecCommit2', { durationMs: 180000 });

        await karaokeService.addToQueue(roomAbort, host.id, { songId: sAbort1.id });
        await karaokeService.addToQueue(roomAbort, host.id, { songId: sAbort2.id });
        await karaokeService.addToQueue(roomCommit, host.id, { songId: sCommit1.id });
        const committedNext = await karaokeService.addToQueue(roomCommit, host.id, {
          songId: sCommit2.id,
        });
        karaokePlaybackWorker.cancelPrecisionTimer(roomAbort);
        karaokePlaybackWorker.cancelPrecisionTimer(roomCommit);

        const pastAnchor = new Date(Date.now() - 5 * 60 * 1000);
        for (const rId of [roomAbort, roomCommit]) {
          await RoomPlaybackStateModel.updateOne(
            { roomId: new Types.ObjectId(rId) },
            {
              $set: {
                anchorStartedAt: pastAnchor,
                playbackExpiresAt: new Date(pastAnchor.getTime() + 30000),
              },
            }
          ).exec();
        }

        const abortListener = createClient(host.token);
        const commitListener = createClient(host.token);
        await joinRoomChannel(abortListener, roomAbort);
        await joinRoomChannel(commitListener, roomCommit);

        const abortPlaybackEvents: KaraokePlaybackUpdatedPayload[] = [];
        const abortQueueEvents: KaraokeQueueUpdatedPayload[] = [];
        const commitPlaybackEvents: KaraokePlaybackUpdatedPayload[] = [];
        const commitQueueEvents: KaraokeQueueUpdatedPayload[] = [];
        let dbCurrentItemAtBroadcastTime: string | null = null;

        abortListener.on(SOCKET_EVENTS.SERVER.KARAOKE_PLAYBACK_UPDATED, (p) => {
          if (p.roomId === roomAbort) abortPlaybackEvents.push(p);
        });
        abortListener.on(SOCKET_EVENTS.SERVER.KARAOKE_QUEUE_UPDATED, (q) => {
          if (q.roomId === roomAbort) abortQueueEvents.push(q);
        });
        commitListener.on(SOCKET_EVENTS.SERVER.KARAOKE_PLAYBACK_UPDATED, async (p) => {
          if (p.roomId === roomCommit) {
            const committedInDb = await RoomPlaybackStateModel.findOne({
              roomId: new Types.ObjectId(roomCommit),
            }).exec();
            dbCurrentItemAtBroadcastTime =
              committedInDb?.currentQueueItemId?.toString() ?? null;
            commitPlaybackEvents.push(p);
          }
        });
        commitListener.on(SOCKET_EVENTS.SERVER.KARAOKE_QUEUE_UPDATED, (q) => {
          if (q.roomId === roomCommit) commitQueueEvents.push(q);
        });

        const origAdvance = karaokeService.advanceToNextTrack.bind(karaokeService);
        vi.spyOn(karaokeService, 'advanceToNextTrack').mockImplementation(
          async (targetRoomId, opts) => {
            if (targetRoomId === roomAbort) {
              throw new Error('SIMULATED_TX_ABORT_DURING_RECONCILE');
            }
            return origAdvance(targetRoomId, opts);
          }
        );

        await karaokeReconciliationService.reconcileAllActiveRooms();
        await new Promise((r) => setTimeout(r, 100));

        // Aborted room produced zero broadcasts
        expect(abortPlaybackEvents).toHaveLength(0);
        expect(abortQueueEvents).toHaveLength(0);

        // Committed room broadcast exact post-commit state strictly after DB commit
        expect(commitPlaybackEvents).toHaveLength(1);
        expect(commitQueueEvents).toHaveLength(1);
        expect(dbCurrentItemAtBroadcastTime).toBe(committedNext.addedItem.id);
        expect(commitPlaybackEvents[0]?.playback.currentQueueItemId).toBe(
          committedNext.addedItem.id
        );
        expect(commitPlaybackEvents[0]?.playback.currentItem?.song.id).toBe(sCommit2.id);
        expect(commitQueueEvents[0]?.queue.items.map((i) => i.id)).toEqual([
          committedNext.addedItem.id,
        ]);
      });
    });
  }
);
