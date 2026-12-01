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
import request from 'supertest';
import bcrypt from 'bcrypt';
import { ClientSession, Types } from 'mongoose';
import {
  LOUNGE_S1_12X12_LAYOUT,
  RoomSpatialSnapshotDtoSchema,
  buildLayoutDefinition,
  getSeatDefinition,
  isTileWalkable,
  selectDeterministicSpawn,
} from '@ktv/contracts';
import { createApp } from '../app.js';
import { connectDatabase, disconnectDatabase } from '../database/connection.js';
import {
  UnsupportedTopologyError,
  checkTransactionSupport,
  setTransactionSupported,
} from '../database/transaction.js';
import { UserModel } from '../modules/users/user.model.js';
import { RoomModel } from '../modules/rooms/room.model.js';
import { RoomMembershipModel } from '../modules/rooms/membership.model.js';
import { roomService } from '../modules/rooms/room.service.js';
import { RoomMemberSpatialStateModel } from '../modules/spatial/room-member-spatial.model.js';
import { RoomSpatialStateModel } from '../modules/spatial/room-spatial-state.model.js';
import { SpatialDomainError } from '../modules/spatial/spatial.errors.js';
import {
  STEP_DURATION_MS,
  computeMovementDirection,
  findShortestWalkPath,
} from '../modules/spatial/spatial.pathfinder.js';
import { SpatialService, spatialService } from '../modules/spatial/spatial.service.js';
import { presenceManager } from '../realtime/presence.manager.js';
import { voicePresenceStore } from '../modules/voice/voice-presence.store.js';
import { logger } from '../utils/logger.js';
import { signAccessToken } from '../utils/jwt.js';

describe(
  'S4.2: Backend Spatial Domain – Persistence, Movement, Seating & Transactions',
  { timeout: 60000 },
  () => {
    const app = createApp();
    let fastPasswordHash = '';
    let initialTxSupported = false;

    const trackedRoomIds = new Set<string>();
    const createdUserIds = new Set<string>();

    interface TestUser {
      id: string;
      objectId: Types.ObjectId;
      username: string;
      token: string;
    }

    async function createTestUser(prefix: string): Promise<TestUser> {
      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const username = `s42_${prefix}_${suffix}`.toLowerCase().slice(0, 28);
      const email = `${username}@s42-spatial-test.ktv`;

      const user = await UserModel.create({
        username,
        displayName: `Player ${prefix}`,
        email,
        passwordHash: fastPasswordHash,
        role: 'user',
        status: 'active',
        avatar: `https://example.com/${username}.png`,
      });
      createdUserIds.add(user._id.toString());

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

    async function createRoomViaService(host: TestUser, capacity = 20): Promise<string> {
      const room = await roomService.create(host.id, {
        name: `S42 Spatial Room ${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        category: 'pop',
        roomType: 'standard',
        visibility: 'public',
        capacity,
      });
      const roomId = room._id.toString();
      trackedRoomIds.add(roomId);
      return roomId;
    }

    async function createRawRoomWithoutSpatialInit(host: TestUser): Promise<string> {
      const room = await RoomModel.create({
        name: `S42 Raw Room ${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        ownerId: host.objectId,
        visibility: 'public',
        capacity: 20,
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
        joinedAt: new Date(),
      });

      return roomId;
    }

    async function cleanupS42Artifacts(): Promise<void> {
      const testUsers = await UserModel.find({
        email: { $regex: /@s42-spatial-test\.ktv$/ },
      })
        .select('_id')
        .exec();
      const userObjIds = testUsers.map((u) => u._id as Types.ObjectId);

      const testRooms = await RoomModel.find({
        $or: [
          { name: { $regex: /^S42 (Spatial|Raw) Room/ } },
          ...(userObjIds.length > 0 ? [{ ownerId: { $in: userObjIds } }] : []),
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
        await RoomMemberSpatialStateModel.deleteMany({
          roomId: { $in: allRoomObjectIds },
        }).exec();
        await RoomSpatialStateModel.deleteMany({
          roomId: { $in: allRoomObjectIds },
        }).exec();
        await RoomMembershipModel.deleteMany({
          roomId: { $in: allRoomObjectIds },
        }).exec();
        await RoomModel.deleteMany({
          _id: { $in: allRoomObjectIds },
        }).exec();
      }

      if (userObjIds.length > 0) {
        await RoomMemberSpatialStateModel.deleteMany({
          userId: { $in: userObjIds },
        }).exec();
        await RoomMembershipModel.deleteMany({
          userId: { $in: userObjIds },
        }).exec();
        await UserModel.deleteMany({
          _id: { $in: userObjIds },
        }).exec();
      }

      trackedRoomIds.clear();
      createdUserIds.clear();
    }

    async function expectSpatialError(
      promise: Promise<unknown>,
      expectedCode: string
    ): Promise<SpatialDomainError> {
      try {
        await promise;
        throw new Error(`Expected SpatialDomainError(${expectedCode}) but promise resolved`);
      } catch (err) {
        expect(err).toBeInstanceOf(SpatialDomainError);
        const spatialErr = err as SpatialDomainError;
        expect(spatialErr.code).toBe(expectedCode);
        return spatialErr;
      }
    }

    beforeAll(async () => {
      await connectDatabase();
      initialTxSupported = await checkTransactionSupport();
      expect(initialTxSupported).toBe(true);

      // Ensure unique & partial unique indexes exist on collections before concurrency tests
      await RoomMemberSpatialStateModel.syncIndexes();
      await RoomSpatialStateModel.syncIndexes();

      fastPasswordHash = await bcrypt.hash('TestPass123!', 4);
      await cleanupS42Artifacts();
    }, 30000);

    beforeEach(() => {
      setTransactionSupported(initialTxSupported);
      vi.restoreAllMocks();
    });

    afterEach(() => {
      setTransactionSupported(initialTxSupported);
      spatialService.unregisterLayout('test_island_12x12');
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await cleanupS42Artifacts();
      await disconnectDatabase();
    }, 30000);

    // =========================================================================
    // 1. PERSISTENCE & LAZY INITIALIZATION (Scenarios 1 - 5)
    // =========================================================================
    describe('1. Persistence & Concurrency-Safe Lazy Initialization', () => {
      it('1 & 2. maintains exactly one spatial document per member and preserves saved state across reload/reinitialization', async () => {
        const host = await createTestUser('persist_host');
        const member = await createTestUser('persist_mem');
        const roomId = await createRoomViaService(host);

        const joinRes = await roomService.joinRoom(roomId, member.id);
        expect(joinRes.success).toBe(true);

        // Move member to custom walkable tile (3, 5)
        const moved = await spatialService.moveMember({
          roomId,
          userId: member.id,
          destination: { col: 3, row: 5 },
          clientSeq: 1,
          correlationId: 'move_init_1',
        });
        expect(moved.memberState.position).toEqual({ col: 3, row: 5, elevation: 0 });

        // Simulate reload: re-run lazy initialization AND idempotent joinRoom
        const reinit = await spatialService.initializeMemberSpatialState(roomId, member.id);
        expect(reinit.created).toBe(false);
        expect(reinit.repaired).toBe(false);
        expect(reinit.memberState.position).toEqual({ col: 3, row: 5, elevation: 0 });
        expect(reinit.memberState.lastClientSeq).toBe(1);

        const rejoin = await roomService.joinRoom(roomId, member.id);
        expect(rejoin.success).toBe(true);
        if (rejoin.success) {
          expect(rejoin.alreadyJoined).toBe(true);
        }

        const count = await RoomMemberSpatialStateModel.countDocuments({
          roomId: new Types.ObjectId(roomId),
          userId: member.objectId,
        }).exec();
        expect(count).toBe(1);

        // Verify unique index rejects raw duplicate insert for same (roomId, userId)
        await expect(
          RoomMemberSpatialStateModel.create({
            roomId: new Types.ObjectId(roomId),
            userId: member.objectId,
            position: { col: 4, row: 10, elevation: 0 },
            direction: 'back',
            posture: 'standing',
            seatId: null,
          })
        ).rejects.toMatchObject({ code: 11000 });
      });

      it('3 & 4. handles concurrent lazy member initialization and concurrent coordinator initialization safely', async () => {
        const host = await createTestUser('conc_init_host');
        const roomId = await createRawRoomWithoutSpatialInit(host);

        // 4. 10 concurrent coordinator initializations -> exactly 1 coordinator doc at version >= 1
        const coordResults = await Promise.all(
          Array.from({ length: 10 }, () => spatialService.ensureRoomCoordinator(roomId))
        );
        expect(new Set(coordResults.map((c) => c._id.toString())).size).toBe(1);

        const coordCount = await RoomSpatialStateModel.countDocuments({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        expect(coordCount).toBe(1);

        // 3. 8 concurrent lazy member initializations for the same uninitialized host -> 1 member doc
        const memberInitResults = await Promise.all(
          Array.from({ length: 8 }, () =>
            spatialService.initializeMemberSpatialState(roomId, host.id)
          )
        );

        const expectedSpawn = selectDeterministicSpawn(LOUNGE_S1_12X12_LAYOUT, roomId, host.id);
        for (const res of memberInitResults) {
          expect(res.memberState.position).toEqual(expectedSpawn.position);
          expect(res.memberState.direction).toBe('back');
        }

        const memberDocCount = await RoomMemberSpatialStateModel.countDocuments({
          roomId: new Types.ObjectId(roomId),
          userId: host.objectId,
        }).exec();
        expect(memberDocCount).toBe(1);
      });

      it('5. survives fresh service instance reconnect assumptions and explicitly repairs corrupted persisted coordinates with warning log', async () => {
        const host = await createTestUser('restart_host');
        const roomId = await createRoomViaService(host);

        await spatialService.occupySeat({
          roomId,
          userId: host.id,
          seatId: 'seat_vip_1',
          clientSeq: 1,
          correlationId: 'sit_restart_1',
        });

        // Simulate server process restart with a brand-new stateless SpatialService instance
        const freshInstance = new SpatialService();
        const snap = await freshInstance.getSnapshot(roomId, host.id);
        expect(RoomSpatialSnapshotDtoSchema.safeParse(snap).success).toBe(true);
        expect(snap.avatars).toHaveLength(1);
        expect(snap.avatars[0]?.seatId).toBe('seat_vip_1');
        expect(snap.seats.find((s) => s.id === 'seat_vip_1')?.occupiedBy).toBe(host.id);

        // Corrupt DB position to stage blocked tile while marked standing -> verify explicit logged repair
        const warnSpy = vi.spyOn(logger, 'warn');
        await RoomMemberSpatialStateModel.updateOne(
          { roomId: new Types.ObjectId(roomId), userId: host.objectId },
          {
            $set: {
              posture: 'standing',
              seatId: null,
              position: { col: 5, row: 2, elevation: 14 },
            },
          }
        ).exec();

        const repaired = await freshInstance.initializeMemberSpatialState(roomId, host.id);
        expect(repaired.repaired).toBe(true);
        expect(isTileWalkable(LOUNGE_S1_12X12_LAYOUT, repaired.memberState.position.col, repaired.memberState.position.row)).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      });
    });

    // =========================================================================
    // 2. MOVEMENT VALIDATION, BFS & COMMAND SEQUENCING (Scenarios 6 - 15)
    // =========================================================================
    describe('2. Movement Validation, Deterministic BFS & Sequencing', () => {
      it('6, 12 & 13. produces deterministic 4-directional shortest path, direction, and movement metadata', async () => {
        const host = await createTestUser('move_host');
        const roomId = await createRoomViaService(host);

        // Place host at known walkable tile (4, 10)
        const step1 = await spatialService.moveMember({
          roomId,
          userId: host.id,
          destination: { col: 4, row: 10 },
          clientSeq: 1,
          correlationId: 'move_known_origin',
        });
        expect(step1.to).toEqual({ col: 4, row: 10, elevation: 0 });

        // Move around main sofa (cols 4..6, row 7) & coffee table (cols 5..6, row 6) up to (5, 5)
        const beforeMs = Date.now();
        const moveRes = await spatialService.moveMember({
          roomId,
          userId: host.id,
          destination: { col: 5, row: 5 },
          clientSeq: 2,
          correlationId: 'move_around_sofa',
        });
        const afterMs = Date.now();

        expect(moveRes.from).toEqual({ col: 4, row: 10, elevation: 0 });
        expect(moveRes.to).toEqual({ col: 5, row: 5, elevation: 0 });
        expect(moveRes.path.length).toBeGreaterThan(0);
        expect(moveRes.path[moveRes.path.length - 1]).toEqual({ col: 5, row: 5, elevation: 0 });
        expect(moveRes.durationMs).toBe(moveRes.path.length * STEP_DURATION_MS);
        expect(moveRes.startedAt).toBeGreaterThanOrEqual(beforeMs);
        expect(moveRes.startedAt).toBeLessThanOrEqual(afterMs);

        // Verify every step in path is strictly 4-directional (Manhattan distance === 1) and walkable
        let prev = { col: moveRes.from.col, row: moveRes.from.row };
        for (const node of moveRes.path) {
          const dist = Math.abs(node.col - prev.col) + Math.abs(node.row - prev.row);
          expect(dist).toBe(1);
          expect(isTileWalkable(LOUNGE_S1_12X12_LAYOUT, node.col, node.row)).toBe(true);
          prev = { col: node.col, row: node.row };
        }

        // Verify deterministic BFS repeatability
        const directBfsA = findShortestWalkPath(
          LOUNGE_S1_12X12_LAYOUT,
          { col: 4, row: 10 },
          { col: 5, row: 5 }
        );
        const directBfsB = findShortestWalkPath(
          LOUNGE_S1_12X12_LAYOUT,
          { col: 4, row: 10 },
          { col: 5, row: 5 }
        );
        expect(directBfsA.path).toEqual(directBfsB.path);
        expect(moveRes.path).toEqual(directBfsA.path);

        // 12. Dominant-axis direction & equal-axis tie-breaker verification
        expect(computeMovementDirection({ col: 5, row: 8 }, { col: 5, row: 4 })).toBe('back');
        expect(computeMovementDirection({ col: 5, row: 4 }, { col: 5, row: 9 })).toBe('front');
        expect(computeMovementDirection({ col: 7, row: 5 }, { col: 2, row: 5 })).toBe('left');
        expect(computeMovementDirection({ col: 2, row: 5 }, { col: 7, row: 5 })).toBe('right');
        // Equal-axis |dRow| === |dCol| tie-breaker: row axis wins
        expect(computeMovementDirection({ col: 5, row: 8 }, { col: 7, row: 6 })).toBe('back');
        expect(computeMovementDirection({ col: 5, row: 6 }, { col: 3, row: 8 })).toBe('front');
      });

      it('7, 8, 9 & 10. rejects out-of-grid, blocked furniture, seat anchors, stage area, and unreachable tiles', async () => {
        const host = await createTestUser('reject_move_host');
        const roomId = await createRoomViaService(host);

        // 7. Out-of-grid & non-integer destinations -> INVALID_DESTINATION
        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: -1, row: 5 },
            clientSeq: 1,
            correlationId: 'bad_neg',
          }),
          'INVALID_DESTINATION'
        );
        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: 12, row: 5 },
            clientSeq: 1,
            correlationId: 'bad_overflow',
          }),
          'INVALID_DESTINATION'
        );
        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: 4.5, row: 5 },
            clientSeq: 1,
            correlationId: 'bad_float',
          }),
          'INVALID_DESTINATION'
        );

        // 8. Blocked furniture (coffee table, speaker, back wall, seat anchor) -> TILE_NOT_WALKABLE
        for (const blocked of [
          { col: 5, row: 6 }, // coffee table
          { col: 3, row: 1 }, // left speaker
          { col: 4, row: 0 }, // back wall clearance
          { col: 5, row: 7 }, // main sofa seat anchor
          { col: 9, row: 9 }, // VIP sofa seat anchor
        ]) {
          await expectSpatialError(
            spatialService.moveMember({
              roomId,
              userId: host.id,
              destination: blocked,
              clientSeq: 1,
              correlationId: `blocked_${blocked.col}_${blocked.row}`,
            }),
            'TILE_NOT_WALKABLE'
          );
        }

        // 9. Stage restricted area (col 4..7, row 1..3) -> TILE_NOT_WALKABLE
        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: 6, row: 2 },
            clientSeq: 1,
            correlationId: 'stage_singer_tile',
          }),
          'TILE_NOT_WALKABLE'
        );

        // 10a. Path exceeding maxSteps -> PATH_BLOCKED
        await expectSpatialError(
          spatialService.moveMember(
            {
              roomId,
              userId: host.id,
              destination: { col: 1, row: 4 },
              clientSeq: 1,
              correlationId: 'too_far_steps',
            },
            { maxSteps: 2 }
          ),
          'PATH_BLOCKED'
        );

        // 10b. Completely enclosed unreachable walkable island -> PATH_BLOCKED
        const islandLayout = buildLayoutDefinition({
          id: 'test_island_12x12',
          name: 'Island Test Layout',
          cols: 12,
          rows: 12,
          tileDimensions: { width: 64, height: 32 },
          stageArea: LOUNGE_S1_12X12_LAYOUT.stageArea,
          obstacles: [
            // Surround walkable tile (10, 2) completely with blocked walls on all 4 sides
            { id: 'w_top', kind: 'furniture', originCol: 10, originRow: 1, widthCols: 1, depthRows: 1, elevation: 0 },
            { id: 'w_bot', kind: 'furniture', originCol: 10, originRow: 3, widthCols: 1, depthRows: 1, elevation: 0 },
            { id: 'w_left', kind: 'furniture', originCol: 9, originRow: 2, widthCols: 1, depthRows: 1, elevation: 0 },
            { id: 'w_right', kind: 'furniture', originCol: 11, originRow: 2, widthCols: 1, depthRows: 1, elevation: 0 },
          ],
          seats: [],
          spawnZone: { minCol: 2, maxCol: 4, minRow: 10, maxRow: 10 },
        });
        spatialService.registerLayout(islandLayout);

        const islandRoomId = await createRawRoomWithoutSpatialInit(host);
        await spatialService.ensureRoomCoordinator(islandRoomId, 'test_island_12x12');
        await spatialService.initializeMemberSpatialState(islandRoomId, host.id, 'test_island_12x12');

        await expectSpatialError(
          spatialService.moveMember({
            roomId: islandRoomId,
            userId: host.id,
            destination: { col: 10, row: 2 },
            clientSeq: 1,
            correlationId: 'unreachable_island',
          }),
          'PATH_BLOCKED'
        );
      });

      it('11, 14 & 15. handles zero-displacement moves, rejects stale clientSeq/memberVersion, and deduplicates correlationId', async () => {
        const host = await createTestUser('seq_host');
        const roomId = await createRoomViaService(host);

        const firstMove = await spatialService.moveMember({
          roomId,
          userId: host.id,
          destination: { col: 4, row: 9 },
          clientSeq: 1,
          correlationId: 'corr_move_1',
        });

        // 15. Duplicate correlationId returns identical committed result without bumping versions
        const replayMove = await spatialService.moveMember({
          roomId,
          userId: host.id,
          destination: { col: 4, row: 9 },
          clientSeq: 1,
          correlationId: 'corr_move_1',
        });
        expect(replayMove.memberVersion).toBe(firstMove.memberVersion);
        expect(replayMove.spatialVersion).toBe(firstMove.spatialVersion);
        expect(replayMove.startedAt).toBe(firstMove.startedAt);

        // 14. Stale clientSeq (<= 1) with new correlationId -> STALE_CLIENT_SEQUENCE
        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: 5, row: 9 },
            clientSeq: 1,
            correlationId: 'corr_stale_seq',
          }),
          'STALE_CLIENT_SEQUENCE'
        );

        // Stale expectedMemberVersion -> STALE_MEMBER_VERSION
        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: 5, row: 9 },
            clientSeq: 2,
            correlationId: 'corr_stale_ver',
            expectedMemberVersion: 999,
          }),
          'STALE_MEMBER_VERSION'
        );

        // 11. Same source and destination -> empty path, 0 duration, preserved direction, advances clientSeq
        const sameTileMove = await spatialService.moveMember({
          roomId,
          userId: host.id,
          destination: { col: 4, row: 9 },
          clientSeq: 2,
          correlationId: 'corr_same_tile',
        });
        expect(sameTileMove.path).toEqual([]);
        expect(sameTileMove.durationMs).toBe(0);
        expect(sameTileMove.to).toEqual({ col: 4, row: 9, elevation: 0 });
        expect(sameTileMove.direction).toBe(firstMove.direction);
        expect(sameTileMove.memberState.lastClientSeq).toBe(2);
      });
    });

    // =========================================================================
    // 3. SEATING OWNERSHIP & CONTENTION (Scenarios 16 - 23)
    // =========================================================================
    describe('3. Seating Ownership, Contention, Atomic Swap & Vacate', () => {
      it('16, 17 & 18. enforces single-winner concurrent seat claim via MongoDB partial unique index and one seat per member', async () => {
        const host = await createTestUser('seat_host');
        const roomId = await createRoomViaService(host, 20);

        const contenders: TestUser[] = [host];
        for (let i = 1; i <= 4; i++) {
          const u = await createTestUser(`contender_${i}`);
          await roomService.joinRoom(roomId, u.id);
          contenders.push(u);
        }

        // 17. 5 users race concurrently with Promise.all for seat_vip_1
        const outcomes = await Promise.allSettled(
          contenders.map((u, idx) =>
            spatialService.occupySeat({
              roomId,
              userId: u.id,
              seatId: 'seat_vip_1',
              clientSeq: 1,
              correlationId: `race_vip1_${idx}`,
            })
          )
        );

        const winners = outcomes.filter((o) => o.status === 'fulfilled');
        const losers = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];

        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(4);
        for (const loser of losers) {
          expect(loser.reason).toBeInstanceOf(SpatialDomainError);
          expect((loser.reason as SpatialDomainError).code).toBe('SEAT_ALREADY_OCCUPIED');
        }

        // Verify partial unique index directly at MongoDB level while allowing multiple seatId: null docs
        const seatedDocs = await RoomMemberSpatialStateModel.find({
          roomId: new Types.ObjectId(roomId),
          seatId: 'seat_vip_1',
        }).exec();
        expect(seatedDocs).toHaveLength(1);

        const standingNullDocs = await RoomMemberSpatialStateModel.find({
          roomId: new Types.ObjectId(roomId),
          seatId: null,
        }).exec();
        expect(standingNullDocs).toHaveLength(4);
      });

      it('19, 20, 21, 22 & 23. supports atomic seat swap, preserves seat on failed swap, vacates cleanly, and survives reload', async () => {
        const host = await createTestUser('swap_host');
        const rival = await createTestUser('swap_rival');
        const roomId = await createRoomViaService(host);
        await roomService.joinRoom(roomId, rival.id);

        // 16. Host claims seat_sofa_main_1; Rival claims seat_vip_1
        const sit1 = await spatialService.occupySeat({
          roomId,
          userId: host.id,
          seatId: 'seat_sofa_main_1',
          clientSeq: 1,
          correlationId: 'host_sit_1',
        });
        expect(sit1.memberState.posture).toBe('sitting');
        expect(sit1.memberState.seatId).toBe('seat_sofa_main_1');
        expect(sit1.memberState.position).toEqual({ col: 4, row: 7, elevation: 6 });

        await spatialService.occupySeat({
          roomId,
          userId: rival.id,
          seatId: 'seat_vip_1',
          clientSeq: 1,
          correlationId: 'rival_sit_vip1',
        });

        // 18 & 19. Host swaps from seat_sofa_main_1 -> seat_sofa_main_2 atomically
        const swapOk = await spatialService.occupySeat({
          roomId,
          userId: host.id,
          seatId: 'seat_sofa_main_2',
          clientSeq: 2,
          correlationId: 'host_swap_2',
        });
        expect(swapOk.previousSeatId).toBe('seat_sofa_main_1');
        expect(swapOk.seatId).toBe('seat_sofa_main_2');

        const snapAfterSwap = await spatialService.getSnapshot(roomId, host.id);
        expect(snapAfterSwap.seats.find((s) => s.id === 'seat_sofa_main_1')?.occupiedBy).toBeNull();
        expect(snapAfterSwap.seats.find((s) => s.id === 'seat_sofa_main_2')?.occupiedBy).toBe(host.id);
        expect(
          snapAfterSwap.seats.filter((s) => s.occupiedBy === host.id)
        ).toHaveLength(1);

        // 20. Failed swap into Rival's occupied seat_vip_1 preserves Host's seat_sofa_main_2 & spatialVersion
        const preFailCoord = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();

        await expectSpatialError(
          spatialService.occupySeat({
            roomId,
            userId: host.id,
            seatId: 'seat_vip_1',
            clientSeq: 3,
            correlationId: 'host_swap_fail',
          }),
          'SEAT_ALREADY_OCCUPIED'
        );

        const postFailCoord = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        expect(postFailCoord?.spatialVersion).toBe(preFailCoord?.spatialVersion);

        const hostAfterFail = await RoomMemberSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
          userId: host.objectId,
        }).exec();
        expect(hostAfterFail?.seatId).toBe('seat_sofa_main_2');
        expect(hostAfterFail?.lastClientSeq).toBe(2);

        // 23. Seat ownership survives REST snapshot & reload reinitialization
        const httpSnap = await request(app)
          .get(`/api/v1/rooms/${roomId}/spatial`)
          .set('Authorization', `Bearer ${host.token}`);
        expect(httpSnap.status).toBe(200);
        expect(httpSnap.body.success).toBe(true);
        const parsedHttpSnap = RoomSpatialSnapshotDtoSchema.parse(httpSnap.body.data);
        expect(parsedHttpSnap.seats.find((s) => s.id === 'seat_sofa_main_2')?.occupiedBy).toBe(host.id);

        // 21. Vacate releases seat_sofa_main_2 onto its walkable entryTile (5, 8, 0)
        const expectedEntry = getSeatDefinition(LOUNGE_S1_12X12_LAYOUT, 'seat_sofa_main_2')!.entryTile;
        const vacated = await spatialService.vacateSeat({
          roomId,
          userId: host.id,
          clientSeq: 3,
          correlationId: 'host_vacate_1',
        });
        expect(vacated.previousSeatId).toBe('seat_sofa_main_2');
        expect(vacated.seatId).toBeNull();
        expect(vacated.memberState.posture).toBe('standing');
        expect(vacated.memberState.position).toEqual(expectedEntry);

        // 22. Repeated vacate: duplicate correlationId replays without bump; new clientSeq stays at current tile
        const vacatedReplay = await spatialService.vacateSeat({
          roomId,
          userId: host.id,
          clientSeq: 3,
          correlationId: 'host_vacate_1',
        });
        expect(vacatedReplay.spatialVersion).toBe(vacated.spatialVersion);

        const vacatedAgain = await spatialService.vacateSeat({
          roomId,
          userId: host.id,
          clientSeq: 4,
          correlationId: 'host_vacate_already_standing',
        });
        expect(vacatedAgain.previousSeatId).toBeNull();
        expect(vacatedAgain.seatId).toBeNull();
        expect(vacatedAgain.memberState.position).toEqual(expectedEntry);
        expect(vacatedAgain.memberState.lastClientSeq).toBe(4);
      });
    });

    // =========================================================================
    // 4. TRANSACTION & ATOMICITY GUARANTEES (Scenarios 24 - 29)
    // =========================================================================
    describe('4. Multi-Document ACID Transaction Guarantees', () => {
      it('24, 25, 27 & 28. commits member state and room spatialVersion atomically and rolls back both on failure', async () => {
        const host = await createTestUser('tx_host');
        const roomId = await createRoomViaService(host);

        const beforeMember = await RoomMemberSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
          userId: host.objectId,
        }).exec();
        const beforeCoord = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();

        // 24. Spy on RoomSpatialStateModel.findOneAndUpdate during moveMember to prove uncommitted isolation
        const origCoordUpdate = RoomSpatialStateModel.findOneAndUpdate.bind(RoomSpatialStateModel);
        let outsideMemberPosBeforeCommit: { col: number; row: number } | null = null;
        let sessionPassedToCoord = false;

        const spy24 = vi
          .spyOn(RoomSpatialStateModel, 'findOneAndUpdate')
          .mockImplementation(((filter: unknown, update: unknown, opts?: { session?: ClientSession }) => {
            if (opts?.session) {
              sessionPassedToCoord = true;
            }
            const query = origCoordUpdate(filter as never, update as never, opts as never);
            const origExec = query.exec.bind(query);
            query.exec = (async () => {
              const nonSessionMember = await RoomMemberSpatialStateModel.findOne({
                roomId: new Types.ObjectId(roomId),
                userId: host.objectId,
              }).exec();
              outsideMemberPosBeforeCommit = nonSessionMember
                ? { col: nonSessionMember.position.col, row: nonSessionMember.position.row }
                : null;
              return origExec();
            }) as typeof query.exec;
            return query;
          }) as typeof RoomSpatialStateModel.findOneAndUpdate);

        const committedMove = await spatialService.moveMember({
          roomId,
          userId: host.id,
          destination: { col: 3, row: 8 },
          clientSeq: 1,
          correlationId: 'tx_atomic_commit',
        });
        spy24.mockRestore();

        expect(sessionPassedToCoord).toBe(true);
        // Outside session saw pre-commit spawn position while member update was still uncommitted!
        expect(outsideMemberPosBeforeCommit).toEqual({
          col: beforeMember!.position.col,
          row: beforeMember!.position.row,
        });
        expect(committedMove.spatialVersion).toBe(beforeCoord!.spatialVersion + 1);
        expect(committedMove.memberVersion).toBe(beforeMember!.memberVersion + 1);

        // 25 & 28. Failed spatialVersion increment aborts transaction and rolls back member mutation!
        const spyFailCoord = vi
          .spyOn(RoomSpatialStateModel, 'findOneAndUpdate')
          .mockImplementation((() => ({
            exec: async () => {
              throw new Error('SIMULATED_COORD_VERSION_FAILURE');
            },
          })) as unknown as typeof RoomSpatialStateModel.findOneAndUpdate);

        await expect(
          spatialService.occupySeat({
            roomId,
            userId: host.id,
            seatId: 'seat_vip_2',
            clientSeq: 2,
            correlationId: 'tx_abort_on_coord_fail',
          })
        ).rejects.toThrow('SIMULATED_COORD_VERSION_FAILURE');
        spyFailCoord.mockRestore();

        const memberAfterAbort = await RoomMemberSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
          userId: host.objectId,
        }).exec();
        const coordAfterAbort = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();

        expect(memberAfterAbort?.seatId).toBeNull();
        expect(memberAfterAbort?.posture).toBe('standing');
        expect({
          col: memberAfterAbort?.position.col,
          row: memberAfterAbort?.position.row,
          elevation: memberAfterAbort?.position.elevation,
        }).toEqual({ col: 3, row: 8, elevation: 0 });
        expect(memberAfterAbort?.memberVersion).toBe(committedMove.memberVersion);
        expect(memberAfterAbort?.lastClientSeq).toBe(1);
        expect(coordAfterAbort?.spatialVersion).toBe(committedMove.spatialVersion);

        // 27. Failed member mutation does NOT increment spatialVersion
        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: 6, row: 2 }, // blocked stage tile
            clientSeq: 2,
            correlationId: 'tx_fail_member_check',
          }),
          'TILE_NOT_WALKABLE'
        );
        const coordAfterMemberFail = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        expect(coordAfterMemberFail?.spatialVersion).toBe(committedMove.spatialVersion);

        // Also verify fail-closed behavior if transactions are unsupported
        setTransactionSupported(false);
        await expect(
          spatialService.moveMember({
            roomId,
            userId: host.id,
            destination: { col: 3, row: 9 },
            clientSeq: 2,
            correlationId: 'tx_unsupported_fail_closed',
          })
        ).rejects.toBeInstanceOf(UnsupportedTopologyError);
        setTransactionSupported(initialTxSupported);
      });

      it('26 & 29. handles TransientTransactionError retries idempotently with zero in-transaction external side effects', async () => {
        const host = await createTestUser('retry_host');
        const roomId = await createRoomViaService(host);

        const preCoord = await RoomSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        const preMember = await RoomMemberSpatialStateModel.findOne({
          roomId: new Types.ObjectId(roomId),
          userId: host.objectId,
        }).exec();

        const origCoordUpdate = RoomSpatialStateModel.findOneAndUpdate.bind(RoomSpatialStateModel);
        let attempts = 0;

        // Provoke a genuine MongoDB WriteConflict on attempt 1 so session.withTransaction retries naturally
        const retrySpy = vi
          .spyOn(RoomSpatialStateModel, 'findOneAndUpdate')
          .mockImplementation(((filter: unknown, update: unknown, opts?: { session?: ClientSession }) => {
            const query = origCoordUpdate(filter as never, update as never, opts as never);
            const origExec = query.exec.bind(query);
            query.exec = (async () => {
              attempts++;
              if (attempts === 1 && opts?.session) {
                await RoomSpatialStateModel.updateOne(
                  { roomId: new Types.ObjectId(roomId) },
                  { $set: { updatedAt: new Date() } }
                ).exec();
              }
              return origExec();
            }) as typeof query.exec;
            return query;
          }) as typeof RoomSpatialStateModel.findOneAndUpdate);

        const warnSpy = vi.spyOn(logger, 'warn');

        const res = await spatialService.occupySeat({
          roomId,
          userId: host.id,
          seatId: 'seat_vip_3',
          clientSeq: 1,
          correlationId: 'retry_sit_vip3',
        });
        retrySpy.mockRestore();

        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(res.seatId).toBe('seat_vip_3');
        expect(res.memberVersion).toBe(preMember!.memberVersion + 1);
        expect(res.spatialVersion).toBe(preCoord!.spatialVersion + 1);
        expect(warnSpy).not.toHaveBeenCalled();
      });
    });

    // =========================================================================
    // 5. ROOM LIFECYCLE & PRESENCE SEPARATION (Scenarios 30 - 35)
    // =========================================================================
    describe('5. Room Lifecycle Integration & Disconnect Persistence', () => {
      it('30, 31, 32 & 33. cleans up on leave, kick, and close while preserving state on host transfer', async () => {
        const host = await createTestUser('life_host');
        const leaver = await createTestUser('life_leaver');
        const kickee = await createTestUser('life_kickee');
        const newHost = await createTestUser('life_newhost');
        const outsider = await createTestUser('life_outsider');

        const roomId = await createRoomViaService(host, 20);
        await roomService.joinRoom(roomId, leaver.id);
        await roomService.joinRoom(roomId, kickee.id);
        await roomService.joinRoom(roomId, newHost.id);

        // Unauthorized & non-member REST checks
        const unauthRes = await request(app).get(`/api/v1/rooms/${roomId}/spatial`);
        expect(unauthRes.status).toBe(401);

        const nonMemberRes = await request(app)
          .get(`/api/v1/rooms/${roomId}/spatial`)
          .set('Authorization', `Bearer ${outsider.token}`);
        expect(nonMemberRes.status).toBe(403);

        // Seat leaver, kickee, and newHost
        await spatialService.occupySeat({
          roomId,
          userId: leaver.id,
          seatId: 'seat_sofa_main_1',
          clientSeq: 1,
          correlationId: 'leaver_sit',
        });
        await spatialService.occupySeat({
          roomId,
          userId: kickee.id,
          seatId: 'seat_sofa_main_2',
          clientSeq: 1,
          correlationId: 'kickee_sit',
        });
        await spatialService.occupySeat({
          roomId,
          userId: newHost.id,
          seatId: 'seat_vip_4',
          clientSeq: 1,
          correlationId: 'newhost_sit',
        });

        // 30. Leave deletes leaver's spatial state and frees seat_sofa_main_1
        const leaveRes = await roomService.leaveRoom(roomId, leaver.id);
        expect(leaveRes.success).toBe(true);

        const snapAfterLeave = await spatialService.getSnapshot(roomId, host.id);
        expect(snapAfterLeave.avatars.find((a) => a.userId === leaver.id)).toBeUndefined();
        expect(
          snapAfterLeave.seats.find((s) => s.id === 'seat_sofa_main_1')?.occupiedBy
        ).toBeNull();

        // 31. Kick deletes kickee's spatial state, frees seat_sofa_main_2, and blocks kicked member
        const kickRes = await roomService.kickMember(roomId, host.id, kickee.id, 'Rule violation');
        expect(kickRes.success).toBe(true);

        const snapAfterKick = await spatialService.getSnapshot(roomId, host.id);
        expect(snapAfterKick.avatars.find((a) => a.userId === kickee.id)).toBeUndefined();
        expect(
          snapAfterKick.seats.find((s) => s.id === 'seat_sofa_main_2')?.occupiedBy
        ).toBeNull();

        await expectSpatialError(
          spatialService.moveMember({
            roomId,
            userId: kickee.id,
            destination: { col: 4, row: 9 },
            clientSeq: 2,
            correlationId: 'kicked_move_attempt',
          }),
          'FORBIDDEN_NOT_MEMBER'
        );

        // 33. Host transfer preserves all remaining positions and seats
        const transferRes = await roomService.transferHost(roomId, host.id, newHost.id);
        expect(transferRes.success).toBe(true);

        const snapAfterTransfer = await spatialService.getSnapshot(roomId, newHost.id);
        expect(
          snapAfterTransfer.seats.find((s) => s.id === 'seat_vip_4')?.occupiedBy
        ).toBe(newHost.id);
        expect(snapAfterTransfer.avatars.map((a) => a.userId).sort()).toEqual(
          [host.id, newHost.id].sort()
        );

        // 32. Room close deletes all member spatial documents and the room spatial coordinator
        const closedRoom = await roomService.closeRoom(roomId);
        expect(closedRoom?.status).toBe('closed');

        const remainingMembers = await RoomMemberSpatialStateModel.countDocuments({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        const remainingCoords = await RoomSpatialStateModel.countDocuments({
          roomId: new Types.ObjectId(roomId),
        }).exec();
        expect(remainingMembers).toBe(0);
        expect(remainingCoords).toBe(0);

        const closedHttpRes = await request(app)
          .get(`/api/v1/rooms/${roomId}/spatial`)
          .set('Authorization', `Bearer ${newHost.token}`);
        expect(closedHttpRes.status).toBe(400);
      });

      it('34 & 35. preserves spatial position and seat ownership across socket disconnect grace expiry and LiveKit voice disconnect', async () => {
        const host = await createTestUser('disc_host');
        const member = await createTestUser('disc_mem');
        const roomId = await createRoomViaService(host);
        await roomService.joinRoom(roomId, member.id);

        await spatialService.occupySeat({
          roomId,
          userId: member.id,
          seatId: 'seat_vip_2',
          clientSeq: 1,
          correlationId: 'disc_sit_vip2',
        });

        // 34. Simulate Socket.IO connect + unexpected disconnect past grace period (50ms)
        presenceManager.addSocket(roomId, member.id, member.username, 'sock_s42_1', 'member');
        await new Promise<void>((resolve) => {
          presenceManager.handleDisconnect('sock_s42_1', 50, () => resolve());
        });
        expect(presenceManager.isUserOnlineInRoom(roomId, member.id)).toBe(false);

        // 35. Simulate LiveKit voice join + disconnect
        const voiceIdentity = `${member.id}_vps_test123`;
        voicePresenceStore.markParticipantJoined({
          roomId,
          userId: member.id,
          username: member.username,
          displayName: member.username,
          identity: voiceIdentity,
        });
        voicePresenceStore.markParticipantLeft(roomId, member.id, voiceIdentity);
        expect(voicePresenceStore.getRoomSnapshot(roomId)).toHaveLength(0);

        // Spatial state & seat ownership remain 100% intact
        const snap = await spatialService.getSnapshot(roomId, member.id);
        const memberAvatar = snap.avatars.find((a) => a.userId === member.id);
        expect(memberAvatar).toBeDefined();
        expect(memberAvatar?.seatId).toBe('seat_vip_2');
        expect(memberAvatar?.posture).toBe('sitting');
        expect(snap.seats.find((s) => s.id === 'seat_vip_2')?.occupiedBy).toBe(member.id);
      });
    });
  }
);
