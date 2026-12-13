import {
  RoomSpatialSnapshotDto,
  RoomSpatialSnapshotDtoSchema,
} from '@ktv/contracts';
import { apiClient } from '@/lib/api/client';

/**
 * Fetches the authoritative room spatial snapshot via GET /api/v1/rooms/:roomId/spatial.
 * Used for initial hydration and fallback resynchronization when Socket.IO is unavailable.
 */
export async function getSpatialSnapshot(
  roomId: string
): Promise<RoomSpatialSnapshotDto> {
  const raw = await apiClient.get<RoomSpatialSnapshotDto>(
    `/rooms/${roomId}/spatial`
  );
  return RoomSpatialSnapshotDtoSchema.parse(raw);
}

export const spatialApi = {
  getSpatialSnapshot,
};
