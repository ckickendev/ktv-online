import { RoomSeatDto } from '@ktv/contracts';
import { SpatialStoreData } from './spatial.store';
import {
  PendingMoveCommand,
  PendingSeatCommand,
  SpatialAuthoritativeMember,
  SpatialSyncStatus,
} from './spatial.types';

export function selectLocalMemberSpatialState(
  state: SpatialStoreData,
  userId?: string | null
): SpatialAuthoritativeMember | null {
  const effectiveUserId = userId !== undefined ? userId : state.localUserId;
  if (!effectiveUserId) {
    return null;
  }
  return state.membersByUserId[effectiveUserId] ?? null;
}

export function selectOtherMembersSpatialState(
  state: SpatialStoreData,
  userId?: string | null
): SpatialAuthoritativeMember[] {
  const effectiveUserId = userId !== undefined ? userId : state.localUserId;
  return Object.values(state.membersByUserId).filter(
    (member) => member.userId !== effectiveUserId
  );
}

export function selectAllSpatialMembers(
  state: SpatialStoreData
): SpatialAuthoritativeMember[] {
  return Object.values(state.membersByUserId);
}

export function selectAllSeats(state: SpatialStoreData): RoomSeatDto[] {
  return Object.values(state.seatsById);
}

export function selectOccupiedSeats(state: SpatialStoreData): RoomSeatDto[] {
  return Object.values(state.seatsById).filter(
    (seat) => seat.enabled && seat.occupiedBy !== null
  );
}

export function selectAvailableSeats(state: SpatialStoreData): RoomSeatDto[] {
  return Object.values(state.seatsById).filter(
    (seat) => seat.enabled && seat.occupiedBy === null
  );
}

export interface PendingLocalCommandsView {
  move: PendingMoveCommand | null;
  seat: PendingSeatCommand | null;
  hasPendingCommand: boolean;
}

export function selectPendingLocalCommands(
  state: SpatialStoreData
): PendingLocalCommandsView {
  return {
    move: state.pendingMoveCommand,
    seat: state.pendingSeatCommand,
    hasPendingCommand: Boolean(
      state.pendingMoveCommand || state.pendingSeatCommand
    ),
  };
}

export function selectSpatialSyncStatus(
  state: SpatialStoreData
): SpatialSyncStatus {
  return state.syncStatus;
}
