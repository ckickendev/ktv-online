import { Server, Socket } from 'socket.io';
import { Types } from 'mongoose';
import {
  RoomSpatialSnapshotDto,
  SOCKET_EVENTS,
  SocketAckResponse,
  SpatialCommandName,
  SpatialCommandRejectedEvent,
  SpatialErrorCode,
  SpatialMemberDepartedEvent,
  SpatialMemberDepartedReason,
  SpatialMemberMovedEvent,
  SpatialMemberSeatedEvent,
  SpatialMemberStoodEvent,
  SpatialMoveResultDto,
  SpatialMoveSocketCommandSchema,
  SpatialRoomClosedEvent,
  SpatialSeatOccupySocketCommandSchema,
  SpatialSeatResultDto,
  SpatialSeatVacateSocketCommandSchema,
  SpatialStateRequestCommandSchema,
  SpatialStateSnapshotEvent,
} from '@ktv/contracts';
import { getRoomChannel } from '../../realtime/room.events.js';
import { AuthenticatedSocketData } from '../../realtime/socket.auth.js';
import { logger } from '../../utils/logger.js';
import { SpatialDomainError, SpatialErrorDetails } from './spatial.errors.js';
import { spatialCommandLimiter } from './spatial-command.limiter.js';
import { spatialPublicationCoordinator } from './spatial-publication.coordinator.js';
import { spatialService } from './spatial.service.js';

type SpatialSocket = Socket<any, any, any, AuthenticatedSocketData>;
type SpatialIoServer = Server<any, any, any, AuthenticatedSocketData>;

function extractRawField(rawPayload: unknown, key: string): string | undefined {
  if (rawPayload && typeof rawPayload === 'object' && key in rawPayload) {
    const val = (rawPayload as Record<string, unknown>)[key];
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
  }
  return undefined;
}

function hasCrossUserTampering(rawPayload: unknown, authenticatedUserId: string): boolean {
  if (!rawPayload || typeof rawPayload !== 'object') {
    return false;
  }
  const rec = rawPayload as Record<string, unknown>;
  if ('userId' in rec && rec.userId !== undefined && rec.userId !== authenticatedUserId) {
    return true;
  }
  if (
    'targetUserId' in rec &&
    rec.targetUserId !== undefined &&
    rec.targetUserId !== authenticatedUserId
  ) {
    return true;
  }
  return false;
}

function emitCommandRejection<T = unknown>(params: {
  socket: SpatialSocket;
  ack?: (res: SocketAckResponse<T>) => void;
  command: SpatialCommandName;
  code: SpatialErrorCode;
  message: string;
  roomId?: string;
  correlationId?: string;
  details?: SpatialErrorDetails;
}): void {
  const { socket, ack, command, code, message, roomId, correlationId, details } = params;

  const rejectedPayload: SpatialCommandRejectedEvent = {
    ...(roomId ? { roomId } : {}),
    command,
    code,
    message,
    ...(correlationId ? { correlationId } : {}),
    ...(details?.latestMemberVersion !== undefined
      ? { latestMemberVersion: details.latestMemberVersion }
      : {}),
    ...(details?.latestLastClientSeq !== undefined
      ? { latestLastClientSeq: details.latestLastClientSeq }
      : {}),
    ...(details?.latestSpatialVersion !== undefined
      ? { latestSpatialVersion: details.latestSpatialVersion }
      : {}),
    syncRequired: Boolean(details?.syncRequired),
    serverTimestamp: Date.now(),
  };

  try {
    socket.emit(SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED, rejectedPayload);
  } catch (emitErr: unknown) {
    logger.warn({ err: emitErr, command, code }, 'Failed to emit spatial:command:rejected');
  }

  ack?.({
    success: false,
    error: {
      code,
      message,
      ...(correlationId ? { correlationId } : {}),
    },
    ...(correlationId ? { correlationId } : {}),
  });
}

function handleSpatialDomainException<T = unknown>(params: {
  socket: SpatialSocket;
  ack?: (res: SocketAckResponse<T>) => void;
  command: SpatialCommandName;
  err: unknown;
  roomId?: string;
  correlationId?: string;
}): void {
  const { socket, ack, command, err, roomId, correlationId } = params;

  if (err instanceof SpatialDomainError) {
    emitCommandRejection({
      socket,
      ack,
      command,
      code: err.code,
      message: err.message,
      roomId,
      correlationId,
      details: err.details,
    });
    return;
  }

  // Never leak raw MongoDB internals or stack traces to clients
  logger.error(
    { err, roomId, userId: socket.data?.user?.id, command },
    'Unexpected error while handling spatial Socket.IO command'
  );

  emitCommandRejection({
    socket,
    ack,
    command,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error processing spatial command',
    roomId,
    correlationId,
  });
}

function verifyAuthenticatedAndRoomJoined<T = unknown>(params: {
  socket: SpatialSocket;
  ack?: (res: SocketAckResponse<T>) => void;
  command: SpatialCommandName;
  roomId: string;
  correlationId?: string;
}): string | null {
  const { socket, ack, command, roomId, correlationId } = params;
  const userId = socket.data?.user?.id;

  if (!userId) {
    emitCommandRejection({
      socket,
      ack,
      command,
      code: 'UNAUTHORIZED',
      message: 'Authentication required for spatial actions',
      roomId,
      correlationId,
    });
    return null;
  }

  if (!Types.ObjectId.isValid(roomId)) {
    emitCommandRejection({
      socket,
      ack,
      command,
      code: 'INVALID_ROOM_ID',
      message: 'Invalid room ID format',
      roomId,
      correlationId,
    });
    return null;
  }

  const channel = getRoomChannel(roomId);
  if (!socket.rooms.has(channel)) {
    emitCommandRejection({
      socket,
      ack,
      command,
      code: 'FORBIDDEN_NOT_IN_ROOM',
      message: 'You must join the room channel before performing spatial actions',
      roomId,
      correlationId,
    });
    return null;
  }

  return userId;
}

/**
 * Emits the initial authoritative `spatial:state:snapshot` to a joining active room member's socket
 * during `room:join` without requiring LiveKit voice participation.
 * Non-member public viewers (`FORBIDDEN_NOT_MEMBER`) are quietly skipped.
 */
export async function emitInitialSpatialSnapshotOnRoomJoin(
  socket: SpatialSocket,
  roomId: string,
  userId: string,
  correlationId?: string
): Promise<RoomSpatialSnapshotDto | null> {
  try {
    const snapshot = await spatialService.getSnapshot(roomId, userId);
    spatialPublicationCoordinator.seedBaselineVersion(roomId, snapshot.spatialVersion);

    const payload: SpatialStateSnapshotEvent = {
      ...snapshot,
      serverTimestamp: Date.now(),
      ...(correlationId ? { correlationId } : {}),
    };

    socket.emit(SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT, payload);
    return snapshot;
  } catch (err: unknown) {
    if (err instanceof SpatialDomainError && err.code === 'FORBIDDEN_NOT_MEMBER') {
      return null;
    }
    logger.warn(
      { err, roomId, userId },
      'Failed to emit initial spatial:state:snapshot during room:join'
    );
    return null;
  }
}

/**
 * Broadcasts `spatial:member:departed` to remaining room occupants after a committed
 * explicit room leave (`reason: 'left'`) or host/moderator kick (`reason: 'kicked'`).
 *
 * Guarded by `cleanup.removed === true` so duplicate cleanup invocations never double-emit.
 */
export async function broadcastSpatialMemberDeparted(
  io: SpatialIoServer | null,
  roomId: string,
  userId: string,
  cleanup: {
    removed: boolean;
    vacatedSeatId: string | null;
    spatialVersion: number | null;
  } | null,
  reason: SpatialMemberDepartedReason
): Promise<boolean> {
  if (!io || !cleanup || !cleanup.removed || cleanup.spatialVersion === null) {
    return false;
  }

  const channel = getRoomChannel(roomId);
  if (!io.sockets.adapter.rooms.has(channel)) {
    spatialPublicationCoordinator.noteSequentialInitialization(roomId, cleanup.spatialVersion);
    return false;
  }

  const payload: SpatialMemberDepartedEvent = {
    roomId,
    spatialVersion: cleanup.spatialVersion,
    userId,
    vacatedSeatId: cleanup.vacatedSeatId,
    reason,
    serverTimestamp: Date.now(),
  };

  const outcome = await spatialPublicationCoordinator.publishVersionedEvent(
    io,
    roomId,
    SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_DEPARTED,
    payload
  );

  return outcome.published;
}

/**
 * Broadcasts `spatial:room:closed` once when a room's spatial state is torn down on room closure,
 * and clears per-room in-memory publication/rate-limit trackers.
 */
export function broadcastSpatialRoomClosed(
  io: SpatialIoServer | null,
  roomId: string,
  closeResult: {
    closed: boolean;
    deletedMembersCount: number;
    finalSpatialVersion: number | null;
  } | null
): boolean {
  spatialPublicationCoordinator.clearRoom(roomId);
  spatialCommandLimiter.clearRoom(roomId);

  if (!io || !closeResult || !closeResult.closed) {
    return false;
  }

  const channel = getRoomChannel(roomId);
  if (!io.sockets.adapter.rooms.has(channel)) {
    return false;
  }

  const payload: SpatialRoomClosedEvent = {
    roomId,
    finalSpatialVersion: closeResult.finalSpatialVersion,
    reason: 'room_closed',
    serverTimestamp: Date.now(),
  };

  try {
    io.to(channel).emit(SOCKET_EVENTS.SERVER.SPATIAL_ROOM_CLOSED, payload);
    return true;
  } catch (err: unknown) {
    logger.error({ err, roomId }, 'Failed to emit spatial:room:closed broadcast');
    return false;
  }
}

export function resetSpatialRealtimeTrackers(roomId?: string): void {
  if (roomId) {
    spatialPublicationCoordinator.clearRoom(roomId);
    spatialCommandLimiter.clearRoom(roomId);
  } else {
    spatialPublicationCoordinator.resetAll();
    spatialCommandLimiter.clear();
  }
}

/**
 * Registers S4.3 Spatial Realtime Synchronization Socket.IO handlers for an authenticated socket.
 */
export function registerSpatialEvents(io: SpatialIoServer, socket: SpatialSocket): void {
  // 1. spatial:state:request -> Authoritative room spatial snapshot recovery
  socket.on(
    SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
    async (
      rawPayload: unknown,
      ack?: (res: SocketAckResponse<RoomSpatialSnapshotDto>) => void
    ) => {
      const command: SpatialCommandName = 'spatial:state:request';
      const userId = socket.data?.user?.id;
      const rawRoomId = extractRawField(rawPayload, 'roomId');
      const rawCorrelationId = extractRawField(rawPayload, 'correlationId');

      if (!userId) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          roomId: rawRoomId,
          correlationId: rawCorrelationId,
        });
        return;
      }

      if (hasCrossUserTampering(rawPayload, userId)) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'FORBIDDEN_ACTOR_MISMATCH',
          message: 'Cannot request spatial state on behalf of another user',
          roomId: rawRoomId,
          correlationId: rawCorrelationId,
        });
        return;
      }

      const parsed = SpatialStateRequestCommandSchema.safeParse(rawPayload);
      if (!parsed.success) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'INVALID_PAYLOAD',
          message: parsed.error.issues[0]?.message || 'Invalid spatial state request payload',
          roomId: rawRoomId,
          correlationId: rawCorrelationId,
        });
        return;
      }

      const { roomId, correlationId } = parsed.data;
      if (!Types.ObjectId.isValid(roomId)) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'INVALID_ROOM_ID',
          message: 'Invalid room ID format',
          roomId,
          correlationId,
        });
        return;
      }

      try {
        const snapshot = await spatialService.getSnapshot(roomId, userId);
        spatialPublicationCoordinator.seedBaselineVersion(roomId, snapshot.spatialVersion);

        const eventPayload: SpatialStateSnapshotEvent = {
          ...snapshot,
          serverTimestamp: Date.now(),
          ...(correlationId ? { correlationId } : {}),
        };

        socket.emit(SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT, eventPayload);

        ack?.({
          success: true,
          data: snapshot,
          ...(correlationId ? { correlationId } : {}),
        });
      } catch (err: unknown) {
        handleSpatialDomainException({
          socket,
          ack,
          command,
          err,
          roomId,
          correlationId,
        });
      }
    }
  );

  // 2. spatial:move (and legacy alias spatial:move:request) -> SpatialService.moveMember
  const handleMoveCommand = async (
    rawPayload: unknown,
    ack?: (res: SocketAckResponse<SpatialMoveResultDto>) => void
  ): Promise<void> => {
    const command: SpatialCommandName = 'spatial:move';
    const authedUserId = socket.data?.user?.id;
    const rawRoomId = extractRawField(rawPayload, 'roomId');
    const rawCorrelationId = extractRawField(rawPayload, 'correlationId');

    if (authedUserId && hasCrossUserTampering(rawPayload, authedUserId)) {
      emitCommandRejection({
        socket,
        ack,
        command,
        code: 'FORBIDDEN_ACTOR_MISMATCH',
        message: 'Cannot mutate another member spatial state',
        roomId: rawRoomId,
        correlationId: rawCorrelationId,
      });
      return;
    }

    const parsed = SpatialMoveSocketCommandSchema.safeParse(rawPayload);
    if (!parsed.success) {
      emitCommandRejection({
        socket,
        ack,
        command,
        code: 'INVALID_PAYLOAD',
        message: parsed.error.issues[0]?.message || 'Invalid spatial move payload',
        roomId: rawRoomId,
        correlationId: rawCorrelationId,
      });
      return;
    }

    const { roomId, destination, clientSeq, correlationId, expectedMemberVersion } = parsed.data;
    const userId = verifyAuthenticatedAndRoomJoined({
      socket,
      ack,
      command,
      roomId,
      correlationId,
    });
    if (!userId) {
      return;
    }

    if (!spatialCommandLimiter.tryConsume(roomId, userId)) {
      logger.warn({ roomId, userId }, 'spatial:move rejected: rate limit exceeded');
      emitCommandRejection({
        socket,
        ack,
        command,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many spatial commands. Please slow down.',
        roomId,
        correlationId,
      });
      return;
    }

    try {
      const result = await spatialService.moveMember({
        roomId,
        userId,
        destination,
        clientSeq,
        correlationId,
        expectedMemberVersion,
      });

      const moveEvent: SpatialMemberMovedEvent = {
        roomId: result.roomId,
        spatialVersion: result.spatialVersion,
        userId: result.userId,
        memberVersion: result.memberVersion,
        from: result.from,
        to: result.to,
        path: result.path,
        direction: result.direction,
        startedAt: result.startedAt,
        durationMs: result.durationMs,
        vacatedSeatId: result.vacatedSeatId,
        memberState: result.memberState,
        correlationId,
        serverTimestamp: Date.now(),
      };

      await spatialPublicationCoordinator.publishVersionedEvent(
        io,
        roomId,
        SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED,
        moveEvent
      );

      ack?.({
        success: true,
        data: result,
        correlationId,
      });
    } catch (err: unknown) {
      handleSpatialDomainException({
        socket,
        ack,
        command,
        err,
        roomId,
        correlationId,
      });
    }
  };

  socket.on(SOCKET_EVENTS.CLIENT.SPATIAL_MOVE, handleMoveCommand);
  socket.on(SOCKET_EVENTS.CLIENT.SPATIAL_MOVE_REQUEST, handleMoveCommand);

  // 3. spatial:seat:occupy -> SpatialService.occupySeat
  socket.on(
    SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
    async (
      rawPayload: unknown,
      ack?: (res: SocketAckResponse<SpatialSeatResultDto>) => void
    ) => {
      const command: SpatialCommandName = 'spatial:seat:occupy';
      const authedUserId = socket.data?.user?.id;
      const rawRoomId = extractRawField(rawPayload, 'roomId');
      const rawCorrelationId = extractRawField(rawPayload, 'correlationId');

      if (authedUserId && hasCrossUserTampering(rawPayload, authedUserId)) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'FORBIDDEN_ACTOR_MISMATCH',
          message: 'Cannot occupy a seat on behalf of another member',
          roomId: rawRoomId,
          correlationId: rawCorrelationId,
        });
        return;
      }

      const parsed = SpatialSeatOccupySocketCommandSchema.safeParse(rawPayload);
      if (!parsed.success) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'INVALID_PAYLOAD',
          message: parsed.error.issues[0]?.message || 'Invalid seat occupy payload',
          roomId: rawRoomId,
          correlationId: rawCorrelationId,
        });
        return;
      }

      const { roomId, seatId, clientSeq, correlationId, expectedMemberVersion } = parsed.data;
      const userId = verifyAuthenticatedAndRoomJoined({
        socket,
        ack,
        command,
        roomId,
        correlationId,
      });
      if (!userId) {
        return;
      }

      if (!spatialCommandLimiter.tryConsume(roomId, userId)) {
        logger.warn({ roomId, userId }, 'spatial:seat:occupy rejected: rate limit exceeded');
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many spatial commands. Please slow down.',
          roomId,
          correlationId,
        });
        return;
      }

      try {
        const result = await spatialService.occupySeat({
          roomId,
          userId,
          seatId,
          clientSeq,
          correlationId,
          expectedMemberVersion,
        });

        const seatedEvent: SpatialMemberSeatedEvent = {
          roomId: result.roomId,
          spatialVersion: result.spatialVersion,
          userId: result.userId,
          memberVersion: result.memberVersion,
          seatId: result.seatId!,
          previousSeatId: result.previousSeatId,
          memberState: result.memberState,
          correlationId,
          serverTimestamp: Date.now(),
        };

        await spatialPublicationCoordinator.publishVersionedEvent(
          io,
          roomId,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED,
          seatedEvent
        );

        ack?.({
          success: true,
          data: result,
          correlationId,
        });
      } catch (err: unknown) {
        handleSpatialDomainException({
          socket,
          ack,
          command,
          err,
          roomId,
          correlationId,
        });
      }
    }
  );

  // 4. spatial:seat:vacate -> SpatialService.vacateSeat
  socket.on(
    SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_VACATE,
    async (
      rawPayload: unknown,
      ack?: (res: SocketAckResponse<SpatialSeatResultDto>) => void
    ) => {
      const command: SpatialCommandName = 'spatial:seat:vacate';
      const authedUserId = socket.data?.user?.id;
      const rawRoomId = extractRawField(rawPayload, 'roomId');
      const rawCorrelationId = extractRawField(rawPayload, 'correlationId');

      if (authedUserId && hasCrossUserTampering(rawPayload, authedUserId)) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'FORBIDDEN_ACTOR_MISMATCH',
          message: 'Cannot vacate a seat on behalf of another member',
          roomId: rawRoomId,
          correlationId: rawCorrelationId,
        });
        return;
      }

      const parsed = SpatialSeatVacateSocketCommandSchema.safeParse(rawPayload);
      if (!parsed.success) {
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'INVALID_PAYLOAD',
          message: parsed.error.issues[0]?.message || 'Invalid seat vacate payload',
          roomId: rawRoomId,
          correlationId: rawCorrelationId,
        });
        return;
      }

      const { roomId, seatId, clientSeq, correlationId, expectedMemberVersion } = parsed.data;
      const userId = verifyAuthenticatedAndRoomJoined({
        socket,
        ack,
        command,
        roomId,
        correlationId,
      });
      if (!userId) {
        return;
      }

      if (!spatialCommandLimiter.tryConsume(roomId, userId)) {
        logger.warn({ roomId, userId }, 'spatial:seat:vacate rejected: rate limit exceeded');
        emitCommandRejection({
          socket,
          ack,
          command,
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many spatial commands. Please slow down.',
          roomId,
          correlationId,
        });
        return;
      }

      try {
        const result = await spatialService.vacateSeat({
          roomId,
          userId,
          seatId,
          clientSeq,
          correlationId,
          expectedMemberVersion,
        });

        const stoodEvent: SpatialMemberStoodEvent = {
          roomId: result.roomId,
          spatialVersion: result.spatialVersion,
          userId: result.userId,
          memberVersion: result.memberVersion,
          seatId: null,
          previousSeatId: result.previousSeatId,
          memberState: result.memberState,
          correlationId,
          serverTimestamp: Date.now(),
        };

        await spatialPublicationCoordinator.publishVersionedEvent(
          io,
          roomId,
          SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_STOOD,
          stoodEvent
        );

        ack?.({
          success: true,
          data: result,
          correlationId,
        });
      } catch (err: unknown) {
        handleSpatialDomainException({
          socket,
          ack,
          command,
          err,
          roomId,
          correlationId,
        });
      }
    }
  );
}
