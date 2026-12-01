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
  'ROOM_CLOSED',
  'INVALID_SPATIAL_STATE',
  'ROOM_NOT_FOUND',
  'INVALID_ROOM_ID',
  'UNAUTHORIZED',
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
// Proposed Realtime Spatial Event Payloads (Reserved for S4.3)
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
    SEAT_OCCUPY: 'spatial:seat:occupy',
    SEAT_VACATE: 'spatial:seat:vacate',
    MOVE_REQUEST: 'spatial:move:request',
    STATE_REQUEST: 'spatial:state:request',
    INTERACTION_REQUEST: 'spatial:interaction:request',
  },
  SERVER: {
    STATE_SNAPSHOT: 'spatial:state:snapshot',
    SEAT_UPDATED: 'spatial:seat:updated',
    AVATAR_MOVED: 'spatial:avatar:moved',
    AVATAR_UPDATED: 'spatial:avatar:updated',
    INTERACTION_NEW: 'spatial:interaction:new',
  },
} as const;
