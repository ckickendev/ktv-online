'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GridCoord,
  LOUNGE_S1_12X12_LAYOUT,
  RoomMembershipDto,
  RoomSeatDto,
  getRoomLayout,
  isTileWalkable,
} from '@ktv/contracts';
import { SocketConnectionStatus } from '@/lib/socket/socket-client';
import { spatialApi } from './spatial-api';
import { SpatialInterpolationTracker } from './spatial-interpolation';
import {
  selectAllSeats,
  selectAllSpatialMembers,
  selectAvailableSeats,
  selectLocalMemberSpatialState,
  selectOccupiedSeats,
  selectOtherMembersSpatialState,
  selectPendingLocalCommands,
} from './spatial-selectors';
import { spatialSocketAdapter } from './spatial-socket.adapter';
import { createSpatialCorrelationId, useSpatialStore } from './spatial.store';
import {
  SpatialAuthoritativeMember,
  SpatialInteractionNotice,
  SpatialSceneBinding,
  SpatialSyncStatus,
  SpatialVisualAvatarFrame,
} from './spatial.types';

const EMPTY_VISUAL_FRAMES: ReadonlyMap<string, SpatialVisualAvatarFrame> =
  new Map();

export interface UseRoomSpatialOptions {
  roomId: string | undefined;
  enabled?: boolean;
  currentUserId?: string | null;
  isRoomChannelJoined: boolean;
  connectionStatus: SocketConnectionStatus;
  isMember: boolean;
  members?: RoomMembershipDto[];
}

export interface UseRoomSpatialReturn {
  roomId: string | null;
  layoutId: string;
  spatialVersion: number;
  isInitialized: boolean;
  syncStatus: SpatialSyncStatus;
  localMember: SpatialAuthoritativeMember | null;
  otherMembers: SpatialAuthoritativeMember[];
  allMembers: SpatialAuthoritativeMember[];
  seats: RoomSeatDto[];
  occupiedSeats: RoomSeatDto[];
  availableSeats: RoomSeatDto[];
  visualFramesByUserId: ReadonlyMap<string, SpatialVisualAvatarFrame>;
  pendingMoveDestination: GridCoord | null;
  pendingSeatId: string | null;
  pendingSeatAction: 'occupy' | 'vacate' | null;
  interactionNotice: SpatialInteractionNotice | null;
  canInteract: boolean;
  moveToTile: (
    col: number,
    row: number,
    options?: { correlationId?: string; retryPending?: boolean }
  ) => Promise<boolean>;
  occupySeat: (
    seatId: string,
    options?: { correlationId?: string; retryPending?: boolean }
  ) => Promise<boolean>;
  vacateSeat: (
    seatId?: string,
    options?: { correlationId?: string; retryPending?: boolean }
  ) => Promise<boolean>;
  resyncSpatialState: () => Promise<void>;
  dismissNotice: () => void;
  sceneBinding: SpatialSceneBinding;
}

/**
 * Single-mount room composition controller for S4.4 Spatial Experience.
 *
 * Responsibilities:
 * - Hydrates `useSpatialStore` from initial REST / `room:join` `SPATIAL_STATE_SNAPSHOT`.
 * - Subscribes once to `spatialSocketAdapter` and drives `SpatialInterpolationTracker` via `requestAnimationFrame`
 *   only while walk animations are active.
 * - Coalesces snapshot resyncs on reconnect, `SPATIAL_SYNC_REQUIRED`, version gaps,
 *   `STALE_CLIENT_SEQUENCE` / `STALE_MEMBER_VERSION`, and browser tab visibility restoration.
 * - Keeps spatial state strictly independent from Mic Ownership, Karaoke, and LiveKit voice state.
 */
export function useRoomSpatial({
  roomId,
  enabled = true,
  currentUserId = null,
  isRoomChannelJoined,
  connectionStatus,
  isMember,
  members,
}: UseRoomSpatialOptions): UseRoomSpatialReturn {
  const isActive = Boolean(enabled && roomId && isMember);

  const storeState = useSpatialStore();
  const interpolationRef = useRef<SpatialInterpolationTracker>(
    new SpatialInterpolationTracker()
  );
  const rafIdRef = useRef<number | null>(null);
  const [visualFrames, setVisualFrames] =
    useState<ReadonlyMap<string, SpatialVisualAvatarFrame>>(
      EMPTY_VISUAL_FRAMES
    );

  const roomIdRef = useRef<string | undefined>(roomId);
  roomIdRef.current = roomId;

  const isRoomChannelJoinedRef = useRef<boolean>(isRoomChannelJoined);
  isRoomChannelJoinedRef.current = isRoomChannelJoined;

  const connectionStatusRef = useRef<SocketConnectionStatus>(connectionStatus);
  connectionStatusRef.current = connectionStatus;

  const hasJoinedOnceRef = useRef<boolean>(false);
  const needsReconnectResyncRef = useRef<boolean>(false);
  const isFetchingSnapshotRef = useRef<boolean>(false);
  const queuedSnapshotResyncRef = useRef<boolean>(false);

  const isSocketRoomReady = Boolean(
    isActive && isRoomChannelJoined && connectionStatus === 'connected'
  );

  const stopAnimationLoop = useCallback(() => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const ensureAnimationLoop = useCallback(() => {
    if (rafIdRef.current !== null) return;
    if (typeof requestAnimationFrame !== 'function') return;

    const tick = () => {
      rafIdRef.current = null;
      const tracker = interpolationRef.current;
      const sampled = tracker.sampleAll(Date.now());
      setVisualFrames(sampled.size > 0 ? sampled : EMPTY_VISUAL_FRAMES);

      if (tracker.hasActiveAnimations()) {
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, []);

  // Coalesced authoritative snapshot recovery (prefers Socket.IO when channel is joined, falls back to REST)
  const resyncSpatialState = useCallback(async () => {
    const activeRoomId = roomIdRef.current;
    if (!activeRoomId) return;

    if (isFetchingSnapshotRef.current) {
      queuedSnapshotResyncRef.current = true;
      return;
    }

    isFetchingSnapshotRef.current = true;

    try {
      const canUseSocket =
        isRoomChannelJoinedRef.current &&
        connectionStatusRef.current === 'connected';

      if (canUseSocket) {
        const ack = await spatialSocketAdapter.requestState({
          roomId: activeRoomId,
          correlationId: createSpatialCorrelationId('sync'),
        });
        if (ack.success && ack.data && roomIdRef.current === activeRoomId) {
          useSpatialStore.getState().applySnapshot(ack.data);
          interpolationRef.current.reconcileWithSnapshot(ack.data);
          return;
        }
        if (
          ack.error?.code !== 'SOCKET_NOT_CONNECTED' &&
          ack.error?.code !== 'ACK_TIMEOUT'
        ) {
          useSpatialStore.getState().markResyncCompleteIfSynced();
          return;
        }
      }

      const restSnapshot = await spatialApi.getSpatialSnapshot(activeRoomId);
      if (roomIdRef.current === activeRoomId) {
        useSpatialStore.getState().applySnapshot(restSnapshot);
        interpolationRef.current.reconcileWithSnapshot(restSnapshot);
      }
    } catch {
      useSpatialStore.getState().markResyncCompleteIfSynced();
    } finally {
      isFetchingSnapshotRef.current = false;
      if (queuedSnapshotResyncRef.current && roomIdRef.current === activeRoomId) {
        queuedSnapshotResyncRef.current = false;
        void resyncSpatialState();
      }
    }
  }, []);

  // 1. Initialize & clean up store + interpolation tracker on room/membership lifecycle
  useEffect(() => {
    hasJoinedOnceRef.current = false;
    needsReconnectResyncRef.current = false;
    isFetchingSnapshotRef.current = false;
    queuedSnapshotResyncRef.current = false;

    const tracker = interpolationRef.current;

    if (!isActive || !roomId) {
      stopAnimationLoop();
      tracker.reset();
      setVisualFrames(EMPTY_VISUAL_FRAMES);
      useSpatialStore.getState().reset();
      return;
    }

    useSpatialStore.getState().initRoom(roomId, currentUserId);

    return () => {
      stopAnimationLoop();
      tracker.reset();
      setVisualFrames(EMPTY_VISUAL_FRAMES);
      useSpatialStore.getState().reset();
    };
  }, [isActive, roomId, stopAnimationLoop]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep localUserId synchronized if auth user resolves after initial mount
  useEffect(() => {
    if (!isActive) return;
    useSpatialStore.getState().setLocalUserId(currentUserId ?? null);
  }, [isActive, currentUserId]);

  // Enrich missing username/displayName/avatarUrl on delta-spawned members from room roster
  useEffect(() => {
    if (!isActive || !members || members.length === 0) return;
    const profiles = members.flatMap((m) =>
      m.user
        ? [
            {
              userId: m.user.id,
              username: m.user.username,
              displayName: m.user.displayName ?? null,
              avatarUrl: m.user.avatar ?? null,
            },
          ]
        : []
    );
    if (profiles.length === 0) return;
    useSpatialStore.getState().enrichMemberProfiles(profiles);
  }, [isActive, members, storeState.spatialVersion]);

  // 2. Initial REST hydration (race-safe with room:join SPATIAL_STATE_SNAPSHOT via spatialVersion check)
  useEffect(() => {
    if (!isActive || !roomId) return;

    let cancelled = false;
    const targetRoomId = roomId;

    spatialApi
      .getSpatialSnapshot(targetRoomId)
      .then((snapshot) => {
        if (cancelled || roomIdRef.current !== targetRoomId) return;
        const applied = useSpatialStore.getState().applySnapshot(snapshot);
        if (applied) {
          interpolationRef.current.reconcileWithSnapshot(snapshot);
        }
      })
      .catch((err: unknown) => {
        if (cancelled || roomIdRef.current !== targetRoomId) return;
        const current = useSpatialStore.getState();
        if (!current.isInitialized) {
          current.setSyncStatus('error');
          current.setSyncError({
            code: 'INITIAL_LOAD_FAILED',
            message:
              err instanceof Error
                ? err.message
                : 'Failed to load lounge spatial state.',
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isActive, roomId]);

  // 3. Single-mount Socket.IO subscription
  useEffect(() => {
    if (!isActive || !roomId) return;
    const targetRoomId = roomId;

    const unsubscribe = spatialSocketAdapter.subscribe({
      onSnapshot: (payload) => {
        if (payload.roomId !== targetRoomId) return;
        const applied = useSpatialStore
          .getState()
          .applySnapshot(payload, payload.serverTimestamp);
        if (applied) {
          interpolationRef.current.reconcileWithSnapshot(payload);
          const sampled = interpolationRef.current.sampleAll(Date.now());
          setVisualFrames(sampled.size > 0 ? sampled : EMPTY_VISUAL_FRAMES);
        }
      },

      onMemberMoved: (payload) => {
        if (payload.roomId !== targetRoomId) return;
        const outcome = useSpatialStore.getState().applyMemberMoved(payload);
        if (outcome.applied) {
          const started = interpolationRef.current.startOrRedirectMove(
            payload,
            Date.now()
          );
          if (started) {
            const sampled = interpolationRef.current.sampleAll(Date.now());
            setVisualFrames(sampled.size > 0 ? sampled : EMPTY_VISUAL_FRAMES);
            ensureAnimationLoop();
          } else {
            const sampled = interpolationRef.current.sampleAll(Date.now());
            setVisualFrames(sampled.size > 0 ? sampled : EMPTY_VISUAL_FRAMES);
          }
        }
        if (outcome.gapDetected) {
          void resyncSpatialState();
        }
      },

      onMemberSeated: (payload) => {
        if (payload.roomId !== targetRoomId) return;
        const outcome = useSpatialStore.getState().applyMemberSeated(payload);
        if (outcome.applied) {
          interpolationRef.current.cancelUser(
            payload.userId,
            payload.memberVersion
          );
          const sampled = interpolationRef.current.sampleAll(Date.now());
          setVisualFrames(sampled.size > 0 ? sampled : EMPTY_VISUAL_FRAMES);
        }
        if (outcome.gapDetected) {
          void resyncSpatialState();
        }
      },

      onMemberStood: (payload) => {
        if (payload.roomId !== targetRoomId) return;
        const outcome = useSpatialStore.getState().applyMemberStood(payload);
        if (outcome.applied) {
          interpolationRef.current.cancelUser(
            payload.userId,
            payload.memberVersion
          );
          const sampled = interpolationRef.current.sampleAll(Date.now());
          setVisualFrames(sampled.size > 0 ? sampled : EMPTY_VISUAL_FRAMES);
        }
        if (outcome.gapDetected) {
          void resyncSpatialState();
        }
      },

      onMemberDeparted: (payload) => {
        if (payload.roomId !== targetRoomId) return;
        const outcome = useSpatialStore.getState().applyMemberDeparted(payload);
        if (outcome.applied) {
          interpolationRef.current.removeDepartedUser(payload.userId);
          const sampled = interpolationRef.current.sampleAll(Date.now());
          setVisualFrames(sampled.size > 0 ? sampled : EMPTY_VISUAL_FRAMES);
        }
        if (outcome.gapDetected) {
          void resyncSpatialState();
        }
      },

      onRoomClosed: (payload) => {
        if (payload.roomId !== targetRoomId) return;
        stopAnimationLoop();
        interpolationRef.current.reset();
        setVisualFrames(EMPTY_VISUAL_FRAMES);
        useSpatialStore.getState().applyRoomClosed(payload);
      },

      onSyncRequired: (payload) => {
        if (payload.roomId !== targetRoomId) return;
        const accepted = useSpatialStore.getState().applySyncRequired(payload);
        if (accepted) {
          void resyncSpatialState();
        }
      },

      onCommandRejected: (payload) => {
        if (payload.roomId && payload.roomId !== targetRoomId) return;
        const { shouldResync } = useSpatialStore
          .getState()
          .rejectCommand(payload);
        if (shouldResync) {
          void resyncSpatialState();
        }
      },

      onStatusChange: (status) => {
        const current = useSpatialStore.getState();
        if (
          current.isInitialized &&
          (status === 'reconnecting' || status === 'disconnected')
        ) {
          current.setSyncStatus('reconnecting');
        }
      },
    });

    return unsubscribe;
  }, [isActive, roomId, ensureAnimationLoop, resyncSpatialState, stopAnimationLoop]);

  // 4. Reconnect recovery: request authoritative snapshot once socket rejoins room channel
  useEffect(() => {
    if (!isActive || !roomId) return;

    if (isSocketRoomReady) {
      if (!hasJoinedOnceRef.current) {
        hasJoinedOnceRef.current = true;
      } else if (needsReconnectResyncRef.current) {
        needsReconnectResyncRef.current = false;
        void resyncSpatialState();
      }
    } else if (hasJoinedOnceRef.current) {
      needsReconnectResyncRef.current = true;
    }
  }, [isActive, roomId, isSocketRoomReady, resyncSpatialState]);

  // 5. Browser tab visibility recovery: pause/complete RAF when hidden, resync when visible again
  useEffect(() => {
    if (!isActive || !roomId) return;

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopAnimationLoop();
        interpolationRef.current.completeAllOnVisibilityHidden();
        setVisualFrames(EMPTY_VISUAL_FRAMES);
      } else if (document.visibilityState === 'visible') {
        void resyncSpatialState();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isActive, roomId, resyncSpatialState, stopAnimationLoop]);

  const ensureReadyRoomId = useCallback((): string | null => {
    const activeRoomId = roomIdRef.current;
    if (
      !activeRoomId ||
      !isRoomChannelJoinedRef.current ||
      connectionStatusRef.current !== 'connected'
    ) {
      useSpatialStore.getState().setInteractionNotice({
        kind: 'info',
        code: 'SOCKET_NOT_CONNECTED',
        message: 'Connecting to lounge realtime channel…',
        occurredAt: Date.now(),
      });
      return null;
    }
    return activeRoomId;
  }, []);

  const moveToTile = useCallback(
    async (
      col: number,
      row: number,
      options?: { correlationId?: string; retryPending?: boolean }
    ): Promise<boolean> => {
      const activeRoomId = ensureReadyRoomId();
      if (!activeRoomId) return false;

      const store = useSpatialStore.getState();
      const layout = getRoomLayout(store.layoutId) ?? LOUNGE_S1_12X12_LAYOUT;

      // Client-side UX pre-check for non-walkable stage/furniture/wall tiles (server remains authoritative)
      if (!isTileWalkable(layout, col, row)) {
        store.setInteractionNotice({
          kind: 'info',
          code: 'TILE_NOT_WALKABLE',
          message: 'Choose an open floor tile or click an available sofa seat.',
          occurredAt: Date.now(),
        });
        return false;
      }

      const allocated = store.allocateMoveCommand({
        destination: { col, row },
        correlationId: options?.correlationId,
        retryPending: options?.retryPending,
      });

      if (!allocated.ok) {
        return false;
      }

      const { command } = allocated;
      const ack = await spatialSocketAdapter.move({
        roomId: activeRoomId,
        destination: command.destination,
        clientSeq: command.clientSeq,
        correlationId: command.correlationId,
        ...(command.expectedMemberVersion !== undefined
          ? { expectedMemberVersion: command.expectedMemberVersion }
          : {}),
      });

      if (ack.success && ack.data) {
        useSpatialStore.getState().acknowledgeCommand({
          correlationId: command.correlationId,
          latestLastClientSeq: ack.data.memberState.lastClientSeq,
        });
        return true;
      }

      const code = ack.error?.code ?? 'SPATIAL_COMMAND_FAILED';
      // Bounded recovery: do NOT retry stale sequence/version commands indefinitely; resync snapshot once
      const { shouldResync } = useSpatialStore.getState().rejectCommand({
        code,
        message: ack.error?.message || 'Unable to move to that tile.',
        correlationId: command.correlationId,
        syncRequired:
          code === 'STALE_CLIENT_SEQUENCE' ||
          code === 'STALE_MEMBER_VERSION' ||
          code === 'ACK_TIMEOUT',
      });

      if (shouldResync) {
        void resyncSpatialState();
      }
      return false;
    },
    [ensureReadyRoomId, resyncSpatialState]
  );

  const occupySeat = useCallback(
    async (
      seatId: string,
      options?: { correlationId?: string; retryPending?: boolean }
    ): Promise<boolean> => {
      const activeRoomId = ensureReadyRoomId();
      if (!activeRoomId) return false;

      const store = useSpatialStore.getState();
      const seat = store.seatsById[seatId];

      // If local user already occupies this exact seat, clicking it toggles to stand up
      if (seat && store.localUserId && seat.occupiedBy === store.localUserId) {
        return false;
      }

      const allocated = store.allocateSeatCommand({
        action: 'occupy',
        seatId,
        correlationId: options?.correlationId,
        retryPending: options?.retryPending,
      });

      if (!allocated.ok) {
        return false;
      }

      const { command } = allocated;
      const ack = await spatialSocketAdapter.occupySeat({
        roomId: activeRoomId,
        seatId,
        clientSeq: command.clientSeq,
        correlationId: command.correlationId,
        ...(command.expectedMemberVersion !== undefined
          ? { expectedMemberVersion: command.expectedMemberVersion }
          : {}),
      });

      if (ack.success && ack.data) {
        useSpatialStore.getState().acknowledgeCommand({
          correlationId: command.correlationId,
          latestLastClientSeq: ack.data.memberState.lastClientSeq,
        });
        return true;
      }

      const code = ack.error?.code ?? 'SPATIAL_COMMAND_FAILED';
      const { shouldResync } = useSpatialStore.getState().rejectCommand({
        code,
        message: ack.error?.message || 'Unable to claim seat.',
        correlationId: command.correlationId,
        syncRequired:
          code === 'STALE_CLIENT_SEQUENCE' ||
          code === 'STALE_MEMBER_VERSION' ||
          code === 'ACK_TIMEOUT',
      });

      if (shouldResync) {
        void resyncSpatialState();
      }
      return false;
    },
    [ensureReadyRoomId, resyncSpatialState]
  );

  const vacateSeat = useCallback(
    async (
      seatId?: string,
      options?: { correlationId?: string; retryPending?: boolean }
    ): Promise<boolean> => {
      const activeRoomId = ensureReadyRoomId();
      if (!activeRoomId) return false;

      const store = useSpatialStore.getState();
      const allocated = store.allocateSeatCommand({
        action: 'vacate',
        seatId: seatId ?? null,
        correlationId: options?.correlationId,
        retryPending: options?.retryPending,
      });

      if (!allocated.ok) {
        return false;
      }

      const { command } = allocated;
      const ack = await spatialSocketAdapter.vacateSeat({
        roomId: activeRoomId,
        ...(seatId ? { seatId } : {}),
        clientSeq: command.clientSeq,
        correlationId: command.correlationId,
        ...(command.expectedMemberVersion !== undefined
          ? { expectedMemberVersion: command.expectedMemberVersion }
          : {}),
      });

      if (ack.success && ack.data) {
        useSpatialStore.getState().acknowledgeCommand({
          correlationId: command.correlationId,
          latestLastClientSeq: ack.data.memberState.lastClientSeq,
        });
        return true;
      }

      const code = ack.error?.code ?? 'SPATIAL_COMMAND_FAILED';
      const { shouldResync } = useSpatialStore.getState().rejectCommand({
        code,
        message: ack.error?.message || 'Unable to stand up from seat.',
        correlationId: command.correlationId,
        syncRequired:
          code === 'STALE_CLIENT_SEQUENCE' ||
          code === 'STALE_MEMBER_VERSION' ||
          code === 'ACK_TIMEOUT',
      });

      if (shouldResync) {
        void resyncSpatialState();
      }
      return false;
    },
    [ensureReadyRoomId, resyncSpatialState]
  );

  const dismissNotice = useCallback(() => {
    useSpatialStore.getState().setInteractionNotice(null);
  }, []);

  const localMember = useMemo(
    () => selectLocalMemberSpatialState(storeState, currentUserId),
    [storeState, currentUserId]
  );
  const otherMembers = useMemo(
    () => selectOtherMembersSpatialState(storeState, currentUserId),
    [storeState, currentUserId]
  );
  const allMembers = useMemo(
    () => selectAllSpatialMembers(storeState),
    [storeState]
  );
  const seats = useMemo(() => selectAllSeats(storeState), [storeState]);
  const occupiedSeats = useMemo(
    () => selectOccupiedSeats(storeState),
    [storeState]
  );
  const availableSeats = useMemo(
    () => selectAvailableSeats(storeState),
    [storeState]
  );
  const pendingCommands = useMemo(
    () => selectPendingLocalCommands(storeState),
    [storeState]
  );

  const canInteract = Boolean(
    isSocketRoomReady && storeState.isInitialized && storeState.syncStatus !== 'closed'
  );

  const handleSceneMoveToTile = useCallback(
    (col: number, row: number) => {
      void moveToTile(col, row);
    },
    [moveToTile]
  );

  const handleSceneOccupySeat = useCallback(
    (seatId: string) => {
      void occupySeat(seatId);
    },
    [occupySeat]
  );

  const handleSceneVacateSeat = useCallback(
    (seatId?: string) => {
      void vacateSeat(seatId);
    },
    [vacateSeat]
  );

  const handleManualResync = useCallback(() => {
    void resyncSpatialState();
  }, [resyncSpatialState]);

  const sceneBinding: SpatialSceneBinding = useMemo(
    () => ({
      layoutId: storeState.layoutId,
      spatialVersion: storeState.spatialVersion,
      isInitialized: storeState.isInitialized,
      syncStatus: storeState.syncStatus,
      localUserId: currentUserId ?? null,
      members: allMembers,
      seats,
      visualFramesByUserId: visualFrames,
      pendingMoveDestination: pendingCommands.move?.destination ?? null,
      pendingSeatId: pendingCommands.seat?.seatId ?? null,
      pendingSeatAction: pendingCommands.seat?.action ?? null,
      interactionNotice: storeState.interactionNotice,
      canInteract,
      onMoveToTile: handleSceneMoveToTile,
      onOccupySeat: handleSceneOccupySeat,
      onVacateSeat: handleSceneVacateSeat,
      onDismissNotice: dismissNotice,
      onManualResync: handleManualResync,
    }),
    [
      storeState.layoutId,
      storeState.spatialVersion,
      storeState.isInitialized,
      storeState.syncStatus,
      storeState.interactionNotice,
      currentUserId,
      allMembers,
      seats,
      visualFrames,
      pendingCommands.move,
      pendingCommands.seat,
      canInteract,
      handleSceneMoveToTile,
      handleSceneOccupySeat,
      handleSceneVacateSeat,
      dismissNotice,
      handleManualResync,
    ]
  );

  return {
    roomId: storeState.roomId,
    layoutId: storeState.layoutId,
    spatialVersion: storeState.spatialVersion,
    isInitialized: storeState.isInitialized,
    syncStatus: storeState.syncStatus,
    localMember,
    otherMembers,
    allMembers,
    seats,
    occupiedSeats,
    availableSeats,
    visualFramesByUserId: visualFrames,
    pendingMoveDestination: pendingCommands.move?.destination ?? null,
    pendingSeatId: pendingCommands.seat?.seatId ?? null,
    pendingSeatAction: pendingCommands.seat?.action ?? null,
    interactionNotice: storeState.interactionNotice,
    canInteract,
    moveToTile,
    occupySeat,
    vacateSeat,
    resyncSpatialState,
    dismissNotice,
    sceneBinding,
  };
}
