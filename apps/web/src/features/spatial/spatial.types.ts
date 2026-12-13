import {
  GridCoord,
  RoomDirection,
  RoomMemberSpatialState,
  RoomSeatDto,
  RoomSpatialAvatarDto,
  SpatialErrorCode,
  SpatialPosition,
  SpatialPosture,
} from '@ktv/contracts';

export type SpatialSyncStatus =
  | 'idle'
  | 'loading'
  | 'synced'
  | 'resyncing'
  | 'reconnecting'
  | 'error'
  | 'closed';

/**
 * Sanitized frontend representation of a member's authoritative spatial state.
 * Internal persistence and replay-cache fields (_id, __v, lastCorrelationId,
 * lastCommandSnapshot, payloadFingerprint) are never stored in frontend state.
 */
export interface SpatialAuthoritativeMember {
  roomId: string;
  userId: string;
  position: SpatialPosition;
  direction: RoomDirection;
  posture: SpatialPosture;
  seatId: string | null;
  memberVersion: number;
  lastClientSeq: number;
  updatedAt: string;
  username?: string;
  displayName?: string | null;
  avatarUrl?: string | null;
}

export interface PendingMoveCommand {
  destination: GridCoord;
  clientSeq: number;
  correlationId: string;
  payloadKey: string;
  expectedMemberVersion?: number;
  requestedAt: number;
  retryCount: number;
}

export interface PendingSeatCommand {
  action: 'occupy' | 'vacate';
  seatId: string | null;
  clientSeq: number;
  correlationId: string;
  payloadKey: string;
  expectedMemberVersion?: number;
  requestedAt: number;
  retryCount: number;
}

export interface IssuedCommandRecord {
  payloadKey: string;
  clientSeq: number;
  expectedMemberVersion?: number;
}

export interface SpatialSyncError {
  code: SpatialErrorCode | string;
  message: string;
}

export interface SpatialInteractionNotice {
  kind: 'info' | 'conflict' | 'error';
  code?: string;
  message: string;
  occurredAt: number;
}

/**
 * Ephemeral visual-only interpolation frame for rendering smooth orthogonal avatar walks.
 * Never treated as authoritative committed state.
 */
export interface SpatialVisualAvatarFrame {
  userId: string;
  col: number;
  row: number;
  elevation: number;
  direction: RoomDirection;
  isMoving: boolean;
}

export interface SpatialSceneBinding {
  layoutId: string;
  spatialVersion: number;
  isInitialized: boolean;
  syncStatus: SpatialSyncStatus;
  localUserId: string | null;
  members: SpatialAuthoritativeMember[];
  seats: RoomSeatDto[];
  visualFramesByUserId: ReadonlyMap<string, SpatialVisualAvatarFrame>;
  pendingMoveDestination: GridCoord | null;
  pendingSeatId: string | null;
  pendingSeatAction: 'occupy' | 'vacate' | null;
  interactionNotice: SpatialInteractionNotice | null;
  canInteract: boolean;
  onMoveToTile: (col: number, row: number) => void;
  onOccupySeat: (seatId: string) => void;
  onVacateSeat: (seatId?: string) => void;
  onDismissNotice: () => void;
  onManualResync: () => void;
}

export function sanitizeMemberAvatar(
  raw: RoomMemberSpatialState | RoomSpatialAvatarDto,
  existingProfile?: Pick<
    SpatialAuthoritativeMember,
    'username' | 'displayName' | 'avatarUrl'
  >
): SpatialAuthoritativeMember {
  const maybeAvatar = raw as Partial<RoomSpatialAvatarDto>;
  return {
    roomId: raw.roomId,
    userId: raw.userId,
    position: {
      col: raw.position.col,
      row: raw.position.row,
      elevation: raw.position.elevation ?? 0,
    },
    direction: raw.direction,
    posture: raw.posture,
    seatId: raw.seatId ?? null,
    memberVersion: raw.memberVersion,
    lastClientSeq: raw.lastClientSeq,
    updatedAt: raw.updatedAt,
    username: maybeAvatar.username ?? existingProfile?.username,
    displayName:
      maybeAvatar.displayName !== undefined
        ? maybeAvatar.displayName
        : existingProfile?.displayName ?? null,
    avatarUrl:
      maybeAvatar.avatarUrl !== undefined
        ? maybeAvatar.avatarUrl
        : existingProfile?.avatarUrl ?? null,
  };
}

export function buildMovePayloadKey(destination: GridCoord): string {
  return `move:${destination.col},${destination.row}`;
}

export function buildSeatPayloadKey(
  action: 'occupy' | 'vacate',
  seatId?: string | null
): string {
  return action === 'occupy' ? `occupy:${seatId ?? ''}` : `vacate:${seatId ?? ''}`;
}
