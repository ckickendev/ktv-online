import { z } from 'zod';
import {
  DEFAULT_ROOM_LAYOUT_ID,
  GridCoordSchema,
  RoomDirectionSchema,
  RoomSeatTypeSchema,
  SpatialPositionSchema,
} from './spatial-layout.js';

export * from './spatial-layout.js';

// ==========================================
// Spatial Posture, Activity & Error Codes
// ==========================================

export const SpatialPostureSchema = z.enum(['standing', 'sitting']);
export type SpatialPosture = z.infer<typeof SpatialPostureSchema>;

// Preserved legacy posture/activity enums for backward compatibility
export const AvatarPostureSchema = z.enum(['idle', 'sitting', 'standing', 'walking']);
export type AvatarPosture = z.infer<typeof AvatarPostureSchema>;

export const AvatarActivitySchema = z.enum(['listening', 'speaking', 'singing', 'dancing']);
export type AvatarActivity = z.infer<typeof AvatarActivitySchema>;

export const SpatialErrorCodeSchema = z.enum([
  'INVALID_DESTINATION',
  'TILE_NOT_WALKABLE',
  'PATH_BLOCKED',
  'SEAT_NOT_FOUND',
  'SEAT_ALREADY_OCCUPIED',
  'STALE_CLIENT_SEQUENCE',
  'STALE_MEMBER_VERSION',
  'FORBIDDEN_NOT_MEMBER',
  'FORBIDDEN_NOT_IN_ROOM',
  'FORBIDDEN_ACTOR_MISMATCH',
  'CORRELATION_ID_CONFLICT',
  'RATE_LIMIT_EXCEEDED',
  'INVALID_PAYLOAD',
  'ROOM_CLOSED',
  'INVALID_SPATIAL_STATE',
  'ROOM_NOT_FOUND',
  'INVALID_ROOM_ID',
  'UNAUTHORIZED',
  'INTERNAL_ERROR',
]);
export type SpatialErrorCode = z.infer<typeof SpatialErrorCodeSchema>;

// ==========================================
// Core Authoritative Spatial Domain Schemas
// ==========================================

export const RoomMemberSpatialStateSchema = z.object({
  roomId: z.string(),
  userId: z.string(),
  position: SpatialPositionSchema,
  direction: RoomDirectionSchema,
  posture: SpatialPostureSchema,
  seatId: z.string().nullable(),
  memberVersion: z.number().int().positive(),
  lastClientSeq: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type RoomMemberSpatialState = z.infer<typeof RoomMemberSpatialStateSchema>;

export const RoomSpatialAvatarDtoSchema = RoomMemberSpatialStateSchema.extend({
  username: z.string().optional(),
  displayName: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
});
export type RoomSpatialAvatarDto = z.infer<typeof RoomSpatialAvatarDtoSchema>;

// Legacy alias maintained for existing imports
export const RoomAvatarSchema = RoomSpatialAvatarDtoSchema;
export type RoomAvatar = RoomSpatialAvatarDto;

export const RoomSpatialStateSchema = z.object({
  roomId: z.string(),
  layoutId: z.string().default(DEFAULT_ROOM_LAYOUT_ID),
  spatialVersion: z.number().int().positive().default(1),
  updatedAt: z.string(),
});
export type RoomSpatialState = z.infer<typeof RoomSpatialStateSchema>;

export const RoomSeatDtoSchema = z.object({
  id: z.string(),
  type: RoomSeatTypeSchema,
  furnitureId: z.string(),
  position: SpatialPositionSchema,
  entryTile: SpatialPositionSchema,
  direction: RoomDirectionSchema.default('back'),
  occupiedBy: z.string().nullable().default(null),
  enabled: z.boolean().default(true),
});
export type RoomSeatDto = z.infer<typeof RoomSeatDtoSchema>;

// Legacy alias maintained for existing imports
export const RoomSeatSchema = RoomSeatDtoSchema;
export type RoomSeat = RoomSeatDto;

export const RoomSpatialSnapshotDtoSchema = z.object({
  roomId: z.string(),
  layoutId: z.string(),
  spatialVersion: z.number().int().positive(),
  avatars: z.array(RoomSpatialAvatarDtoSchema),
  seats: z.array(RoomSeatDtoSchema),
  generatedAt: z.string(),
});
export type RoomSpatialSnapshotDto = z.infer<typeof RoomSpatialSnapshotDtoSchema>;

// ==========================================
// Domain Command Inputs & Results (S4.2+)
// ==========================================

export const SpatialMoveCommandInputSchema = z.object({
  roomId: z.string().min(1),
  userId: z.string().min(1),
  destination: GridCoordSchema,
  clientSeq: z.number().int().positive(),
  correlationId: z.string().min(1),
  expectedMemberVersion: z.number().int().positive().optional(),
});
export type SpatialMoveCommandInput = z.infer<typeof SpatialMoveCommandInputSchema>;

/**
 * Authoritative movement transition result.
 * `startedAt` is Unix epoch milliseconds (`Date.now()`) on the server clock.
 */
export const SpatialMoveResultDtoSchema = z.object({
  roomId: z.string(),
  userId: z.string(),
  from: SpatialPositionSchema,
  to: SpatialPositionSchema,
  path: z.array(SpatialPositionSchema),
  direction: RoomDirectionSchema,
  startedAt: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  vacatedSeatId: z.string().nullable(),
  memberVersion: z.number().int().positive(),
  spatialVersion: z.number().int().positive(),
  memberState: RoomMemberSpatialStateSchema,
});
export type SpatialMoveResultDto = z.infer<typeof SpatialMoveResultDtoSchema>;

export const SpatialSeatOccupyInputSchema = z.object({
  roomId: z.string().min(1),
  userId: z.string().min(1),
  seatId: z.string().min(1),
  clientSeq: z.number().int().positive(),
  correlationId: z.string().min(1),
  expectedMemberVersion: z.number().int().positive().optional(),
});
export type SpatialSeatOccupyInput = z.infer<typeof SpatialSeatOccupyInputSchema>;

export const SpatialSeatVacateInputSchema = z.object({
  roomId: z.string().min(1),
  userId: z.string().min(1),
  seatId: z.string().min(1).optional(),
  clientSeq: z.number().int().positive(),
  correlationId: z.string().min(1),
  expectedMemberVersion: z.number().int().positive().optional(),
});
export type SpatialSeatVacateInput = z.infer<typeof SpatialSeatVacateInputSchema>;

export const SpatialSeatResultDtoSchema = z.object({
  roomId: z.string(),
  userId: z.string(),
  action: z.enum(['occupied', 'vacated']),
  seatId: z.string().nullable(),
  previousSeatId: z.string().nullable(),
  memberVersion: z.number().int().positive(),
  spatialVersion: z.number().int().positive(),
  memberState: RoomMemberSpatialStateSchema,
});
export type SpatialSeatResultDto = z.infer<typeof SpatialSeatResultDtoSchema>;

// ==========================================
// Authoritative Realtime Spatial Socket Contracts (S4.3)
// ==========================================

export const SpatialCommandNameSchema = z.enum([
  'spatial:state:request',
  'spatial:move',
  'spatial:seat:occupy',
  'spatial:seat:vacate',
]);
export type SpatialCommandName = z.infer<typeof SpatialCommandNameSchema>;

// Client -> Server commands (authenticated actor is always resolved from socket.data.user.id)
export const SpatialStateRequestCommandSchema = z
  .object({
    roomId: z.string().min(1, 'Room ID is required'),
    correlationId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SpatialStateRequestCommand = z.infer<typeof SpatialStateRequestCommandSchema>;

export const SpatialMoveSocketCommandSchema = z
  .object({
    roomId: z.string().min(1, 'Room ID is required'),
    destination: GridCoordSchema,
    clientSeq: z.number().int().positive(),
    correlationId: z.string().min(1).max(128),
    expectedMemberVersion: z.number().int().positive().optional(),
  })
  .strict();
export type SpatialMoveSocketCommand = z.infer<typeof SpatialMoveSocketCommandSchema>;

export const SpatialSeatOccupySocketCommandSchema = z
  .object({
    roomId: z.string().min(1, 'Room ID is required'),
    seatId: z.string().min(1, 'Seat ID is required'),
    clientSeq: z.number().int().positive(),
    correlationId: z.string().min(1).max(128),
    expectedMemberVersion: z.number().int().positive().optional(),
  })
  .strict();
export type SpatialSeatOccupySocketCommand = z.infer<typeof SpatialSeatOccupySocketCommandSchema>;

export const SpatialSeatVacateSocketCommandSchema = z
  .object({
    roomId: z.string().min(1, 'Room ID is required'),
    seatId: z.string().min(1).optional(),
    clientSeq: z.number().int().positive(),
    correlationId: z.string().min(1).max(128),
    expectedMemberVersion: z.number().int().positive().optional(),
  })
  .strict();
export type SpatialSeatVacateSocketCommand = z.infer<typeof SpatialSeatVacateSocketCommandSchema>;

// Server -> Client authoritative events
export const SpatialStateSnapshotEventSchema = RoomSpatialSnapshotDtoSchema.extend({
  serverTimestamp: z.number().int().nonnegative(),
  correlationId: z.string().optional(),
});
export type SpatialStateSnapshotEvent = z.infer<typeof SpatialStateSnapshotEventSchema>;

export const SpatialMemberMovedEventSchema = z.object({
  roomId: z.string(),
  spatialVersion: z.number().int().positive(),
  userId: z.string(),
  memberVersion: z.number().int().positive(),
  from: SpatialPositionSchema,
  to: SpatialPositionSchema,
  path: z.array(SpatialPositionSchema),
  direction: RoomDirectionSchema,
  startedAt: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  vacatedSeatId: z.string().nullable(),
  memberState: RoomMemberSpatialStateSchema,
  correlationId: z.string().optional(),
  serverTimestamp: z.number().int().nonnegative(),
});
export type SpatialMemberMovedEvent = z.infer<typeof SpatialMemberMovedEventSchema>;

export const SpatialMemberSeatedEventSchema = z.object({
  roomId: z.string(),
  spatialVersion: z.number().int().positive(),
  userId: z.string(),
  memberVersion: z.number().int().positive(),
  seatId: z.string(),
  previousSeatId: z.string().nullable(),
  memberState: RoomMemberSpatialStateSchema,
  correlationId: z.string().optional(),
  serverTimestamp: z.number().int().nonnegative(),
});
export type SpatialMemberSeatedEvent = z.infer<typeof SpatialMemberSeatedEventSchema>;

export const SpatialMemberStoodEventSchema = z.object({
  roomId: z.string(),
  spatialVersion: z.number().int().positive(),
  userId: z.string(),
  memberVersion: z.number().int().positive(),
  seatId: z.null(),
  previousSeatId: z.string().nullable(),
  memberState: RoomMemberSpatialStateSchema,
  correlationId: z.string().optional(),
  serverTimestamp: z.number().int().nonnegative(),
});
export type SpatialMemberStoodEvent = z.infer<typeof SpatialMemberStoodEventSchema>;

export const SpatialMemberDepartedReasonSchema = z.enum(['left', 'kicked']);
export type SpatialMemberDepartedReason = z.infer<typeof SpatialMemberDepartedReasonSchema>;

export const SpatialMemberDepartedEventSchema = z.object({
  roomId: z.string(),
  spatialVersion: z.number().int().positive(),
  userId: z.string(),
  vacatedSeatId: z.string().nullable(),
  reason: SpatialMemberDepartedReasonSchema,
  serverTimestamp: z.number().int().nonnegative(),
});
export type SpatialMemberDepartedEvent = z.infer<typeof SpatialMemberDepartedEventSchema>;

export const SpatialRoomClosedEventSchema = z.object({
  roomId: z.string(),
  finalSpatialVersion: z.number().int().positive().nullable(),
  reason: z.literal('room_closed'),
  serverTimestamp: z.number().int().nonnegative(),
});
export type SpatialRoomClosedEvent = z.infer<typeof SpatialRoomClosedEventSchema>;

export const SpatialSyncRequiredReasonSchema = z.enum([
  'VERSION_GAP_DETECTED',
  'PUBLICATION_FAILURE_RECOVERY',
  'STALE_SEQUENCE_RECOVERY',
]);
export type SpatialSyncRequiredReason = z.infer<typeof SpatialSyncRequiredReasonSchema>;

export const SpatialSyncRequiredEventSchema = z.object({
  roomId: z.string(),
  reason: SpatialSyncRequiredReasonSchema,
  expectedSpatialVersion: z.number().int().positive().optional(),
  observedSpatialVersion: z.number().int().positive().optional(),
  latestSpatialVersion: z.number().int().positive().optional(),
  serverTimestamp: z.number().int().nonnegative(),
});
export type SpatialSyncRequiredEvent = z.infer<typeof SpatialSyncRequiredEventSchema>;

export const SpatialCommandRejectedEventSchema = z.object({
  roomId: z.string().optional(),
  command: SpatialCommandNameSchema,
  code: SpatialErrorCodeSchema,
  message: z.string(),
  correlationId: z.string().optional(),
  latestMemberVersion: z.number().int().positive().optional(),
  latestLastClientSeq: z.number().int().nonnegative().optional(),
  latestSpatialVersion: z.number().int().positive().optional(),
  syncRequired: z.boolean(),
  serverTimestamp: z.number().int().nonnegative(),
});
export type SpatialCommandRejectedEvent = z.infer<typeof SpatialCommandRejectedEventSchema>;

// ==========================================
// Legacy S1 Spatial Payload Aliases (Preserved for compatibility)
// ==========================================

export const SpatialSeatOccupyPayloadSchema = z.object({
  roomId: z.string(),
  seatId: z.string(),
  clientSeq: z.number().int().positive().optional(),
  expectedMemberVersion: z.number().int().positive().optional(),
  correlationId: z.string().optional(),
});
export type SpatialSeatOccupyPayload = z.infer<typeof SpatialSeatOccupyPayloadSchema>;

export const SpatialSeatVacatePayloadSchema = z.object({
  roomId: z.string(),
  seatId: z.string().optional(),
  clientSeq: z.number().int().positive().optional(),
  expectedMemberVersion: z.number().int().positive().optional(),
  correlationId: z.string().optional(),
});
export type SpatialSeatVacatePayload = z.infer<typeof SpatialSeatVacatePayloadSchema>;

export const SpatialMoveRequestPayloadSchema = z.object({
  roomId: z.string(),
  destination: GridCoordSchema,
  clientSeq: z.number().int().positive().optional(),
  expectedMemberVersion: z.number().int().positive().optional(),
  requestId: z.string().optional(),
  correlationId: z.string().optional(),
});
export type SpatialMoveRequestPayload = z.infer<typeof SpatialMoveRequestPayloadSchema>;

export const SpatialSeatUpdatedPayloadSchema = z.object({
  roomId: z.string(),
  seat: RoomSeatDtoSchema,
  spatialVersion: z.number().int().positive().optional(),
  correlationId: z.string().optional(),
});
export type SpatialSeatUpdatedPayload = z.infer<typeof SpatialSeatUpdatedPayloadSchema>;

export const SpatialAvatarMovedPayloadSchema = z.object({
  roomId: z.string(),
  userId: z.string(),
  from: SpatialPositionSchema,
  to: SpatialPositionSchema,
  path: z.array(SpatialPositionSchema).optional(),
  direction: RoomDirectionSchema,
  startedAt: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  memberVersion: z.number().int().positive().optional(),
  spatialVersion: z.number().int().positive().optional(),
  sequence: z.number().default(1),
  correlationId: z.string().optional(),
});
export type SpatialAvatarMovedPayload = z.infer<typeof SpatialAvatarMovedPayloadSchema>;

export const SpatialAvatarUpdatedPayloadSchema = z.object({
  roomId: z.string(),
  avatar: RoomSpatialAvatarDtoSchema.nullable(),
  userId: z.string().optional(),
  spatialVersion: z.number().int().positive().optional(),
  correlationId: z.string().optional(),
});
export type SpatialAvatarUpdatedPayload = z.infer<typeof SpatialAvatarUpdatedPayloadSchema>;

export const SPATIAL_SOCKET_EVENTS = {
  CLIENT: {
    STATE_REQUEST: 'spatial:state:request',
    MOVE: 'spatial:move',
    SEAT_OCCUPY: 'spatial:seat:occupy',
    SEAT_VACATE: 'spatial:seat:vacate',
    MOVE_REQUEST: 'spatial:move:request',
    INTERACTION_REQUEST: 'spatial:interaction:request',
  },
  SERVER: {
    STATE_SNAPSHOT: 'spatial:state:snapshot',
    MEMBER_MOVED: 'spatial:member:moved',
    MEMBER_SEATED: 'spatial:member:seated',
    MEMBER_STOOD: 'spatial:member:stood',
    MEMBER_DEPARTED: 'spatial:member:departed',
    ROOM_CLOSED: 'spatial:room:closed',
    SYNC_REQUIRED: 'spatial:sync:required',
    COMMAND_REJECTED: 'spatial:command:rejected',
    SEAT_UPDATED: 'spatial:seat:updated',
    AVATAR_MOVED: 'spatial:avatar:moved',
    AVATAR_UPDATED: 'spatial:avatar:updated',
    INTERACTION_NEW: 'spatial:interaction:new',
  },
} as const;
