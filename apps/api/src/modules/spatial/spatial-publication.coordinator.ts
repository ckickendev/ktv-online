import { Server } from 'socket.io';
import {
  SOCKET_EVENTS,
  SpatialMemberDepartedEvent,
  SpatialMemberMovedEvent,
  SpatialMemberSeatedEvent,
  SpatialMemberStoodEvent,
  SpatialSyncRequiredEvent,
} from '@ktv/contracts';
import { getRoomChannel } from '../../realtime/room.events.js';
import { AuthenticatedSocketData } from '../../realtime/socket.auth.js';
import { logger } from '../../utils/logger.js';

export type VersionedSpatialRoomPayload =
  | SpatialMemberMovedEvent
  | SpatialMemberSeatedEvent
  | SpatialMemberStoodEvent
  | SpatialMemberDepartedEvent;

export interface SpatialPublicationOutcome {
  published: boolean;
  suppressedStale: boolean;
  syncRequiredEmitted: boolean;
  publicationFailed: boolean;
  lastPublishedVersion: number;
}

export type SpatialRoomEmitHook = (params: {
  roomId: string;
  channel: string;
  eventName: string;
  payload: VersionedSpatialRoomPayload;
}) => void | Promise<void>;

/**
 * Single-node, per-room serialized Socket.IO publication coordinator for S4.3 spatial events.
 *
 * Guarantees within a single API process:
 * 1. Serializes post-commit Socket.IO emissions per `roomId` via an in-memory promise chain.
 * 2. Enforces monotonic `spatialVersion` progression on the wire: stale events
 *    (`payload.spatialVersion <= lastPublishedVersion`) are suppressed and never regress client state.
 * 3. Detects version gaps (`prevVersion > 0 && payload.spatialVersion > prevVersion + 1`) and emits
 *    `SPATIAL_SYNC_REQUIRED` (`VERSION_GAP_DETECTED`) so clients reconcile skipped mutations via snapshot.
 * 4. Isolates Socket.IO transport/serialization errors after MongoDB commit: never rolls back or throws
 *    into the committed command path, leaves `lastPublishedVersion` unadvanced on failure, and attempts
 *    best-effort `SPATIAL_SYNC_REQUIRED` (`PUBLICATION_FAILURE_RECOVERY`).
 *
 * Limitation: In-memory per-process ordering only (no transactional outbox or cross-node Redis bus in S4.3).
 */
export class SpatialPublicationCoordinator {
  private readonly lastPublishedVersionByRoom = new Map<string, number>();
  private readonly queueByRoom = new Map<string, Promise<void>>();
  private beforeEmitHook: SpatialRoomEmitHook | null = null;

  /**
   * Seeds the room's baseline version when no broadcasts have occurred yet for `roomId`.
   * Never overwrites an already-tracked room version so genuine gaps remain detectable.
   */
  public seedBaselineVersion(roomId: string, spatialVersion: number): void {
    if (!Number.isInteger(spatialVersion) || spatialVersion <= 0) {
      return;
    }
    if (!this.lastPublishedVersionByRoom.has(roomId)) {
      this.lastPublishedVersionByRoom.set(roomId, spatialVersion);
    }
  }

  /**
   * Advances the tracked version when a member's spatial state is newly initialized (`created` or `repaired`)
   * outside a room-wide mutation broadcast (e.g. HTTP `joinRoom`), only if sequential (`prev + 1`) or unset.
   */
  public noteSequentialInitialization(roomId: string, spatialVersion: number): void {
    if (!Number.isInteger(spatialVersion) || spatialVersion <= 0) {
      return;
    }
    const prev = this.lastPublishedVersionByRoom.get(roomId);
    if (prev === undefined || spatialVersion === prev + 1) {
      this.lastPublishedVersionByRoom.set(roomId, spatialVersion);
    }
  }

  public getLastPublishedVersion(roomId: string): number {
    return this.lastPublishedVersionByRoom.get(roomId) ?? 0;
  }

  /**
   * Test hook invoked inside `publishVersionedEvent` before acquiring the serialized emit slot
   * (or during emission) to deterministically test out-of-order handler completion and emit failures.
   */
  public setBeforeEmitHookForTests(hook: SpatialRoomEmitHook | null): void {
    this.beforeEmitHook = hook;
  }

  /**
   * Enqueues and publishes a committed versioned room spatial event in strict per-room order.
   */
  public async publishVersionedEvent(
    io: Server<any, any, any, AuthenticatedSocketData> | null,
    roomId: string,
    eventName: string,
    payload: VersionedSpatialRoomPayload
  ): Promise<SpatialPublicationOutcome> {
    if (!io) {
      return {
        published: false,
        suppressedStale: false,
        syncRequiredEmitted: false,
        publicationFailed: false,
        lastPublishedVersion: this.getLastPublishedVersion(roomId),
      };
    }

    const channel = getRoomChannel(roomId);

    if (this.beforeEmitHook) {
      await this.beforeEmitHook({ roomId, channel, eventName, payload });
    }

    let outcome: SpatialPublicationOutcome = {
      published: false,
      suppressedStale: false,
      syncRequiredEmitted: false,
      publicationFailed: false,
      lastPublishedVersion: this.getLastPublishedVersion(roomId),
    };

    const previousTask = this.queueByRoom.get(roomId) ?? Promise.resolve();

    const currentTask = previousTask
      .catch(() => undefined)
      .then(() => {
        const prevVersion = this.lastPublishedVersionByRoom.get(roomId) ?? 0;

        // 1. Suppress stale / out-of-order lower or duplicate versions
        if (payload.spatialVersion <= prevVersion) {
          logger.debug(
            {
              roomId,
              eventName,
              eventSpatialVersion: payload.spatialVersion,
              lastPublishedVersion: prevVersion,
            },
            'Suppressed stale or already-published spatial event'
          );
          outcome = {
            published: false,
            suppressedStale: true,
            syncRequiredEmitted: false,
            publicationFailed: false,
            lastPublishedVersion: prevVersion,
          };
          return;
        }

        const hasGap = prevVersion > 0 && payload.spatialVersion > prevVersion + 1;

        try {
          io.to(channel).emit(eventName, payload);
          this.lastPublishedVersionByRoom.set(roomId, payload.spatialVersion);

          let syncRequiredEmitted = false;
          if (hasGap) {
            const syncPayload: SpatialSyncRequiredEvent = {
              roomId,
              reason: 'VERSION_GAP_DETECTED',
              expectedSpatialVersion: prevVersion + 1,
              observedSpatialVersion: payload.spatialVersion,
              latestSpatialVersion: payload.spatialVersion,
              serverTimestamp: Date.now(),
            };
            io.to(channel).emit(SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED, syncPayload);
            syncRequiredEmitted = true;
            logger.warn(
              {
                roomId,
                expectedSpatialVersion: prevVersion + 1,
                observedSpatialVersion: payload.spatialVersion,
              },
              'Spatial version gap detected during publication; emitted spatial:sync:required'
            );
          }

          outcome = {
            published: true,
            suppressedStale: false,
            syncRequiredEmitted,
            publicationFailed: false,
            lastPublishedVersion: payload.spatialVersion,
          };
        } catch (err: unknown) {
          logger.error(
            { err, roomId, eventName, spatialVersion: payload.spatialVersion },
            'Post-commit spatial Socket.IO broadcast failed; state remains committed in MongoDB'
          );

          let syncRequiredEmitted = false;
          try {
            const recoveryPayload: SpatialSyncRequiredEvent = {
              roomId,
              reason: 'PUBLICATION_FAILURE_RECOVERY',
              expectedSpatialVersion: prevVersion > 0 ? prevVersion + 1 : undefined,
              observedSpatialVersion: payload.spatialVersion,
              latestSpatialVersion: payload.spatialVersion,
              serverTimestamp: Date.now(),
            };
            io.to(channel).emit(SOCKET_EVENTS.SERVER.SPATIAL_SYNC_REQUIRED, recoveryPayload);
            syncRequiredEmitted = true;
          } catch (recoveryErr: unknown) {
            logger.error(
              { err: recoveryErr, roomId },
              'Best-effort spatial:sync:required emission also failed after broadcast failure'
            );
          }

          outcome = {
            published: false,
            suppressedStale: false,
            syncRequiredEmitted,
            publicationFailed: true,
            lastPublishedVersion: prevVersion,
          };
        }
      })
      .finally(() => {
        if (this.queueByRoom.get(roomId) === currentTask) {
          this.queueByRoom.delete(roomId);
        }
      });

    this.queueByRoom.set(roomId, currentTask);
    await currentTask;
    return outcome;
  }

  public clearRoom(roomId: string): void {
    this.lastPublishedVersionByRoom.delete(roomId);
    this.queueByRoom.delete(roomId);
  }

  public resetAll(): void {
    this.lastPublishedVersionByRoom.clear();
    this.queueByRoom.clear();
    this.beforeEmitHook = null;
  }
}

export const spatialPublicationCoordinator = new SpatialPublicationCoordinator();
