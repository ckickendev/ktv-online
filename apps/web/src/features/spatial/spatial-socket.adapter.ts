import { z } from 'zod';
import {
  RoomSpatialSnapshotDto,
  RoomSpatialSnapshotDtoSchema,
  SOCKET_EVENTS,
  SocketAckResponse,
  SocketAckResponseSchema,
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
  SpatialMoveResultDtoSchema,
  SpatialMoveSocketCommand,
  SpatialMoveSocketCommandSchema,
  SpatialRoomClosedEvent,
  SpatialRoomClosedEventSchema,
  SpatialSeatOccupySocketCommand,
  SpatialSeatOccupySocketCommandSchema,
  SpatialSeatResultDto,
  SpatialSeatResultDtoSchema,
  SpatialSeatVacateSocketCommand,
  SpatialSeatVacateSocketCommandSchema,
  SpatialStateRequestCommand,
  SpatialStateRequestCommandSchema,
  SpatialStateSnapshotEvent,
  SpatialStateSnapshotEventSchema,
  SpatialSyncRequiredEvent,
  SpatialSyncRequiredEventSchema,
} from '@ktv/contracts';
import {
  socketManager,
  SocketConnectionStatus,
} from '@/lib/socket/socket-client';

const SPATIAL_ACK_TIMEOUT_MS = 10_000;

export interface SpatialSocketSubscriptionHandlers {
  onSnapshot: (payload: SpatialStateSnapshotEvent) => void;
  onMemberMoved: (payload: SpatialMemberMovedEvent) => void;
  onMemberSeated: (payload: SpatialMemberSeatedEvent) => void;
  onMemberStood: (payload: SpatialMemberStoodEvent) => void;
  onMemberDeparted: (payload: SpatialMemberDepartedEvent) => void;
  onRoomClosed: (payload: SpatialRoomClosedEvent) => void;
  onSyncRequired: (payload: SpatialSyncRequiredEvent) => void;
  onCommandRejected: (payload: SpatialCommandRejectedEvent) => void;
  onStatusChange?: (status: SocketConnectionStatus) => void;
}

type ManagedSocket = NonNullable<ReturnType<typeof socketManager.getSocket>>;

/**
 * Attaches S4.3 Spatial Realtime Synchronization listeners to the singleton `socketManager`:
 * - Tracks `boundSocket` across reconnects and socket instance replacements
 * - Detaches `.off` before `.on` so duplicate listeners never accumulate across rerenders
 * - Validates every inbound server event against shared `@ktv/contracts` Zod schemas
 * - Unsubscribes cleanly when leaving the room or unmounting
 */
export function subscribeSpatialSocket(
  handlers: SpatialSocketSubscriptionHandlers
): () => void {
  let boundSocket: ManagedSocket | null = null;
  let disposed = false;

  const handleSnapshot = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialStateSnapshotEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onSnapshot(parsed.data);
    }
  };

  const handleMemberMoved = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialMemberMovedEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onMemberMoved(parsed.data);
    }
  };

  const handleMemberSeated = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialMemberSeatedEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onMemberSeated(parsed.data);
    }
  };

  const handleMemberStood = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialMemberStoodEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onMemberStood(parsed.data);
    }
  };

  const handleMemberDeparted = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialMemberDepartedEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onMemberDeparted(parsed.data);
    }
  };

  const handleRoomClosed = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialRoomClosedEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onRoomClosed(parsed.data);
    }
  };

  const handleSyncRequired = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialSyncRequiredEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onSyncRequired(parsed.data);
    }
  };

  const handleCommandRejected = (raw: unknown) => {
    if (disposed) return;
    const parsed = SpatialCommandRejectedEventSchema.safeParse(raw);
    if (parsed.success) {
      handlers.onCommandRejected(parsed.data);
    }
  };

  const detachListeners = (s: ManagedSocket) => {
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT, handleSnapshot);
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, handleMemberMoved);
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED, handleMemberSeated);
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_STOOD, handleMemberStood);
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_DEPARTED, handleMemberDeparted);
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_ROOM_CLOSED, handleRoomClosed);
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED, handleSyncRequired);
    s.off(SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED, handleCommandRejected);
  };

  const attachListeners = (s: ManagedSocket) => {
    if (boundSocket === s) return;
    if (boundSocket && boundSocket !== s) {
      detachListeners(boundSocket);
    }
    detachListeners(s);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_STATE_SNAPSHOT, handleSnapshot);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_MOVED, handleMemberMoved);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_SEATED, handleMemberSeated);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_STOOD, handleMemberStood);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_MEMBER_DEPARTED, handleMemberDeparted);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_ROOM_CLOSED, handleRoomClosed);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED, handleSyncRequired);
    s.on(SOCKET_EVENTS.SERVER.SPATIAL_COMMAND_REJECTED, handleCommandRejected);
    boundSocket = s;
  };

  const syncCurrentSocket = () => {
    const currentSocket = socketManager.getSocket();
    if (currentSocket) {
      attachListeners(currentSocket);
    } else if (boundSocket) {
      detachListeners(boundSocket);
      boundSocket = null;
    }
  };

  syncCurrentSocket();

  const unsubscribeStatus = socketManager.subscribeStatus((status) => {
    if (disposed) return;
    syncCurrentSocket();
    handlers.onStatusChange?.(status);
  });

  return () => {
    disposed = true;
    unsubscribeStatus();
    if (boundSocket) {
      detachListeners(boundSocket);
      boundSocket = null;
    }
  };
}

function emitWithValidatedAck<TPayload, TResult>(params: {
  eventName: string;
  payloadSchema: z.ZodType<TPayload, z.ZodTypeDef, unknown>;
  resultSchema: z.ZodType<TResult, z.ZodTypeDef, unknown>;
  payload: TPayload;
}): Promise<SocketAckResponse<TResult>> {
  const { eventName, payloadSchema, resultSchema, payload } = params;

  const parsedPayload = payloadSchema.safeParse(payload);
  if (!parsedPayload.success) {
    return Promise.resolve({
      success: false,
      error: {
        code: 'INVALID_PAYLOAD',
        message:
          parsedPayload.error.issues[0]?.message ||
          'Invalid spatial command payload',
      },
    });
  }

  const socket = socketManager.getSocket();
  if (!socket || !socket.connected) {
    return Promise.resolve({
      success: false,
      error: {
        code: 'SOCKET_NOT_CONNECTED',
        message: 'Realtime connection is offline. Waiting to reconnect…',
      },
    });
  }

  return new Promise((resolve) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        success: false,
        error: {
          code: 'ACK_TIMEOUT',
          message: 'Spatial command timed out. Refreshing lounge state…',
        },
      });
    }, SPATIAL_ACK_TIMEOUT_MS);

    socket.emit(eventName, parsedPayload.data, (rawAck: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const ackParsed = SocketAckResponseSchema.safeParse(rawAck);
      if (!ackParsed.success) {
        resolve({
          success: false,
          error: {
            code: 'INVALID_ACK_RESPONSE',
            message: 'Received malformed spatial acknowledgement.',
          },
        });
        return;
      }

      if (!ackParsed.data.success) {
        resolve({
          success: false,
          error: ackParsed.data.error ?? {
            code: 'SPATIAL_COMMAND_FAILED',
            message: 'Unable to complete spatial action.',
          },
          correlationId: ackParsed.data.correlationId,
        });
        return;
      }

      const dataParsed = resultSchema.safeParse(ackParsed.data.data);
      if (!dataParsed.success) {
        resolve({
          success: false,
          error: {
            code: 'INVALID_RESPONSE_PAYLOAD',
            message: 'Server returned an invalid spatial response payload.',
          },
          correlationId: ackParsed.data.correlationId,
        });
        return;
      }

      resolve({
        success: true,
        data: dataParsed.data,
        correlationId: ackParsed.data.correlationId,
      });
    });
  });
}

export const spatialSocketAdapter = {
  subscribe: subscribeSpatialSocket,

  requestState: (
    payload: SpatialStateRequestCommand
  ): Promise<SocketAckResponse<RoomSpatialSnapshotDto>> =>
    emitWithValidatedAck({
      eventName: SOCKET_EVENTS.CLIENT.SPATIAL_STATE_REQUEST,
      payloadSchema: SpatialStateRequestCommandSchema,
      resultSchema: RoomSpatialSnapshotDtoSchema,
      payload,
    }),

  move: (
    payload: SpatialMoveSocketCommand
  ): Promise<SocketAckResponse<SpatialMoveResultDto>> =>
    emitWithValidatedAck({
      eventName: SOCKET_EVENTS.CLIENT.SPATIAL_MOVE,
      payloadSchema: SpatialMoveSocketCommandSchema,
      resultSchema: SpatialMoveResultDtoSchema,
      payload,
    }),

  occupySeat: (
    payload: SpatialSeatOccupySocketCommand
  ): Promise<SocketAckResponse<SpatialSeatResultDto>> =>
    emitWithValidatedAck({
      eventName: SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_OCCUPY,
      payloadSchema: SpatialSeatOccupySocketCommandSchema,
      resultSchema: SpatialSeatResultDtoSchema,
      payload,
    }),

  vacateSeat: (
    payload: SpatialSeatVacateSocketCommand
  ): Promise<SocketAckResponse<SpatialSeatResultDto>> =>
    emitWithValidatedAck({
      eventName: SOCKET_EVENTS.CLIENT.SPATIAL_SEAT_VACATE,
      payloadSchema: SpatialSeatVacateSocketCommandSchema,
      resultSchema: SpatialSeatResultDtoSchema,
      payload,
    }),
};
