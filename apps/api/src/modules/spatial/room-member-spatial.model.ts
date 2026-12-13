import mongoose, { Schema, Model, model, Document, Types } from 'mongoose';
import {
  RoomDirection,
  RoomMemberSpatialState,
  SpatialPosition,
  SpatialPosture,
} from '@ktv/contracts';

export type CachedSpatialCommandSnapshot =
  | {
      kind: 'move';
      payloadFingerprint: string;
      from: SpatialPosition;
      to: SpatialPosition;
      path: SpatialPosition[];
      direction: RoomDirection;
      startedAt: number;
      durationMs: number;
      vacatedSeatId: string | null;
      memberVersion: number;
      spatialVersion: number;
    }
  | {
      kind: 'occupy_seat' | 'vacate_seat';
      payloadFingerprint: string;
      action: 'occupied' | 'vacated';
      seatId: string | null;
      previousSeatId: string | null;
      memberVersion: number;
      spatialVersion: number;
    };

export interface IRoomMemberSpatialState {
  roomId: Types.ObjectId;
  userId: Types.ObjectId;
  position: SpatialPosition;
  direction: RoomDirection;
  posture: SpatialPosture;
  seatId: string | null;
  memberVersion: number;
  lastClientSeq: number;
  lastCorrelationId: string | null;
  lastCommandSnapshot?: CachedSpatialCommandSnapshot | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IRoomMemberSpatialStateDocument extends IRoomMemberSpatialState, Document {}

const SpatialPositionSubSchema = new Schema<SpatialPosition>(
  {
    col: { type: Number, required: true },
    row: { type: Number, required: true },
    elevation: { type: Number, required: true, default: 0 },
  },
  { _id: false }
);

const RoomMemberSpatialStateSchema = new Schema<IRoomMemberSpatialStateDocument>(
  {
    roomId: {
      type: Schema.Types.ObjectId,
      ref: 'Room',
      required: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    position: {
      type: SpatialPositionSubSchema,
      required: true,
    },
    direction: {
      type: String,
      enum: ['front', 'left', 'right', 'back'],
      required: true,
      default: 'back',
    },
    posture: {
      type: String,
      enum: ['standing', 'sitting'],
      required: true,
      default: 'standing',
    },
    seatId: {
      type: String,
      default: null,
    },
    memberVersion: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
    },
    lastClientSeq: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    lastCorrelationId: {
      type: String,
      default: null,
    },
    lastCommandSnapshot: {
      type: Schema.Types.Mixed,
      default: null,
    },
  },
  {
    collection: 'room_member_spatial_states',
    timestamps: true,
  }
);

// 1. Exactly one spatial document per (roomId, userId)
RoomMemberSpatialStateSchema.index({ roomId: 1, userId: 1 }, { unique: true });

// 2. At most one occupant per seat within a room while allowing multiple standing members (seatId: null)
RoomMemberSpatialStateSchema.index(
  { roomId: 1, seatId: 1 },
  {
    unique: true,
    partialFilterExpression: { seatId: { $type: 'string' } },
  }
);

export function toRoomMemberSpatialStateDto(
  doc: Pick<
    IRoomMemberSpatialState,
    | 'roomId'
    | 'userId'
    | 'position'
    | 'direction'
    | 'posture'
    | 'seatId'
    | 'memberVersion'
    | 'lastClientSeq'
    | 'updatedAt'
  >
): RoomMemberSpatialState {
  const userIdStr =
    doc.userId && typeof doc.userId === 'object' && '_id' in (doc.userId as unknown as Record<string, unknown>)
      ? String((doc.userId as unknown as { _id: unknown })._id)
      : doc.userId.toString();

  return {
    roomId: doc.roomId.toString(),
    userId: userIdStr,
    position: {
      col: doc.position.col,
      row: doc.position.row,
      elevation: doc.position.elevation ?? 0,
    },
    direction: doc.direction,
    posture: doc.posture,
    seatId: doc.seatId ?? null,
    memberVersion: doc.memberVersion,
    lastClientSeq: doc.lastClientSeq,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : new Date().toISOString(),
  };
}

export const RoomMemberSpatialStateModel: Model<IRoomMemberSpatialStateDocument> =
  (mongoose.models.RoomMemberSpatialState as Model<IRoomMemberSpatialStateDocument>) ||
  model<IRoomMemberSpatialStateDocument>('RoomMemberSpatialState', RoomMemberSpatialStateSchema);
