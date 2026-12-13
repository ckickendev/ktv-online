import { create } from 'zustand';
import {
  DEFAULT_ROOM_LAYOUT_ID,
  GridCoord,
  LOUNGE_S1_12X12_LAYOUT,
  RoomSeatDto,
  RoomSpatialSnapshotDto,
  SpatialCommandRejectedEvent,
  SpatialMemberDepartedEvent,
  SpatialMemberMovedEvent,
  SpatialMemberSeatedEvent,
  SpatialMemberStoodEvent,
  SpatialRoomClosedEvent,
  SpatialSyncRequiredEvent,
  getRoomLayout,
} from '@ktv/contracts';
import {
  IssuedCommandRecord,
  PendingMoveCommand,
  PendingSeatCommand,
  SpatialAuthoritativeMember,
  SpatialInteractionNotice,
  SpatialSyncError,
  SpatialSyncStatus,
  buildMovePayloadKey,
  buildSeatPayloadKey,
  sanitizeMemberAvatar,
} from './spatial.types';

let correlationSequenceCounter = 0;

export function createSpatialCorrelationId(prefix = 'sp'): string {
  correlationSequenceCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${correlationSequenceCounter}_${rand}`;
}

function buildDefaultSeatsMap(
  layoutId: string = DEFAULT_ROOM_LAYOUT_ID
): Record<string, RoomSeatDto> {
  const layout = getRoomLayout(layoutId) ?? LOUNGE_S1_12X12_LAYOUT;
  const map: Record<string, RoomSeatDto> = {};
  for (const seat of layout.seats) {
    map[seat.id] = {
      id: seat.id,
      type: seat.type,
      furnitureId: seat.furnitureId,
      position: { ...seat.anchor },
      entryTile: { ...seat.entryTile },
      direction: seat.direction,
      occupiedBy: null,
      enabled: seat.enabled,
    };
  }
  return map;
}

export interface SpatialDeltaApplyOutcome {
  applied: boolean;
  gapDetected: boolean;
  staleEvent: boolean;
}

export type AllocateCommandResult<TCommand> =
  | { ok: true; command: TCommand }
  | { ok: false; error: SpatialSyncError };

export interface SpatialStoreData {
  // 1. Authoritative server room & member state
  roomId: string | null;
  localUserId: string | null;
  layoutId: string;
  spatialVersion: number;
  isInitialized: boolean;
  syncStatus: SpatialSyncStatus;
  lastSnapshotAt: number | null;
  serverClockOffsetMs: number;
  membersByUserId: Record<string, SpatialAuthoritativeMember>;
  seatsById: Record<string, RoomSeatDto>;

  // 2. Local pending command & reconciliation state (never treated as committed position/seat)
  nextClientSeq: number;
  pendingMoveCommand: PendingMoveCommand | null;
  pendingSeatCommand: PendingSeatCommand | null;
  issuedCommandsByCorrelationId: Record<string, IssuedCommandRecord>;
  lastAckCorrelationId: string | null;
  needsSnapshotResync: boolean;
  syncError: SpatialSyncError | null;
  interactionNotice: SpatialInteractionNotice | null;
}

export interface SpatialStoreState extends SpatialStoreData {
  initRoom: (roomId: string, localUserId?: string | null) => void;
  setLocalUserId: (localUserId: string | null) => void;
  enrichMemberProfiles: (
    profiles: ReadonlyArray<{
      userId: string;
      username?: string;
      displayName?: string | null;
      avatarUrl?: string | null;
    }>
  ) => void;
  applySnapshot: (
    snapshot: RoomSpatialSnapshotDto,
    serverTimestamp?: number
  ) => boolean;
  applyMemberMoved: (event: SpatialMemberMovedEvent) => SpatialDeltaApplyOutcome;
  applyMemberSeated: (
    event: SpatialMemberSeatedEvent
  ) => SpatialDeltaApplyOutcome;
  applyMemberStood: (event: SpatialMemberStoodEvent) => SpatialDeltaApplyOutcome;
  applyMemberDeparted: (
    event: SpatialMemberDepartedEvent
  ) => SpatialDeltaApplyOutcome;
  applySyncRequired: (event: SpatialSyncRequiredEvent) => boolean;
  applyRoomClosed: (event?: SpatialRoomClosedEvent) => void;

  allocateMoveCommand: (params: {
    destination: GridCoord;
    correlationId?: string;
    retryPending?: boolean;
  }) => AllocateCommandResult<PendingMoveCommand>;
  allocateSeatCommand: (params: {
    action: 'occupy' | 'vacate';
    seatId?: string | null;
    correlationId?: string;
    retryPending?: boolean;
  }) => AllocateCommandResult<PendingSeatCommand>;
  acknowledgeCommand: (params: {
    correlationId?: string;
    latestLastClientSeq?: number;
  }) => void;
  rejectCommand: (
    rejection: Omit<
      Pick<
        SpatialCommandRejectedEvent,
        | 'code'
        | 'message'
        | 'correlationId'
        | 'latestMemberVersion'
        | 'latestLastClientSeq'
        | 'latestSpatialVersion'
        | 'syncRequired'
      >,
      'code'
    > & { code: SpatialCommandRejectedEvent['code'] | string }
  ) => { shouldResync: boolean };

  setSyncStatus: (status: SpatialSyncStatus) => void;
  markResyncCompleteIfSynced: () => void;
  setSyncError: (error: SpatialSyncError | null) => void;
  setInteractionNotice: (notice: SpatialInteractionNotice | null) => void;
  reset: () => void;
}

export const INITIAL_SPATIAL_STORE_DATA: SpatialStoreData = {
  roomId: null,
  localUserId: null,
  layoutId: DEFAULT_ROOM_LAYOUT_ID,
  spatialVersion: 0,
  isInitialized: false,
  syncStatus: 'idle',
  lastSnapshotAt: null,
  serverClockOffsetMs: 0,
  membersByUserId: {},
  seatsById: buildDefaultSeatsMap(DEFAULT_ROOM_LAYOUT_ID),
  nextClientSeq: 1,
  pendingMoveCommand: null,
  pendingSeatCommand: null,
  issuedCommandsByCorrelationId: {},
  lastAckCorrelationId: null,
  needsSnapshotResync: false,
  syncError: null,
  interactionNotice: null,
};

function clearUserFromSeats(
  seatsById: Record<string, RoomSeatDto>,
  userId: string,
  specificSeatId?: string | null
): Record<string, RoomSeatDto> {
  let mutated = false;
  const nextSeats = { ...seatsById };

  for (const [id, seat] of Object.entries(nextSeats)) {
    if (seat.occupiedBy === userId || (specificSeatId && id === specificSeatId && seat.occupiedBy === userId)) {
      nextSeats[id] = { ...seat, occupiedBy: null };
      mutated = true;
    }
  }

  return mutated ? nextSeats : seatsById;
}

export const useSpatialStore = create<SpatialStoreState>()((set, get) => ({
  ...INITIAL_SPATIAL_STORE_DATA,

  initRoom: (roomId: string, localUserId: string | null = null) => {
    const current = get();
    if (current.roomId === roomId) {
      if (localUserId !== undefined && current.localUserId !== localUserId) {
        const localMember = localUserId
          ? current.membersByUserId[localUserId]
          : undefined;
        set({
          localUserId,
          nextClientSeq: Math.max(
            current.nextClientSeq,
            (localMember?.lastClientSeq ?? 0) + 1
          ),
        });
      }
      return;
    }

    set({
      ...INITIAL_SPATIAL_STORE_DATA,
      roomId,
      localUserId,
      seatsById: buildDefaultSeatsMap(DEFAULT_ROOM_LAYOUT_ID),
      syncStatus: 'loading',
    });
  },

  setLocalUserId: (localUserId: string | null) => {
    const current = get();
    if (current.localUserId === localUserId) return;
    const localMember = localUserId
      ? current.membersByUserId[localUserId]
      : undefined;
    set({
      localUserId,
      nextClientSeq: Math.max(
        1,
        current.nextClientSeq,
        (localMember?.lastClientSeq ?? 0) + 1
      ),
    });
  },

  enrichMemberProfiles: (profiles) => {
    const current = get();
    if (!current.roomId || profiles.length === 0) return;

    let changed = false;
    const nextMembers = { ...current.membersByUserId };

    for (const p of profiles) {
      const existing = nextMembers[p.userId];
      if (!existing) continue;

      const nextUsername = existing.username ?? p.username;
      const nextDisplayName = existing.displayName ?? p.displayName ?? null;
      const nextAvatarUrl = existing.avatarUrl ?? p.avatarUrl ?? null;

      if (
        nextUsername !== existing.username ||
        nextDisplayName !== existing.displayName ||
        nextAvatarUrl !== existing.avatarUrl
      ) {
        nextMembers[p.userId] = {
          ...existing,
          username: nextUsername,
          displayName: nextDisplayName,
          avatarUrl: nextAvatarUrl,
        };
        changed = true;
      }
    }

    if (changed) {
      set({ membersByUserId: nextMembers });
    }
  },

  applySnapshot: (
    snapshot: RoomSpatialSnapshotDto,
    serverTimestamp?: number
  ): boolean => {
    const current = get();
    if (!current.roomId || snapshot.roomId !== current.roomId) {
      return false;
    }

    // Reject stale snapshots strictly older than already accepted spatialVersion
    if (current.isInitialized && snapshot.spatialVersion < current.spatialVersion) {
      return false;
    }

    const now = Date.now();
    const nextOffset =
      typeof serverTimestamp === 'number' && Number.isFinite(serverTimestamp)
        ? serverTimestamp - now
        : current.serverClockOffsetMs;

    const nextMembers: Record<string, SpatialAuthoritativeMember> = {};
    for (const rawAvatar of snapshot.avatars) {
      const existing = current.membersByUserId[rawAvatar.userId];
      nextMembers[rawAvatar.userId] = sanitizeMemberAvatar(rawAvatar, existing);
    }

    const nextSeats = buildDefaultSeatsMap(snapshot.layoutId);
    for (const rawSeat of snapshot.seats) {
      nextSeats[rawSeat.id] = {
        id: rawSeat.id,
        type: rawSeat.type,
        furnitureId: rawSeat.furnitureId,
        position: { ...rawSeat.position },
        entryTile: { ...rawSeat.entryTile },
        direction: rawSeat.direction,
        occupiedBy:
          rawSeat.occupiedBy && nextMembers[rawSeat.occupiedBy]
            ? rawSeat.occupiedBy
            : null,
        enabled: rawSeat.enabled,
      };
    }

    const localMember = current.localUserId
      ? nextMembers[current.localUserId]
      : undefined;

    const reconciledNextSeq = localMember
      ? Math.max(current.nextClientSeq, localMember.lastClientSeq + 1)
      : current.nextClientSeq;

    const nextPendingMove =
      current.pendingMoveCommand &&
      (!localMember ||
        localMember.lastClientSeq < current.pendingMoveCommand.clientSeq)
        ? current.pendingMoveCommand
        : null;

    const nextPendingSeat =
      current.pendingSeatCommand &&
      (!localMember ||
        localMember.lastClientSeq < current.pendingSeatCommand.clientSeq)
        ? current.pendingSeatCommand
        : null;

    set({
      layoutId: snapshot.layoutId,
      spatialVersion: snapshot.spatialVersion,
      isInitialized: true,
      syncStatus: 'synced',
      lastSnapshotAt: now,
      serverClockOffsetMs: nextOffset,
      membersByUserId: nextMembers,
      seatsById: nextSeats,
      nextClientSeq: reconciledNextSeq,
      pendingMoveCommand: nextPendingMove,
      pendingSeatCommand: nextPendingSeat,
      needsSnapshotResync: false,
      syncError: null,
    });

    return true;
  },

  applyMemberMoved: (event: SpatialMemberMovedEvent): SpatialDeltaApplyOutcome => {
    const current = get();
    if (!current.roomId || event.roomId !== current.roomId) {
      return { applied: false, gapDetected: false, staleEvent: false };
    }

    if (current.isInitialized && event.spatialVersion <= current.spatialVersion) {
      return { applied: false, gapDetected: false, staleEvent: true };
    }

    const gapDetected =
      !current.isInitialized || event.spatialVersion > current.spatialVersion + 1;

    if (!current.isInitialized) {
      set({
        needsSnapshotResync: true,
        syncStatus: 'resyncing',
      });
      return { applied: false, gapDetected: true, staleEvent: false };
    }

    const existingMember = current.membersByUserId[event.userId];
    if (existingMember && event.memberVersion <= existingMember.memberVersion) {
      if (gapDetected) {
        set({
          spatialVersion: Math.max(current.spatialVersion, event.spatialVersion),
          needsSnapshotResync: true,
          syncStatus: 'resyncing',
        });
      }
      return { applied: false, gapDetected, staleEvent: true };
    }

    const updatedMember = sanitizeMemberAvatar(event.memberState, existingMember);
    const nextMembers = {
      ...current.membersByUserId,
      [event.userId]: updatedMember,
    };

    const nextSeats = clearUserFromSeats(
      current.seatsById,
      event.userId,
      event.vacatedSeatId
    );

    const isLocalActor = current.localUserId === event.userId;
    const nextSeq = isLocalActor
      ? Math.max(current.nextClientSeq, updatedMember.lastClientSeq + 1)
      : current.nextClientSeq;

    const clearPendingMove =
      isLocalActor &&
      current.pendingMoveCommand &&
      (current.pendingMoveCommand.correlationId === event.correlationId ||
        updatedMember.lastClientSeq >= current.pendingMoveCommand.clientSeq);

    set({
      spatialVersion: event.spatialVersion,
      serverClockOffsetMs: event.serverTimestamp - Date.now(),
      membersByUserId: nextMembers,
      seatsById: nextSeats,
      nextClientSeq: nextSeq,
      pendingMoveCommand: clearPendingMove ? null : current.pendingMoveCommand,
      lastAckCorrelationId:
        isLocalActor && event.correlationId
          ? event.correlationId
          : current.lastAckCorrelationId,
      needsSnapshotResync: current.needsSnapshotResync || gapDetected,
      syncStatus:
        current.needsSnapshotResync || gapDetected ? 'resyncing' : 'synced',
    });

    return { applied: true, gapDetected, staleEvent: false };
  },

  applyMemberSeated: (
    event: SpatialMemberSeatedEvent
  ): SpatialDeltaApplyOutcome => {
    const current = get();
    if (!current.roomId || event.roomId !== current.roomId) {
      return { applied: false, gapDetected: false, staleEvent: false };
    }

    if (current.isInitialized && event.spatialVersion <= current.spatialVersion) {
      return { applied: false, gapDetected: false, staleEvent: true };
    }

    const gapDetected =
      !current.isInitialized || event.spatialVersion > current.spatialVersion + 1;

    if (!current.isInitialized) {
      set({
        needsSnapshotResync: true,
        syncStatus: 'resyncing',
      });
      return { applied: false, gapDetected: true, staleEvent: false };
    }

    const existingMember = current.membersByUserId[event.userId];
    if (existingMember && event.memberVersion <= existingMember.memberVersion) {
      if (gapDetected) {
        set({
          spatialVersion: Math.max(current.spatialVersion, event.spatialVersion),
          needsSnapshotResync: true,
          syncStatus: 'resyncing',
        });
      }
      return { applied: false, gapDetected, staleEvent: true };
    }

    const updatedMember = sanitizeMemberAvatar(event.memberState, existingMember);
    const nextMembers = {
      ...current.membersByUserId,
      [event.userId]: updatedMember,
    };

    const clearedSeats = clearUserFromSeats(
      current.seatsById,
      event.userId,
      event.previousSeatId
    );
    const targetSeat = clearedSeats[event.seatId];
    const nextSeats = targetSeat
      ? {
          ...clearedSeats,
          [event.seatId]: {
            ...targetSeat,
            occupiedBy: event.userId,
          },
        }
      : clearedSeats;

    const isLocalActor = current.localUserId === event.userId;
    const nextSeq = isLocalActor
      ? Math.max(current.nextClientSeq, updatedMember.lastClientSeq + 1)
      : current.nextClientSeq;

    const clearPendingSeat =
      isLocalActor &&
      current.pendingSeatCommand &&
      (current.pendingSeatCommand.correlationId === event.correlationId ||
        updatedMember.lastClientSeq >= current.pendingSeatCommand.clientSeq);

    set({
      spatialVersion: event.spatialVersion,
      serverClockOffsetMs: event.serverTimestamp - Date.now(),
      membersByUserId: nextMembers,
      seatsById: nextSeats,
      nextClientSeq: nextSeq,
      pendingSeatCommand: clearPendingSeat ? null : current.pendingSeatCommand,
      pendingMoveCommand: isLocalActor ? null : current.pendingMoveCommand,
      lastAckCorrelationId:
        isLocalActor && event.correlationId
          ? event.correlationId
          : current.lastAckCorrelationId,
      needsSnapshotResync: current.needsSnapshotResync || gapDetected,
      syncStatus:
        current.needsSnapshotResync || gapDetected ? 'resyncing' : 'synced',
    });

    return { applied: true, gapDetected, staleEvent: false };
  },

  applyMemberStood: (event: SpatialMemberStoodEvent): SpatialDeltaApplyOutcome => {
    const current = get();
    if (!current.roomId || event.roomId !== current.roomId) {
      return { applied: false, gapDetected: false, staleEvent: false };
    }

    if (current.isInitialized && event.spatialVersion <= current.spatialVersion) {
      return { applied: false, gapDetected: false, staleEvent: true };
    }

    const gapDetected =
      !current.isInitialized || event.spatialVersion > current.spatialVersion + 1;

    if (!current.isInitialized) {
      set({
        needsSnapshotResync: true,
        syncStatus: 'resyncing',
      });
      return { applied: false, gapDetected: true, staleEvent: false };
    }

    const existingMember = current.membersByUserId[event.userId];
    if (existingMember && event.memberVersion <= existingMember.memberVersion) {
      if (gapDetected) {
        set({
          spatialVersion: Math.max(current.spatialVersion, event.spatialVersion),
          needsSnapshotResync: true,
          syncStatus: 'resyncing',
        });
      }
      return { applied: false, gapDetected, staleEvent: true };
    }

    const updatedMember = sanitizeMemberAvatar(event.memberState, existingMember);
    const nextMembers = {
      ...current.membersByUserId,
      [event.userId]: updatedMember,
    };

    const nextSeats = clearUserFromSeats(
      current.seatsById,
      event.userId,
      event.previousSeatId
    );

    const isLocalActor = current.localUserId === event.userId;
    const nextSeq = isLocalActor
      ? Math.max(current.nextClientSeq, updatedMember.lastClientSeq + 1)
      : current.nextClientSeq;

    const clearPendingSeat =
      isLocalActor &&
      current.pendingSeatCommand &&
      (current.pendingSeatCommand.correlationId === event.correlationId ||
        updatedMember.lastClientSeq >= current.pendingSeatCommand.clientSeq);

    set({
      spatialVersion: event.spatialVersion,
      serverClockOffsetMs: event.serverTimestamp - Date.now(),
      membersByUserId: nextMembers,
      seatsById: nextSeats,
      nextClientSeq: nextSeq,
      pendingSeatCommand: clearPendingSeat ? null : current.pendingSeatCommand,
      lastAckCorrelationId:
        isLocalActor && event.correlationId
          ? event.correlationId
          : current.lastAckCorrelationId,
      needsSnapshotResync: current.needsSnapshotResync || gapDetected,
      syncStatus:
        current.needsSnapshotResync || gapDetected ? 'resyncing' : 'synced',
    });

    return { applied: true, gapDetected, staleEvent: false };
  },

  applyMemberDeparted: (
    event: SpatialMemberDepartedEvent
  ): SpatialDeltaApplyOutcome => {
    const current = get();
    if (!current.roomId || event.roomId !== current.roomId) {
      return { applied: false, gapDetected: false, staleEvent: false };
    }

    if (current.isInitialized && event.spatialVersion <= current.spatialVersion) {
      return { applied: false, gapDetected: false, staleEvent: true };
    }

    const gapDetected =
      !current.isInitialized || event.spatialVersion > current.spatialVersion + 1;

    const nextMembers = { ...current.membersByUserId };
    delete nextMembers[event.userId];

    const nextSeats = clearUserFromSeats(
      current.seatsById,
      event.userId,
      event.vacatedSeatId
    );
    if (event.vacatedSeatId && nextSeats[event.vacatedSeatId]) {
      nextSeats[event.vacatedSeatId] = {
        ...nextSeats[event.vacatedSeatId]!,
        occupiedBy: null,
      };
    }

    const isLocalDeparted = current.localUserId === event.userId;

    set({
      spatialVersion: Math.max(current.spatialVersion, event.spatialVersion),
      membersByUserId: nextMembers,
      seatsById: nextSeats,
      pendingMoveCommand: isLocalDeparted ? null : current.pendingMoveCommand,
      pendingSeatCommand: isLocalDeparted ? null : current.pendingSeatCommand,
      needsSnapshotResync: current.needsSnapshotResync || gapDetected,
      syncStatus:
        current.needsSnapshotResync || gapDetected ? 'resyncing' : current.syncStatus,
    });

    return { applied: true, gapDetected, staleEvent: false };
  },

  applySyncRequired: (event: SpatialSyncRequiredEvent): boolean => {
    const current = get();
    if (!current.roomId || event.roomId !== current.roomId) {
      return false;
    }

    set({
      needsSnapshotResync: true,
      syncStatus: 'resyncing',
    });
    return true;
  },

  applyRoomClosed: (event?: SpatialRoomClosedEvent) => {
    const current = get();
    if (event && current.roomId && event.roomId !== current.roomId) {
      return;
    }

    set({
      membersByUserId: {},
      seatsById: buildDefaultSeatsMap(current.layoutId),
      pendingMoveCommand: null,
      pendingSeatCommand: null,
      needsSnapshotResync: false,
      syncStatus: 'closed',
    });
  },

  allocateMoveCommand: ({
    destination,
    correlationId,
    retryPending = false,
  }): AllocateCommandResult<PendingMoveCommand> => {
    const current = get();
    const payloadKey = buildMovePayloadKey(destination);
    const localMember = current.localUserId
      ? current.membersByUserId[current.localUserId]
      : undefined;

    // 1. Retry of current pending move command with identical payload reuses correlationId & clientSeq
    if (
      retryPending &&
      current.pendingMoveCommand &&
      current.pendingMoveCommand.payloadKey === payloadKey
    ) {
      const retried: PendingMoveCommand = {
        ...current.pendingMoveCommand,
        retryCount: current.pendingMoveCommand.retryCount + 1,
      };
      set({ pendingMoveCommand: retried, syncError: null });
      return { ok: true, command: retried };
    }

    // 2. Explicit correlationId check: allow retry iff payloadKey matches; reject payload mismatch!
    if (correlationId) {
      const previous = current.issuedCommandsByCorrelationId[correlationId];
      if (previous) {
        if (previous.payloadKey !== payloadKey) {
          const conflictErr: SpatialSyncError = {
            code: 'CORRELATION_ID_CONFLICT',
            message:
              'Cannot reuse an existing correlationId with a different spatial command payload.',
          };
          set({
            syncError: conflictErr,
            interactionNotice: {
              kind: 'error',
              code: conflictErr.code,
              message: conflictErr.message,
              occurredAt: Date.now(),
            },
          });
          return { ok: false, error: conflictErr };
        }

        const reused: PendingMoveCommand = {
          destination: { col: destination.col, row: destination.row },
          clientSeq: previous.clientSeq,
          correlationId,
          payloadKey,
          expectedMemberVersion: previous.expectedMemberVersion,
          requestedAt: Date.now(),
          retryCount: (current.pendingMoveCommand?.retryCount ?? 0) + 1,
        };
        set({ pendingMoveCommand: reused, syncError: null });
        return { ok: true, command: reused };
      }
    }

    // 3. Fresh command: allocate monotonic clientSeq and unique correlationId
    const freshCorrelationId = correlationId || createSpatialCorrelationId('mv');
    const clientSeq = Math.max(
      current.nextClientSeq,
      (localMember?.lastClientSeq ?? 0) + 1
    );
    const expectedMemberVersion = localMember?.memberVersion;

    const command: PendingMoveCommand = {
      destination: { col: destination.col, row: destination.row },
      clientSeq,
      correlationId: freshCorrelationId,
      payloadKey,
      ...(expectedMemberVersion !== undefined ? { expectedMemberVersion } : {}),
      requestedAt: Date.now(),
      retryCount: 0,
    };

    set({
      nextClientSeq: clientSeq + 1,
      pendingMoveCommand: command,
      issuedCommandsByCorrelationId: {
        ...current.issuedCommandsByCorrelationId,
        [freshCorrelationId]: {
          payloadKey,
          clientSeq,
          expectedMemberVersion,
        },
      },
      syncError: null,
    });

    return { ok: true, command };
  },

  allocateSeatCommand: ({
    action,
    seatId = null,
    correlationId,
    retryPending = false,
  }): AllocateCommandResult<PendingSeatCommand> => {
    const current = get();
    const payloadKey = buildSeatPayloadKey(action, seatId);
    const localMember = current.localUserId
      ? current.membersByUserId[current.localUserId]
      : undefined;

    if (
      retryPending &&
      current.pendingSeatCommand &&
      current.pendingSeatCommand.payloadKey === payloadKey
    ) {
      const retried: PendingSeatCommand = {
        ...current.pendingSeatCommand,
        retryCount: current.pendingSeatCommand.retryCount + 1,
      };
      set({ pendingSeatCommand: retried, syncError: null });
      return { ok: true, command: retried };
    }

    if (correlationId) {
      const previous = current.issuedCommandsByCorrelationId[correlationId];
      if (previous) {
        if (previous.payloadKey !== payloadKey) {
          const conflictErr: SpatialSyncError = {
            code: 'CORRELATION_ID_CONFLICT',
            message:
              'Cannot reuse an existing correlationId with a different spatial seat command payload.',
          };
          set({
            syncError: conflictErr,
            interactionNotice: {
              kind: 'error',
              code: conflictErr.code,
              message: conflictErr.message,
              occurredAt: Date.now(),
            },
          });
          return { ok: false, error: conflictErr };
        }

        const reused: PendingSeatCommand = {
          action,
          seatId,
          clientSeq: previous.clientSeq,
          correlationId,
          payloadKey,
          expectedMemberVersion: previous.expectedMemberVersion,
          requestedAt: Date.now(),
          retryCount: (current.pendingSeatCommand?.retryCount ?? 0) + 1,
        };
        set({ pendingSeatCommand: reused, syncError: null });
        return { ok: true, command: reused };
      }
    }

    const freshCorrelationId =
      correlationId ||
      createSpatialCorrelationId(action === 'occupy' ? 'sit' : 'std');
    const clientSeq = Math.max(
      current.nextClientSeq,
      (localMember?.lastClientSeq ?? 0) + 1
    );
    const expectedMemberVersion = localMember?.memberVersion;

    const command: PendingSeatCommand = {
      action,
      seatId,
      clientSeq,
      correlationId: freshCorrelationId,
      payloadKey,
      ...(expectedMemberVersion !== undefined ? { expectedMemberVersion } : {}),
      requestedAt: Date.now(),
      retryCount: 0,
    };

    set({
      nextClientSeq: clientSeq + 1,
      pendingSeatCommand: command,
      issuedCommandsByCorrelationId: {
        ...current.issuedCommandsByCorrelationId,
        [freshCorrelationId]: {
          payloadKey,
          clientSeq,
          expectedMemberVersion,
        },
      },
      syncError: null,
    });

    return { ok: true, command };
  },

  acknowledgeCommand: ({ correlationId, latestLastClientSeq }) => {
    const current = get();
    const clearMove =
      Boolean(correlationId) &&
      current.pendingMoveCommand?.correlationId === correlationId;
    const clearSeat =
      Boolean(correlationId) &&
      current.pendingSeatCommand?.correlationId === correlationId;

    const nextSeq =
      typeof latestLastClientSeq === 'number'
        ? Math.max(current.nextClientSeq, latestLastClientSeq + 1)
        : current.nextClientSeq;

    set({
      pendingMoveCommand: clearMove ? null : current.pendingMoveCommand,
      pendingSeatCommand: clearSeat ? null : current.pendingSeatCommand,
      lastAckCorrelationId: correlationId ?? current.lastAckCorrelationId,
      nextClientSeq: nextSeq,
      syncError: null,
    });
  },

  rejectCommand: (rejection) => {
    const current = get();
    const clearMove =
      !rejection.correlationId ||
      current.pendingMoveCommand?.correlationId === rejection.correlationId;
    const clearSeat =
      !rejection.correlationId ||
      current.pendingSeatCommand?.correlationId === rejection.correlationId;

    const nextSeq =
      typeof rejection.latestLastClientSeq === 'number'
        ? Math.max(current.nextClientSeq, rejection.latestLastClientSeq + 1)
        : current.nextClientSeq;

    const shouldResync = Boolean(
      rejection.syncRequired ||
        rejection.code === 'STALE_CLIENT_SEQUENCE' ||
        rejection.code === 'STALE_MEMBER_VERSION'
    );

    const isSeatConflict = rejection.code === 'SEAT_ALREADY_OCCUPIED';
    const friendlyMessage = isSeatConflict
      ? 'That seat is already occupied by another member.'
      : rejection.code === 'TILE_NOT_WALKABLE' ||
        rejection.code === 'INVALID_DESTINATION'
      ? 'That tile is blocked. Choose an open lounge floor tile.'
      : rejection.code === 'PATH_BLOCKED'
      ? 'No open walking path to that tile.'
      : shouldResync
      ? 'Re-syncing your lounge position with the room…'
      : rejection.message;

    set({
      pendingMoveCommand: clearMove ? null : current.pendingMoveCommand,
      pendingSeatCommand: clearSeat ? null : current.pendingSeatCommand,
      nextClientSeq: nextSeq,
      needsSnapshotResync: current.needsSnapshotResync || shouldResync,
      syncStatus: shouldResync ? 'resyncing' : current.syncStatus,
      syncError: {
        code: rejection.code,
        message: friendlyMessage,
      },
      interactionNotice: {
        kind: isSeatConflict ? 'conflict' : shouldResync ? 'info' : 'error',
        code: rejection.code,
        message: friendlyMessage,
        occurredAt: Date.now(),
      },
    });

    return { shouldResync };
  },

  setSyncStatus: (syncStatus: SpatialSyncStatus) => {
    set({ syncStatus });
  },

  markResyncCompleteIfSynced: () => {
    const current = get();
    if (current.isInitialized && current.syncStatus === 'resyncing') {
      set({ syncStatus: 'synced', needsSnapshotResync: false });
    }
  },

  setSyncError: (syncError: SpatialSyncError | null) => {
    set({ syncError });
  },

  setInteractionNotice: (interactionNotice: SpatialInteractionNotice | null) => {
    set({ interactionNotice });
  },

  reset: () => {
    set({
      ...INITIAL_SPATIAL_STORE_DATA,
      seatsById: buildDefaultSeatsMap(DEFAULT_ROOM_LAYOUT_ID),
    });
  },
}));
