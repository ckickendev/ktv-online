import { ClientSession, Types } from 'mongoose';
import {
  DEFAULT_ROOM_LAYOUT_ID,
  RoomLayoutDefinition,
  RoomMemberSpatialState,
  RoomSeatDto,
  RoomSpatialAvatarDto,
  RoomSpatialSnapshotDto,
  SpatialMoveCommandInput,
  SpatialMoveResultDto,
  SpatialSeatOccupyInput,
  SpatialSeatResultDto,
  SpatialSeatVacateInput,
  getRoomLayout,
  getSeatDefinition,
  isTileWalkable,
  selectDeterministicSpawn,
} from '@ktv/contracts';
import {
  UnsupportedTopologyError,
  checkTransactionSupport,
  isTransactionSupported,
  runInTransaction,
} from '../../database/transaction.js';
import { RoomModel } from '../rooms/room.model.js';
import { RoomMembershipModel } from '../rooms/membership.model.js';
import { logger } from '../../utils/logger.js';
import {
  CachedSpatialCommandSnapshot,
  IRoomMemberSpatialStateDocument,
  RoomMemberSpatialStateModel,
  toRoomMemberSpatialStateDto,
} from './room-member-spatial.model.js';
import {
  IRoomSpatialStateDocument,
  RoomSpatialStateModel,
} from './room-spatial-state.model.js';
import { SpatialDomainError } from './spatial.errors.js';
import { spatialPublicationCoordinator } from './spatial-publication.coordinator.js';
import {
  MAX_BFS_PATH_STEPS,
  STEP_DURATION_MS,
  computeMovementDirection,
  findShortestWalkPath,
  validateWalkDestination,
} from './spatial.pathfinder.js';

function isMongoDuplicateKeyError(
  err: unknown
): err is { code: number; message?: string; keyPattern?: Record<string, unknown> } {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 11000
  );
}

export function isValidPersistedMemberState(
  layout: RoomLayoutDefinition,
  doc: Pick<IRoomMemberSpatialStateDocument, 'position' | 'posture' | 'seatId'>
): boolean {
  if (!doc.position || !Number.isInteger(doc.position.col) || !Number.isInteger(doc.position.row)) {
    return false;
  }

  if (doc.posture === 'sitting') {
    if (!doc.seatId || typeof doc.seatId !== 'string') {
      return false;
    }
    const seat = getSeatDefinition(layout, doc.seatId);
    if (!seat) {
      return false;
    }
    return (
      doc.position.col === seat.anchor.col &&
      doc.position.row === seat.anchor.row &&
      doc.position.elevation === seat.anchor.elevation
    );
  }

  if (doc.posture === 'standing') {
    if (doc.seatId !== null) {
      return false;
    }
    return (
      doc.position.elevation === 0 &&
      isTileWalkable(layout, doc.position.col, doc.position.row)
    );
  }

  return false;
}

export class SpatialService {
  private readonly customLayouts = new Map<string, RoomLayoutDefinition>();

  /**
   * Registers an additional room layout definition (e.g. future room types or isolated pathfinding tests).
   */
  public registerLayout(layout: RoomLayoutDefinition): void {
    this.customLayouts.set(layout.id, layout);
  }

  public unregisterLayout(layoutId: string): void {
    this.customLayouts.delete(layoutId);
  }

  public resolveLayout(layoutId: string = DEFAULT_ROOM_LAYOUT_ID): RoomLayoutDefinition {
    const layout = this.customLayouts.get(layoutId) ?? getRoomLayout(layoutId);
    if (!layout) {
      throw new SpatialDomainError(
        'INVALID_SPATIAL_STATE',
        500,
        `Unknown room spatial layout: "${layoutId}"`
      );
    }
    return layout;
  }

  /**
   * Executes a spatial domain callback inside a mandatory MongoDB multi-document ACID transaction.
   * Fails closed with `UnsupportedTopologyError` if the deployment does not support sessions/transactions.
   */
  private async runSpatialTransaction<T>(
    fn: (session: ClientSession) => Promise<T>
  ): Promise<T> {
    if (!isTransactionSupported()) {
      await checkTransactionSupport();
    }

    if (!isTransactionSupported()) {
      throw new UnsupportedTopologyError(
        'Spatial domain mutations require a MongoDB replica set supporting multi-document ACID transactions.'
      );
    }

    return runInTransaction(async (session: ClientSession | null) => {
      if (!session) {
        throw new UnsupportedTopologyError(
          'Active MongoDB ClientSession is required for atomic member spatial state and room spatialVersion mutations.'
        );
      }
      return fn(session);
    });
  }

  /**
   * Race-safe initialization of the per-room `RoomSpatialState` coordinator document.
   * Concurrent calls never overwrite an existing coordinator or reset `spatialVersion`.
   */
  public async ensureRoomCoordinator(
    roomId: string,
    layoutId: string = DEFAULT_ROOM_LAYOUT_ID
  ): Promise<IRoomSpatialStateDocument> {
    if (!Types.ObjectId.isValid(roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }

    this.resolveLayout(layoutId);
    const roomObjectId = new Types.ObjectId(roomId);

    const existing = await RoomSpatialStateModel.findOne({ roomId: roomObjectId }).exec();
    if (existing) {
      return existing;
    }

    try {
      const created = await RoomSpatialStateModel.findOneAndUpdate(
        { roomId: roomObjectId },
        {
          $setOnInsert: {
            roomId: roomObjectId,
            layoutId,
            spatialVersion: 1,
          },
        },
        { upsert: true, new: true }
      ).exec();

      if (created) {
        return created;
      }
    } catch (err: unknown) {
      if (!isMongoDuplicateKeyError(err)) {
        throw err;
      }
    }

    const retry = await RoomSpatialStateModel.findOne({ roomId: roomObjectId }).exec();
    if (!retry) {
      throw new SpatialDomainError(
        'INVALID_SPATIAL_STATE',
        500,
        'Failed to initialize room spatial coordinator'
      );
    }
    return retry;
  }

  private async incrementRoomSpatialVersionInSession(
    roomObjectId: Types.ObjectId,
    session: ClientSession
  ): Promise<IRoomSpatialStateDocument> {
    const updatedCoord = await RoomSpatialStateModel.findOneAndUpdate(
      { roomId: roomObjectId },
      { $inc: { spatialVersion: 1 } },
      { new: true, session }
    ).exec();

    if (!updatedCoord) {
      throw new SpatialDomainError(
        'INVALID_SPATIAL_STATE',
        500,
        'Room spatial coordinator missing during transactional spatialVersion increment'
      );
    }

    return updatedCoord;
  }

  private async verifyOpenRoomAndActiveMemberInSession(
    roomObjectId: Types.ObjectId,
    userObjectId: Types.ObjectId,
    session: ClientSession
  ): Promise<void> {
    const room = await RoomModel.findById(roomObjectId)
      .select('status')
      .session(session)
      .exec();

    if (!room) {
      throw new SpatialDomainError('ROOM_NOT_FOUND', 404, 'Room not found');
    }

    if (room.status === 'closed') {
      throw new SpatialDomainError('ROOM_CLOSED', 400, 'Room is closed');
    }

    const membership = await RoomMembershipModel.findOne({
      roomId: roomObjectId,
      userId: userObjectId,
      status: 'active',
      kickedAt: null,
    })
      .select('_id')
      .session(session)
      .exec();

    if (!membership) {
      throw new SpatialDomainError(
        'FORBIDDEN_NOT_MEMBER',
        403,
        'Active room membership is required for spatial actions'
      );
    }
  }

  /**
   * Lazy, concurrency-safe spatial initialization for an active room member.
   * - Preserves saved position/seat if valid.
   * - Explicitly repairs corrupted persisted coordinates/seats to deterministic spawn with warning log after commit.
   * - Handles concurrent initialization races via `{ roomId: 1, userId: 1 }` unique index.
   */
  public async initializeMemberSpatialState(
    roomId: string,
    userId: string,
    layoutId: string = DEFAULT_ROOM_LAYOUT_ID
  ): Promise<{
    memberState: RoomMemberSpatialState;
    spatialVersion: number;
    created: boolean;
    repaired: boolean;
  }> {
    if (!Types.ObjectId.isValid(roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }
    if (!Types.ObjectId.isValid(userId)) {
      throw new SpatialDomainError('FORBIDDEN_NOT_MEMBER', 400, 'Invalid user ID format');
    }

    const roomObjectId = new Types.ObjectId(roomId);
    const userObjectId = new Types.ObjectId(userId);

    const coordinator = await this.ensureRoomCoordinator(roomId, layoutId);
    const layout = this.resolveLayout(coordinator.layoutId);

    try {
      const outcome = await this.runSpatialTransaction(async (session) => {
        await this.verifyOpenRoomAndActiveMemberInSession(roomObjectId, userObjectId, session);

        const currentCoord = await RoomSpatialStateModel.findOne({ roomId: roomObjectId })
          .session(session)
          .exec();
        if (!currentCoord) {
          throw new SpatialDomainError(
            'INVALID_SPATIAL_STATE',
            500,
            'Room spatial coordinator missing'
          );
        }

        const existing = await RoomMemberSpatialStateModel.findOne({
          roomId: roomObjectId,
          userId: userObjectId,
        })
          .session(session)
          .exec();

        if (existing) {
          if (isValidPersistedMemberState(layout, existing)) {
            return {
              memberState: toRoomMemberSpatialStateDto(existing),
              spatialVersion: currentCoord.spatialVersion,
              created: false,
              repaired: false,
              previousInvalidSnapshot: null as null | {
                position: unknown;
                posture: string;
                seatId: string | null;
              },
            };
          }

          // Explicit recovery rule for invalid persisted state: reset to deterministic walkable spawn
          const spawn = selectDeterministicSpawn(layout, roomId, userId);
          const previousInvalidSnapshot = {
            position: existing.position,
            posture: existing.posture,
            seatId: existing.seatId,
          };

          const repairedDoc = await RoomMemberSpatialStateModel.findOneAndUpdate(
            { _id: existing._id, memberVersion: existing.memberVersion },
            {
              $set: {
                position: spawn.position,
                direction: spawn.direction,
                posture: 'standing',
                seatId: null,
                lastCommandSnapshot: null,
              },
              $inc: { memberVersion: 1 },
            },
            { new: true, session }
          ).exec();

          if (!repairedDoc) {
            throw new SpatialDomainError(
              'STALE_MEMBER_VERSION',
              409,
              'Concurrent modification during invalid spatial state recovery'
            );
          }

          const updatedCoord = await this.incrementRoomSpatialVersionInSession(
            roomObjectId,
            session
          );

          return {
            memberState: toRoomMemberSpatialStateDto(repairedDoc),
            spatialVersion: updatedCoord.spatialVersion,
            created: false,
            repaired: true,
            previousInvalidSnapshot,
          };
        }

        const spawn = selectDeterministicSpawn(layout, roomId, userId);
        const inserted = await RoomMemberSpatialStateModel.create(
          [
            {
              roomId: roomObjectId,
              userId: userObjectId,
              position: spawn.position,
              direction: spawn.direction,
              posture: 'standing',
              seatId: null,
              memberVersion: 1,
              lastClientSeq: 0,
              lastCorrelationId: null,
              lastCommandSnapshot: null,
            },
          ],
          { session }
        );

        const updatedCoord = await this.incrementRoomSpatialVersionInSession(roomObjectId, session);

        return {
          memberState: toRoomMemberSpatialStateDto(inserted[0]!),
          spatialVersion: updatedCoord.spatialVersion,
          created: true,
          repaired: false,
          previousInvalidSnapshot: null,
        };
      });

      if (outcome.repaired && outcome.previousInvalidSnapshot) {
        logger.warn(
          {
            roomId,
            userId,
            invalidState: outcome.previousInvalidSnapshot,
            repairedPosition: outcome.memberState.position,
          },
          'Recovered invalid persisted member spatial state to deterministic walkable spawn'
        );
      }

      if (outcome.created || outcome.repaired) {
        spatialPublicationCoordinator.noteSequentialInitialization(roomId, outcome.spatialVersion);
      }

      return {
        memberState: outcome.memberState,
        spatialVersion: outcome.spatialVersion,
        created: outcome.created,
        repaired: outcome.repaired,
      };
    } catch (err: unknown) {
      if (isMongoDuplicateKeyError(err)) {
        const [committedMember, committedCoord] = await Promise.all([
          RoomMemberSpatialStateModel.findOne({
            roomId: roomObjectId,
            userId: userObjectId,
          }).exec(),
          RoomSpatialStateModel.findOne({ roomId: roomObjectId }).exec(),
        ]);

        if (committedMember && committedCoord) {
          return {
            memberState: toRoomMemberSpatialStateDto(committedMember),
            spatialVersion: committedCoord.spatialVersion,
            created: false,
            repaired: false,
          };
        }
      }
      throw err;
    }
  }

  /**
   * Ensures all currently active room members have initialized spatial documents without overwriting existing ones.
   */
  public async ensureActiveMembersInitialized(roomId: string): Promise<void> {
    if (!Types.ObjectId.isValid(roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }

    const roomObjectId = new Types.ObjectId(roomId);
    const room = await RoomModel.findById(roomObjectId).select('status').exec();
    if (!room || room.status === 'closed') {
      return;
    }

    await this.ensureRoomCoordinator(roomId);

    const [activeMemberships, existingSpatialDocs] = await Promise.all([
      RoomMembershipModel.find({
        roomId: roomObjectId,
        status: 'active',
        kickedAt: null,
      })
        .select('userId')
        .exec(),
      RoomMemberSpatialStateModel.find({ roomId: roomObjectId })
        .select('userId position posture seatId')
        .exec(),
    ]);

    const coord = await RoomSpatialStateModel.findOne({ roomId: roomObjectId }).exec();
    const layout = this.resolveLayout(coord?.layoutId ?? DEFAULT_ROOM_LAYOUT_ID);

    const validExistingUserIds = new Set<string>();
    for (const doc of existingSpatialDocs) {
      if (isValidPersistedMemberState(layout, doc)) {
        validExistingUserIds.add(doc.userId.toString());
      }
    }

    for (const mem of activeMemberships) {
      const uid = mem.userId.toString();
      if (!validExistingUserIds.has(uid)) {
        await this.initializeMemberSpatialState(roomId, uid, layout.id);
      }
    }
  }

  private validateCommandSequenceInputs(clientSeq: number, correlationId: string): void {
    if (!Number.isInteger(clientSeq) || clientSeq <= 0) {
      throw new SpatialDomainError(
        'STALE_CLIENT_SEQUENCE',
        400,
        'clientSeq must be a positive integer'
      );
    }
    if (!correlationId || typeof correlationId !== 'string' || correlationId.trim().length === 0) {
      throw new SpatialDomainError(
        'INVALID_SPATIAL_STATE',
        400,
        'correlationId is required for spatial mutations'
      );
    }
  }

  /**
   * Authoritatively validates and persists a 4-directional grid movement command.
   *
   * Strict transactional order (Phase 5):
   * 1. Validate room open status and active membership on `session`.
   * 2. Read current member spatial state on `session` (or compute lazy spawn baseline).
   * 3. Validate correlation replay, `clientSeq`, `expectedMemberVersion`, destination, and BFS path.
   * 4. Persist member spatial mutation on `session`.
   * 5. Increment room `spatialVersion` on `session`.
   * 6. Record committed `lastCommandSnapshot` on `session` and commit atomically.
   */
  public async moveMember(
    input: SpatialMoveCommandInput,
    options?: { maxSteps?: number }
  ): Promise<SpatialMoveResultDto> {
    if (!Types.ObjectId.isValid(input.roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }
    if (!Types.ObjectId.isValid(input.userId)) {
      throw new SpatialDomainError('FORBIDDEN_NOT_MEMBER', 400, 'Invalid user ID format');
    }

    this.validateCommandSequenceInputs(input.clientSeq, input.correlationId);

    const roomObjectId = new Types.ObjectId(input.roomId);
    const userObjectId = new Types.ObjectId(input.userId);

    await this.ensureRoomCoordinator(input.roomId);

    return this.runSpatialTransaction(async (session) => {
      // 1. Validate membership and room status
      await this.verifyOpenRoomAndActiveMemberInSession(roomObjectId, userObjectId, session);

      const coordDoc = await RoomSpatialStateModel.findOne({ roomId: roomObjectId })
        .session(session)
        .exec();
      if (!coordDoc) {
        throw new SpatialDomainError(
          'INVALID_SPATIAL_STATE',
          500,
          'Room spatial coordinator missing'
        );
      }

      const layout = this.resolveLayout(coordDoc.layoutId);

      // 2. Read current member spatial state using session
      const existingMemberDoc = await RoomMemberSpatialStateModel.findOne({
        roomId: roomObjectId,
        userId: userObjectId,
      })
        .session(session)
        .exec();

      const payloadFingerprint = `move:${input.destination.col},${input.destination.row}`;

      // Idempotent duplicate correlationId replay check (with payload fingerprint verification)
      if (existingMemberDoc && existingMemberDoc.lastCorrelationId === input.correlationId) {
        if (
          existingMemberDoc.lastCommandSnapshot?.kind === 'move' &&
          existingMemberDoc.lastCommandSnapshot.payloadFingerprint === payloadFingerprint
        ) {
          const snap = existingMemberDoc.lastCommandSnapshot;
          return {
            roomId: input.roomId,
            userId: input.userId,
            from: snap.from,
            to: snap.to,
            path: snap.path,
            direction: snap.direction,
            startedAt: snap.startedAt,
            durationMs: snap.durationMs,
            vacatedSeatId: snap.vacatedSeatId,
            memberVersion: snap.memberVersion,
            spatialVersion: snap.spatialVersion,
            memberState: toRoomMemberSpatialStateDto(existingMemberDoc),
          };
        }

        throw new SpatialDomainError(
          'CORRELATION_ID_CONFLICT',
          409,
          'correlationId was already used with a different spatial command payload',
          {
            latestMemberVersion: existingMemberDoc.memberVersion,
            latestLastClientSeq: existingMemberDoc.lastClientSeq,
            latestSpatialVersion: coordDoc.spatialVersion,
            syncRequired: false,
          }
        );
      }

      const baselineSpawn = selectDeterministicSpawn(layout, input.roomId, input.userId);
      const currentLastSeq = existingMemberDoc ? existingMemberDoc.lastClientSeq : 0;
      const currentMemberVer = existingMemberDoc ? existingMemberDoc.memberVersion : 0;
      const currentExpectedMemberVer = existingMemberDoc ? existingMemberDoc.memberVersion : 1;
      const currentPosition = existingMemberDoc
        ? existingMemberDoc.position
        : baselineSpawn.position;
      const currentDirection = existingMemberDoc
        ? existingMemberDoc.direction
        : baselineSpawn.direction;
      const currentPosture = existingMemberDoc ? existingMemberDoc.posture : 'standing';
      const currentSeatId = existingMemberDoc ? existingMemberDoc.seatId : null;

      // 3. Validate command sequence, expected member version, destination, and walk path
      if (input.clientSeq <= currentLastSeq) {
        throw new SpatialDomainError(
          'STALE_CLIENT_SEQUENCE',
          409,
          `Stale clientSeq ${input.clientSeq} (last accepted: ${currentLastSeq})`,
          {
            latestMemberVersion: currentExpectedMemberVer,
            latestLastClientSeq: currentLastSeq,
            latestSpatialVersion: coordDoc.spatialVersion,
            syncRequired: true,
          }
        );
      }

      if (
        input.expectedMemberVersion !== undefined &&
        input.expectedMemberVersion !== currentExpectedMemberVer
      ) {
        throw new SpatialDomainError(
          'STALE_MEMBER_VERSION',
          409,
          `Expected memberVersion ${input.expectedMemberVersion} does not match current ${currentExpectedMemberVer}`,
          {
            latestMemberVersion: currentExpectedMemberVer,
            latestLastClientSeq: currentLastSeq,
            latestSpatialVersion: coordDoc.spatialVersion,
            syncRequired: true,
          }
        );
      }

      validateWalkDestination(layout, input.destination);

      if (
        existingMemberDoc &&
        !isValidPersistedMemberState(layout, existingMemberDoc)
      ) {
        throw new SpatialDomainError(
          'INVALID_SPATIAL_STATE',
          409,
          'Current persisted member spatial state violates room layout invariants'
        );
      }

      const maxSteps = options?.maxSteps ?? MAX_BFS_PATH_STEPS;
      let fromPos = {
        col: currentPosition.col,
        row: currentPosition.row,
        elevation: currentPosition.elevation ?? 0,
      };
      let vacatedSeatId: string | null = null;
      let path = [] as SpatialMoveResultDto['path'];
      let direction = currentDirection;
      let durationMs = 0;

      if (currentPosture === 'sitting' && currentSeatId) {
        const seat = getSeatDefinition(layout, currentSeatId);
        if (!seat) {
          throw new SpatialDomainError(
            'INVALID_SPATIAL_STATE',
            409,
            'Current seat no longer exists in layout'
          );
        }
        if (maxSteps < 1) {
          throw new SpatialDomainError('PATH_BLOCKED', 409, 'Path exceeds maximum step limit');
        }

        vacatedSeatId = seat.id;
        fromPos = { ...seat.anchor };

        const walkFromEntry = findShortestWalkPath(
          layout,
          seat.entryTile,
          input.destination,
          seat.direction,
          { maxSteps: maxSteps - 1 }
        );
        path = [{ ...seat.entryTile }, ...walkFromEntry.path];
        durationMs = path.length * STEP_DURATION_MS;
        direction = computeMovementDirection(seat.anchor, input.destination, seat.direction);
      } else {
        const walk = findShortestWalkPath(
          layout,
          currentPosition,
          input.destination,
          currentDirection,
          { maxSteps }
        );
        fromPos = walk.from;
        path = walk.path;
        durationMs = walk.durationMs;
        direction = walk.direction;
      }

      const toPos = {
        col: input.destination.col,
        row: input.destination.row,
        elevation: 0,
      };
      const startedAt = Date.now();
      const nextMemberVersion = existingMemberDoc ? currentMemberVer + 1 : 1;
      const expectedNextSpatialVersion = coordDoc.spatialVersion + 1;

      const commandSnapshot: CachedSpatialCommandSnapshot = {
        kind: 'move',
        payloadFingerprint,
        from: fromPos,
        to: toPos,
        path,
        direction,
        startedAt,
        durationMs,
        vacatedSeatId,
        memberVersion: nextMemberVersion,
        spatialVersion: expectedNextSpatialVersion,
      };

      // 4. Perform member spatial mutation using transaction session
      let persistedMember: IRoomMemberSpatialStateDocument | null = null;
      if (existingMemberDoc) {
        persistedMember = await RoomMemberSpatialStateModel.findOneAndUpdate(
          {
            _id: existingMemberDoc._id,
            memberVersion: existingMemberDoc.memberVersion,
          },
          {
            $set: {
              position: toPos,
              direction,
              posture: 'standing',
              seatId: null,
              lastClientSeq: input.clientSeq,
              lastCorrelationId: input.correlationId,
              lastCommandSnapshot: commandSnapshot,
            },
            $inc: { memberVersion: 1 },
          },
          { new: true, session }
        ).exec();

        if (!persistedMember) {
          throw new SpatialDomainError(
            'STALE_MEMBER_VERSION',
            409,
            'Concurrent member spatial update detected'
          );
        }
      } else {
        const created = await RoomMemberSpatialStateModel.create(
          [
            {
              roomId: roomObjectId,
              userId: userObjectId,
              position: toPos,
              direction,
              posture: 'standing',
              seatId: null,
              memberVersion: 1,
              lastClientSeq: input.clientSeq,
              lastCorrelationId: input.correlationId,
              lastCommandSnapshot: commandSnapshot,
            },
          ],
          { session }
        );
        persistedMember = created[0]!;
      }

      // 5. Increment room spatialVersion using the same transaction session
      const updatedCoord = await this.incrementRoomSpatialVersionInSession(roomObjectId, session);
      const committedSpatialVersion = updatedCoord.spatialVersion;

      if (committedSpatialVersion !== expectedNextSpatialVersion) {
        commandSnapshot.spatialVersion = committedSpatialVersion;
        persistedMember.lastCommandSnapshot = commandSnapshot;
        await persistedMember.save({ session });
      }

      return {
        roomId: input.roomId,
        userId: input.userId,
        from: fromPos,
        to: toPos,
        path,
        direction,
        startedAt,
        durationMs,
        vacatedSeatId,
        memberVersion: persistedMember.memberVersion,
        spatialVersion: committedSpatialVersion,
        memberState: toRoomMemberSpatialStateDto(persistedMember),
      };
    });
  }

  /**
   * Atomically claims or swaps into a seat (`seatId`) within `roomId`.
   * Enforces single-occupant seat ownership via transactional check + MongoDB partial unique index
   * `{ roomId: 1, seatId: 1 }` (`SEAT_ALREADY_OCCUPIED` on contention).
   */
  public async occupySeat(input: SpatialSeatOccupyInput): Promise<SpatialSeatResultDto> {
    if (!Types.ObjectId.isValid(input.roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }
    if (!Types.ObjectId.isValid(input.userId)) {
      throw new SpatialDomainError('FORBIDDEN_NOT_MEMBER', 400, 'Invalid user ID format');
    }

    this.validateCommandSequenceInputs(input.clientSeq, input.correlationId);

    const roomObjectId = new Types.ObjectId(input.roomId);
    const userObjectId = new Types.ObjectId(input.userId);

    await this.ensureRoomCoordinator(input.roomId);

    try {
      return await this.runSpatialTransaction(async (session) => {
        // 1. Validate membership and room status
        await this.verifyOpenRoomAndActiveMemberInSession(roomObjectId, userObjectId, session);

        const coordDoc = await RoomSpatialStateModel.findOne({ roomId: roomObjectId })
          .session(session)
          .exec();
        if (!coordDoc) {
          throw new SpatialDomainError(
            'INVALID_SPATIAL_STATE',
            500,
            'Room spatial coordinator missing'
          );
        }

        const layout = this.resolveLayout(coordDoc.layoutId);
        // 2. Read current member spatial state using session
        const existingMemberDoc = await RoomMemberSpatialStateModel.findOne({
          roomId: roomObjectId,
          userId: userObjectId,
        })
          .session(session)
          .exec();

        const payloadFingerprint = `occupy_seat:${input.seatId}`;

        // Idempotent duplicate correlationId replay (with payload fingerprint verification)
        if (existingMemberDoc && existingMemberDoc.lastCorrelationId === input.correlationId) {
          if (
            existingMemberDoc.lastCommandSnapshot?.kind === 'occupy_seat' &&
            existingMemberDoc.lastCommandSnapshot.payloadFingerprint === payloadFingerprint
          ) {
            const snap = existingMemberDoc.lastCommandSnapshot;
            return {
              roomId: input.roomId,
              userId: input.userId,
              action: 'occupied',
              seatId: snap.seatId,
              previousSeatId: snap.previousSeatId,
              memberVersion: snap.memberVersion,
              spatialVersion: snap.spatialVersion,
              memberState: toRoomMemberSpatialStateDto(existingMemberDoc),
            };
          }

          throw new SpatialDomainError(
            'CORRELATION_ID_CONFLICT',
            409,
            'correlationId was already used with a different spatial command payload',
            {
              latestMemberVersion: existingMemberDoc.memberVersion,
              latestLastClientSeq: existingMemberDoc.lastClientSeq,
              latestSpatialVersion: coordDoc.spatialVersion,
              syncRequired: false,
            }
          );
        }

        const seat = getSeatDefinition(layout, input.seatId);
        if (!seat) {
          throw new SpatialDomainError(
            'SEAT_NOT_FOUND',
            404,
            `Seat "${input.seatId}" does not exist in layout "${layout.id}"`
          );
        }

        if (!isTileWalkable(layout, seat.entryTile.col, seat.entryTile.row)) {
          throw new SpatialDomainError(
            'INVALID_SPATIAL_STATE',
            500,
            `Seat "${seat.id}" has a non-walkable entry tile`
          );
        }

        const currentLastSeq = existingMemberDoc ? existingMemberDoc.lastClientSeq : 0;
        const currentExpectedMemberVer = existingMemberDoc ? existingMemberDoc.memberVersion : 1;

        // 3. Validate command sequence, expected member version, and seat availability
        if (input.clientSeq <= currentLastSeq) {
          throw new SpatialDomainError(
            'STALE_CLIENT_SEQUENCE',
            409,
            `Stale clientSeq ${input.clientSeq} (last accepted: ${currentLastSeq})`,
            {
              latestMemberVersion: currentExpectedMemberVer,
              latestLastClientSeq: currentLastSeq,
              latestSpatialVersion: coordDoc.spatialVersion,
              syncRequired: true,
            }
          );
        }

        if (
          input.expectedMemberVersion !== undefined &&
          input.expectedMemberVersion !== currentExpectedMemberVer
        ) {
          throw new SpatialDomainError(
            'STALE_MEMBER_VERSION',
            409,
            `Expected memberVersion ${input.expectedMemberVersion} does not match current ${currentExpectedMemberVer}`,
            {
              latestMemberVersion: currentExpectedMemberVer,
              latestLastClientSeq: currentLastSeq,
              latestSpatialVersion: coordDoc.spatialVersion,
              syncRequired: true,
            }
          );
        }

        if (existingMemberDoc && !isValidPersistedMemberState(layout, existingMemberDoc)) {
          throw new SpatialDomainError(
            'INVALID_SPATIAL_STATE',
            409,
            'Member spatial state is inconsistent with layout seat rules'
          );
        }

        const existingOccupant = await RoomMemberSpatialStateModel.findOne({
          roomId: roomObjectId,
          seatId: seat.id,
        })
          .session(session)
          .exec();

        if (existingOccupant && !existingOccupant.userId.equals(userObjectId)) {
          const occupantActive = await RoomMembershipModel.findOne({
            roomId: roomObjectId,
            userId: existingOccupant.userId,
            status: 'active',
            kickedAt: null,
          })
            .select('_id')
            .session(session)
            .exec();

          if (occupantActive) {
            throw new SpatialDomainError(
              'SEAT_ALREADY_OCCUPIED',
              409,
              `Seat "${seat.id}" is already occupied`
            );
          }

          await RoomMemberSpatialStateModel.deleteOne(
            { _id: existingOccupant._id },
            { session }
          ).exec();
        }

        const previousSeatId = existingMemberDoc ? existingMemberDoc.seatId : null;
        const nextMemberVersion = existingMemberDoc ? existingMemberDoc.memberVersion + 1 : 1;
        const expectedNextSpatialVersion = coordDoc.spatialVersion + 1;

        const commandSnapshot: CachedSpatialCommandSnapshot = {
          kind: 'occupy_seat',
          payloadFingerprint,
          action: 'occupied',
          seatId: seat.id,
          previousSeatId,
          memberVersion: nextMemberVersion,
          spatialVersion: expectedNextSpatialVersion,
        };

        // 4. Perform member spatial mutation using transaction session
        let persistedMember: IRoomMemberSpatialStateDocument | null = null;
        if (existingMemberDoc) {
          persistedMember = await RoomMemberSpatialStateModel.findOneAndUpdate(
            {
              _id: existingMemberDoc._id,
              memberVersion: existingMemberDoc.memberVersion,
            },
            {
              $set: {
                seatId: seat.id,
                position: { ...seat.anchor },
                posture: 'sitting',
                direction: seat.direction,
                lastClientSeq: input.clientSeq,
                lastCorrelationId: input.correlationId,
                lastCommandSnapshot: commandSnapshot,
              },
              $inc: { memberVersion: 1 },
            },
            { new: true, session }
          ).exec();

          if (!persistedMember) {
            throw new SpatialDomainError(
              'STALE_MEMBER_VERSION',
              409,
              'Concurrent member spatial update detected'
            );
          }
        } else {
          const created = await RoomMemberSpatialStateModel.create(
            [
              {
                roomId: roomObjectId,
                userId: userObjectId,
                seatId: seat.id,
                position: { ...seat.anchor },
                posture: 'sitting',
                direction: seat.direction,
                memberVersion: 1,
                lastClientSeq: input.clientSeq,
                lastCorrelationId: input.correlationId,
                lastCommandSnapshot: commandSnapshot,
              },
            ],
            { session }
          );
          persistedMember = created[0]!;
        }

        // 5. Increment room spatialVersion using the same transaction session
        const updatedCoord = await this.incrementRoomSpatialVersionInSession(roomObjectId, session);
        const committedSpatialVersion = updatedCoord.spatialVersion;

        if (committedSpatialVersion !== expectedNextSpatialVersion) {
          commandSnapshot.spatialVersion = committedSpatialVersion;
          persistedMember.lastCommandSnapshot = commandSnapshot;
          await persistedMember.save({ session });
        }

        return {
          roomId: input.roomId,
          userId: input.userId,
          action: 'occupied',
          seatId: seat.id,
          previousSeatId,
          memberVersion: persistedMember.memberVersion,
          spatialVersion: committedSpatialVersion,
          memberState: toRoomMemberSpatialStateDto(persistedMember),
        };
      });
    } catch (err: unknown) {
      if (isMongoDuplicateKeyError(err)) {
        throw new SpatialDomainError(
          'SEAT_ALREADY_OCCUPIED',
          409,
          `Seat "${input.seatId}" is already occupied`
        );
      }
      throw err;
    }
  }

  /**
   * Atomically vacates the member's current seat onto `seat.entryTile`.
   *
   * Documented idempotency behavior:
   * - Duplicate `correlationId` returns the cached `SpatialSeatResultDto` without mutating DB state.
   * - Calling `vacateSeat` with a new `clientSeq` when already standing (`seatId === null`) preserves
   *   the member's current walkable floor position and direction (`previousSeatId: null`), while
   *   atomically advancing `lastClientSeq`, `memberVersion`, and `spatialVersion`.
   */
  public async vacateSeat(input: SpatialSeatVacateInput): Promise<SpatialSeatResultDto> {
    if (!Types.ObjectId.isValid(input.roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }
    if (!Types.ObjectId.isValid(input.userId)) {
      throw new SpatialDomainError('FORBIDDEN_NOT_MEMBER', 400, 'Invalid user ID format');
    }

    this.validateCommandSequenceInputs(input.clientSeq, input.correlationId);

    const roomObjectId = new Types.ObjectId(input.roomId);
    const userObjectId = new Types.ObjectId(input.userId);

    await this.ensureRoomCoordinator(input.roomId);

    return this.runSpatialTransaction(async (session) => {
      // 1. Validate membership and room status
      await this.verifyOpenRoomAndActiveMemberInSession(roomObjectId, userObjectId, session);

      const coordDoc = await RoomSpatialStateModel.findOne({ roomId: roomObjectId })
        .session(session)
        .exec();
      if (!coordDoc) {
        throw new SpatialDomainError(
          'INVALID_SPATIAL_STATE',
          500,
          'Room spatial coordinator missing'
        );
      }

      const layout = this.resolveLayout(coordDoc.layoutId);

      // 2. Read current member spatial state using session
      const existingMemberDoc = await RoomMemberSpatialStateModel.findOne({
        roomId: roomObjectId,
        userId: userObjectId,
      })
        .session(session)
        .exec();

      const payloadFingerprint = `vacate_seat:${input.seatId ?? ''}`;

      // Idempotent duplicate correlationId replay (with payload fingerprint verification)
      if (existingMemberDoc && existingMemberDoc.lastCorrelationId === input.correlationId) {
        if (
          existingMemberDoc.lastCommandSnapshot?.kind === 'vacate_seat' &&
          existingMemberDoc.lastCommandSnapshot.payloadFingerprint === payloadFingerprint
        ) {
          const snap = existingMemberDoc.lastCommandSnapshot;
          return {
            roomId: input.roomId,
            userId: input.userId,
            action: 'vacated',
            seatId: null,
            previousSeatId: snap.previousSeatId,
            memberVersion: snap.memberVersion,
            spatialVersion: snap.spatialVersion,
            memberState: toRoomMemberSpatialStateDto(existingMemberDoc),
          };
        }

        throw new SpatialDomainError(
          'CORRELATION_ID_CONFLICT',
          409,
          'correlationId was already used with a different spatial command payload',
          {
            latestMemberVersion: existingMemberDoc.memberVersion,
            latestLastClientSeq: existingMemberDoc.lastClientSeq,
            latestSpatialVersion: coordDoc.spatialVersion,
            syncRequired: false,
          }
        );
      }

      if (input.seatId !== undefined) {
        const targetSeat = getSeatDefinition(layout, input.seatId);
        if (!targetSeat) {
          throw new SpatialDomainError(
            'SEAT_NOT_FOUND',
            404,
            `Seat "${input.seatId}" does not exist in layout "${layout.id}"`
          );
        }
        if (existingMemberDoc?.seatId && existingMemberDoc.seatId !== input.seatId) {
          throw new SpatialDomainError(
            'INVALID_SPATIAL_STATE',
            409,
            `Member is seated in "${existingMemberDoc.seatId}", not "${input.seatId}"`
          );
        }
      }

      const baselineSpawn = selectDeterministicSpawn(layout, input.roomId, input.userId);
      const currentLastSeq = existingMemberDoc ? existingMemberDoc.lastClientSeq : 0;
      const currentExpectedMemberVer = existingMemberDoc ? existingMemberDoc.memberVersion : 1;

      // 3. Validate command sequence and expected member version
      if (input.clientSeq <= currentLastSeq) {
        throw new SpatialDomainError(
          'STALE_CLIENT_SEQUENCE',
          409,
          `Stale clientSeq ${input.clientSeq} (last accepted: ${currentLastSeq})`,
          {
            latestMemberVersion: currentExpectedMemberVer,
            latestLastClientSeq: currentLastSeq,
            latestSpatialVersion: coordDoc.spatialVersion,
            syncRequired: true,
          }
        );
      }

      if (
        input.expectedMemberVersion !== undefined &&
        input.expectedMemberVersion !== currentExpectedMemberVer
      ) {
        throw new SpatialDomainError(
          'STALE_MEMBER_VERSION',
          409,
          `Expected memberVersion ${input.expectedMemberVersion} does not match current ${currentExpectedMemberVer}`,
          {
            latestMemberVersion: currentExpectedMemberVer,
            latestLastClientSeq: currentLastSeq,
            latestSpatialVersion: coordDoc.spatialVersion,
            syncRequired: true,
          }
        );
      }

      const previousSeatId = existingMemberDoc ? existingMemberDoc.seatId : null;
      let nextPosition = existingMemberDoc
        ? {
            col: existingMemberDoc.position.col,
            row: existingMemberDoc.position.row,
            elevation: 0,
          }
        : baselineSpawn.position;
      let nextDirection = existingMemberDoc ? existingMemberDoc.direction : baselineSpawn.direction;

      if (previousSeatId !== null) {
        const seat = getSeatDefinition(layout, previousSeatId);
        if (seat && isTileWalkable(layout, seat.entryTile.col, seat.entryTile.row)) {
          nextPosition = { ...seat.entryTile };
          nextDirection = computeMovementDirection(seat.anchor, seat.entryTile, nextDirection);
        } else {
          nextPosition = baselineSpawn.position;
          nextDirection = baselineSpawn.direction;
        }
      } else if (!isTileWalkable(layout, nextPosition.col, nextPosition.row)) {
        throw new SpatialDomainError(
          'INVALID_SPATIAL_STATE',
          409,
          'Standing member is on a non-walkable tile'
        );
      }

      const nextMemberVersion = existingMemberDoc ? existingMemberDoc.memberVersion + 1 : 1;
      const expectedNextSpatialVersion = coordDoc.spatialVersion + 1;

      const commandSnapshot: CachedSpatialCommandSnapshot = {
        kind: 'vacate_seat',
        payloadFingerprint,
        action: 'vacated',
        seatId: null,
        previousSeatId,
        memberVersion: nextMemberVersion,
        spatialVersion: expectedNextSpatialVersion,
      };

      // 4. Perform member spatial mutation using transaction session
      let persistedMember: IRoomMemberSpatialStateDocument | null = null;
      if (existingMemberDoc) {
        persistedMember = await RoomMemberSpatialStateModel.findOneAndUpdate(
          {
            _id: existingMemberDoc._id,
            memberVersion: existingMemberDoc.memberVersion,
          },
          {
            $set: {
              seatId: null,
              posture: 'standing',
              position: nextPosition,
              direction: nextDirection,
              lastClientSeq: input.clientSeq,
              lastCorrelationId: input.correlationId,
              lastCommandSnapshot: commandSnapshot,
            },
            $inc: { memberVersion: 1 },
          },
          { new: true, session }
        ).exec();

        if (!persistedMember) {
          throw new SpatialDomainError(
            'STALE_MEMBER_VERSION',
            409,
            'Concurrent member spatial update detected'
          );
        }
      } else {
        const created = await RoomMemberSpatialStateModel.create(
          [
            {
              roomId: roomObjectId,
              userId: userObjectId,
              seatId: null,
              posture: 'standing',
              position: nextPosition,
              direction: nextDirection,
              memberVersion: 1,
              lastClientSeq: input.clientSeq,
              lastCorrelationId: input.correlationId,
              lastCommandSnapshot: commandSnapshot,
            },
          ],
          { session }
        );
        persistedMember = created[0]!;
      }

      // 5. Increment room spatialVersion using the same transaction session
      const updatedCoord = await this.incrementRoomSpatialVersionInSession(roomObjectId, session);
      const committedSpatialVersion = updatedCoord.spatialVersion;

      if (committedSpatialVersion !== expectedNextSpatialVersion) {
        commandSnapshot.spatialVersion = committedSpatialVersion;
        persistedMember.lastCommandSnapshot = commandSnapshot;
        await persistedMember.save({ session });
      }

      return {
        roomId: input.roomId,
        userId: input.userId,
        action: 'vacated',
        seatId: null,
        previousSeatId,
        memberVersion: persistedMember.memberVersion,
        spatialVersion: committedSpatialVersion,
        memberState: toRoomMemberSpatialStateDto(persistedMember),
      };
    });
  }

  /**
   * Lifecycle cleanup on explicit member leave or host/moderator kick.
   * Atomically deletes the member's spatial document (freeing any occupied seat)
   * and increments `RoomSpatialState.spatialVersion` in a single transaction.
   *
   * NEVER invoke on temporary socket disconnect or LiveKit voice disconnect.
   */
  public async handleMemberDeparted(
    roomId: string,
    userId: string
  ): Promise<{
    removed: boolean;
    vacatedSeatId: string | null;
    spatialVersion: number | null;
  }> {
    if (!Types.ObjectId.isValid(roomId) || !Types.ObjectId.isValid(userId)) {
      return { removed: false, vacatedSeatId: null, spatialVersion: null };
    }

    const roomObjectId = new Types.ObjectId(roomId);
    const userObjectId = new Types.ObjectId(userId);

    return this.runSpatialTransaction(async (session) => {
      const deleted = await RoomMemberSpatialStateModel.findOneAndDelete(
        { roomId: roomObjectId, userId: userObjectId },
        { session }
      ).exec();

      if (!deleted) {
        return { removed: false, vacatedSeatId: null, spatialVersion: null };
      }

      const coordDoc = await RoomSpatialStateModel.findOneAndUpdate(
        { roomId: roomObjectId },
        { $inc: { spatialVersion: 1 } },
        { new: true, session }
      ).exec();

      return {
        removed: true,
        vacatedSeatId: deleted.seatId ?? null,
        spatialVersion: coordDoc?.spatialVersion ?? null,
      };
    });
  }

  /**
   * Lifecycle cleanup on room closure: atomically purges all member spatial documents
   * and the room spatial coordinator document in a single transaction.
   * Returns `closed: true` only on the first call that actually removed spatial documents,
   * preventing duplicate `spatial:room:closed` broadcasts across multiple teardown paths.
   */
  public async handleRoomClosed(roomId: string): Promise<{
    closed: boolean;
    deletedMembersCount: number;
    finalSpatialVersion: number | null;
  }> {
    if (!Types.ObjectId.isValid(roomId)) {
      return { closed: false, deletedMembersCount: 0, finalSpatialVersion: null };
    }

    const roomObjectId = new Types.ObjectId(roomId);

    return this.runSpatialTransaction(async (session) => {
      const memberDeleteRes = await RoomMemberSpatialStateModel.deleteMany(
        { roomId: roomObjectId },
        { session }
      ).exec();

      const deletedCoord = await RoomSpatialStateModel.findOneAndDelete(
        { roomId: roomObjectId },
        { session }
      ).exec();

      const closed = memberDeleteRes.deletedCount > 0 || deletedCoord !== null;

      return {
        closed,
        deletedMembersCount: memberDeleteRes.deletedCount,
        finalSpatialVersion: deletedCoord?.spatialVersion ?? null,
      };
    });
  }

  /**
   * Reads a consistent room spatial snapshot inside a transaction session,
   * deriving seat occupancy exclusively from active member spatial documents.
   */
  public async getAuthoritativeSnapshot(roomId: string): Promise<RoomSpatialSnapshotDto> {
    if (!Types.ObjectId.isValid(roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }

    const roomObjectId = new Types.ObjectId(roomId);
    const room = await RoomModel.findById(roomObjectId).select('status').exec();
    if (!room) {
      throw new SpatialDomainError('ROOM_NOT_FOUND', 404, 'Room not found');
    }

    if (room.status === 'closed') {
      const layout = this.resolveLayout(DEFAULT_ROOM_LAYOUT_ID);
      return {
        roomId,
        layoutId: layout.id,
        spatialVersion: 1,
        avatars: [],
        seats: layout.seats.map((s) => ({
          id: s.id,
          type: s.type,
          furnitureId: s.furnitureId,
          position: { ...s.anchor },
          entryTile: { ...s.entryTile },
          direction: s.direction,
          occupiedBy: null,
          enabled: s.enabled,
        })),
        generatedAt: new Date().toISOString(),
      };
    }

    await this.ensureActiveMembersInitialized(roomId);

    return this.runSpatialTransaction(async (session) => {
      const coordDoc = await RoomSpatialStateModel.findOne({ roomId: roomObjectId })
        .session(session)
        .exec();

      const layoutId = coordDoc?.layoutId ?? DEFAULT_ROOM_LAYOUT_ID;
      const spatialVersion = coordDoc?.spatialVersion ?? 1;
      const layout = this.resolveLayout(layoutId);

      const activeMemberships = await RoomMembershipModel.find({
        roomId: roomObjectId,
        status: 'active',
        kickedAt: null,
      })
        .populate('userId', 'username displayName avatar')
        .sort({ joinedAt: 1 })
        .session(session)
        .exec();

      const profileByUserId = new Map<
        string,
        { username?: string; displayName?: string | null; avatarUrl?: string | null }
      >();

      for (const mem of activeMemberships) {
        const rawUser = mem.userId as unknown as {
          _id?: Types.ObjectId;
          id?: string;
          username?: string;
          displayName?: string | null;
          avatar?: string | null;
        };
        const uid = rawUser?._id
          ? rawUser._id.toString()
          : rawUser?.id
            ? rawUser.id
            : String(mem.userId);
        profileByUserId.set(uid, {
          username: rawUser?.username,
          displayName: rawUser?.displayName ?? null,
          avatarUrl: rawUser?.avatar ?? null,
        });
      }

      const memberSpatialDocs = await RoomMemberSpatialStateModel.find({
        roomId: roomObjectId,
      })
        .sort({ createdAt: 1, _id: 1 })
        .session(session)
        .exec();

      const occupiedBySeatId = new Map<string, string>();
      const avatars: RoomSpatialAvatarDto[] = [];

      for (const doc of memberSpatialDocs) {
        const uid = doc.userId.toString();
        const profile = profileByUserId.get(uid);
        if (!profile) {
          continue;
        }

        if (doc.posture === 'sitting' && doc.seatId) {
          occupiedBySeatId.set(doc.seatId, uid);
        }

        avatars.push({
          ...toRoomMemberSpatialStateDto(doc),
          username: profile.username,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
        });
      }

      const seats: RoomSeatDto[] = layout.seats.map((seat) => ({
        id: seat.id,
        type: seat.type,
        furnitureId: seat.furnitureId,
        position: { ...seat.anchor },
        entryTile: { ...seat.entryTile },
        direction: seat.direction,
        occupiedBy: occupiedBySeatId.get(seat.id) ?? null,
        enabled: seat.enabled,
      }));

      return {
        roomId,
        layoutId: layout.id,
        spatialVersion,
        avatars,
        seats,
        generatedAt: new Date().toISOString(),
      };
    });
  }

  /**
   * Authorized snapshot fetch for REST `GET /api/v1/rooms/:roomId/spatial`.
   * Validates room open status and active non-kicked room membership.
   */
  public async getSnapshot(
    roomId: string,
    requestingUserId?: string
  ): Promise<RoomSpatialSnapshotDto> {
    if (!Types.ObjectId.isValid(roomId)) {
      throw new SpatialDomainError('INVALID_ROOM_ID', 400, 'Invalid room ID format');
    }
    if (!requestingUserId || !Types.ObjectId.isValid(requestingUserId)) {
      throw new SpatialDomainError('UNAUTHORIZED', 401, 'Authentication required');
    }

    const roomObjectId = new Types.ObjectId(roomId);
    const userObjectId = new Types.ObjectId(requestingUserId);

    const room = await RoomModel.findById(roomObjectId).select('status').exec();
    if (!room) {
      throw new SpatialDomainError('ROOM_NOT_FOUND', 404, 'Room not found');
    }
    if (room.status === 'closed') {
      throw new SpatialDomainError('ROOM_CLOSED', 400, 'Room is closed');
    }

    const membership = await RoomMembershipModel.findOne({
      roomId: roomObjectId,
      userId: userObjectId,
      status: 'active',
      kickedAt: null,
    })
      .select('_id')
      .exec();

    if (!membership) {
      throw new SpatialDomainError(
        'FORBIDDEN_NOT_MEMBER',
        403,
        'Active room membership is required to view room spatial state'
      );
    }

    return this.getAuthoritativeSnapshot(roomId);
  }
}

export const spatialService = new SpatialService();
