import mongoose, { Schema, Model, model, Document, Types } from 'mongoose';
import { DEFAULT_ROOM_LAYOUT_ID, RoomSpatialState } from '@ktv/contracts';

export interface IRoomSpatialState {
  roomId: Types.ObjectId;
  layoutId: string;
  spatialVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface IRoomSpatialStateDocument extends IRoomSpatialState, Document {}

const RoomSpatialStateSchema = new Schema<IRoomSpatialStateDocument>(
  {
    roomId: {
      type: Schema.Types.ObjectId,
      ref: 'Room',
      required: true,
      unique: true,
      index: true,
    },
    layoutId: {
      type: String,
      required: true,
      default: DEFAULT_ROOM_LAYOUT_ID,
    },
    spatialVersion: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
    },
  },
  {
    collection: 'room_spatial_states',
    timestamps: true,
  }
);

export function toRoomSpatialStateDto(
  doc: Pick<IRoomSpatialState, 'roomId' | 'layoutId' | 'spatialVersion' | 'updatedAt'>
): RoomSpatialState {
  return {
    roomId: doc.roomId.toString(),
    layoutId: doc.layoutId,
    spatialVersion: doc.spatialVersion,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : new Date().toISOString(),
  };
}

export const RoomSpatialStateModel: Model<IRoomSpatialStateDocument> =
  (mongoose.models.RoomSpatialState as Model<IRoomSpatialStateDocument>) ||
  model<IRoomSpatialStateDocument>('RoomSpatialState', RoomSpatialStateSchema);
