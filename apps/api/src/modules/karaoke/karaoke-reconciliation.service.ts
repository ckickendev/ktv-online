import crypto from 'crypto';
import { Types, ClientSession } from 'mongoose';
import { RoomModel } from '../rooms/room.model.js';
import { RoomQueueItemModel, IRoomQueueItemDocument } from './room-queue-item.model.js';
import { RoomPlaybackStateModel, IRoomPlaybackStateDocument } from './room-playback-state.model.js';
import { karaokeService } from './karaoke.service.js';
import { runInTransaction } from '../../database/transaction.js';
import { getSocketServer } from '../../realtime/socket.server.js';
import {
  broadcastKaraokePlaybackUpdated,
  broadcastKaraokeQueueUpdated,
} from '../../realtime/karaoke.events.js';
import { logger } from '../../utils/logger.js';

export interface KaraokeReconcileResult {
  roomId: string;
  roomStatus: string;
  playbackStatus: string;
  playingItemCount: number;
  queuedItemCount: number;
  inconsistenciesDetected: string[];
  reconciled: boolean;
  actionTaken:
    | 'NONE'
    | 'CLOSED_ROOM_PURGED'
    | 'ORPHANED_PLAYBACK_RESET'
    | 'MULTIPLE_PLAYING_DEDUPLICATED'
    | 'ORPHANED_PLAYING_ITEM_CLEARED'
    | 'OVERDUE_PLAYBACK_COMPLETED'
    | 'QUEUE_POSITIONS_REBALANCED'
    | 'EXPIRED_LEASE_CLEARED'
    | 'AMBIGUOUS_QUEUE_FLAGGED'
    | 'AMBIGUOUS_QUEUE_BEST_EFFORT_REBALANCED';
  ambiguityDetected?: boolean;
  operatorInterventionRequired?: boolean;
}

export interface KaraokeReconcileSummary {
  dryRun: boolean;
  totalRoomsChecked: number;
  inconsistentRoomsCount: number;
  details: KaraokeReconcileResult[];
}

export class KaraokeReconciliationService {
  private async loadRoomKaraokeState(roomObjectId: Types.ObjectId): Promise<{
    playbackState: IRoomPlaybackStateDocument | null;
    playingItems: IRoomQueueItemDocument[];
    queuedItems: IRoomQueueItemDocument[];
  }> {
    const [playbackState, playingItems, queuedItems] = await Promise.all([
      RoomPlaybackStateModel.findOne({ roomId: roomObjectId }).exec(),
      RoomQueueItemModel.find({ roomId: roomObjectId, status: 'playing' }).exec(),
      RoomQueueItemModel.find({ roomId: roomObjectId, status: 'queued' })
        .sort({ position: 1, addedAt: 1 })
        .exec(),
    ]);
    return { playbackState, playingItems, queuedItems };
  }

  /**
   * Reconciles cross-collection queue and playback invariants for a single room.
   * Uses CAS updates and version checks to prevent overwriting concurrent mutations.
   */
  public async reconcileRoom(roomId: string, dryRun = false): Promise<KaraokeReconcileResult | null> {
    if (!Types.ObjectId.isValid(roomId)) {
      return null;
    }

    const roomObjectId = new Types.ObjectId(roomId);
    const room = await RoomModel.findById(roomObjectId).exec();

    let { playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId);

    const inconsistencies: string[] = [];
    let actionTaken: KaraokeReconcileResult['actionTaken'] = 'NONE';

    // 0. Orphaned Room State Invariant: Room document no longer exists in DB
    if (!room) {
      const activeQueueCount = playingItems.length + queuedItems.length;
      const isPlaybackActive = Boolean(
        playbackState && (playbackState.status !== 'idle' || playbackState.currentQueueItemId !== null)
      );

      if (!playbackState && activeQueueCount === 0) {
        return null;
      }

      if (activeQueueCount > 0 || isPlaybackActive) {
        inconsistencies.push('ORPHANED_ROOM_HAS_ACTIVE_KARAOKE_STATE');
        actionTaken = 'CLOSED_ROOM_PURGED';

        if (!dryRun) {
          await runInTransaction(async (session: ClientSession | null) => {
            await RoomQueueItemModel.updateMany(
              { roomId: roomObjectId, status: { $in: ['queued', 'playing'] } },
              { $set: { status: 'removed', position: 0, removedAt: new Date() } },
              { session: session || undefined }
            ).exec();

            await RoomPlaybackStateModel.updateOne(
              { roomId: roomObjectId },
              {
                $set: {
                  currentQueueItemId: null,
                  status: 'idle',
                  positionMs: 0,
                  anchorStartedAt: null,
                  pausedAt: null,
                  playbackExpiresAt: null,
                  claimedBy: null,
                  claimedAt: null,
                  leaseExpiresAt: null,
                  leaseToken: null,
                },
                $inc: { playbackVersion: 1, queueVersion: 1 },
              },
              { session: session || undefined }
            ).exec();
          });

          ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
          logger.info({ roomId }, '🛠️ Reconciled orphaned room karaoke state: purged queue and reset playback to idle');
        }
      }

      return {
        roomId,
        roomStatus: 'deleted',
        playbackStatus: playbackState?.status || 'idle',
        playingItemCount: playingItems.length,
        queuedItemCount: queuedItems.length,
        inconsistenciesDetected: inconsistencies,
        reconciled: !dryRun && actionTaken !== 'NONE',
        actionTaken,
      };
    }

    // 1. Closed Room Invariant: zero active queue items, playback idle, no playing items
    if (room.status === 'closed') {
      const activeQueueCount = playingItems.length + queuedItems.length;
      const isPlaybackActive =
        playbackState && (playbackState.status !== 'idle' || playbackState.currentQueueItemId !== null);

      if (activeQueueCount > 0 || isPlaybackActive) {
        inconsistencies.push('CLOSED_ROOM_HAS_ACTIVE_KARAOKE_STATE');
        actionTaken = 'CLOSED_ROOM_PURGED';

        if (!dryRun) {
          const expectedVer = playbackState?.playbackVersion;
          await runInTransaction(async (session: ClientSession | null) => {
            await RoomQueueItemModel.updateMany(
              { roomId: roomObjectId, status: { $in: ['queued', 'playing'] } },
              { $set: { status: 'removed', position: 0, removedAt: new Date() } },
              { session: session || undefined }
            ).exec();

            if (expectedVer !== undefined) {
              await RoomPlaybackStateModel.commitConditionalPlaybackTransition(
                roomId,
                expectedVer,
                {
                  currentQueueItemId: null,
                  status: 'idle',
                  positionMs: 0,
                  anchorStartedAt: null,
                  pausedAt: null,
                  playbackExpiresAt: null,
                },
                { session }
              );
            }

            if (room.currentSongTitle || room.currentSingerName) {
              room.currentSongTitle = null;
              room.currentSingerName = null;
              await room.save({ session: session || undefined });
            }
          });

          ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
          logger.info({ roomId }, '🛠️ Reconciled closed room: purged lingering queue and idle playback');
        }
      }

      return {
        roomId,
        roomStatus: room.status,
        playbackStatus: playbackState?.status || 'idle',
        playingItemCount: playingItems.length,
        queuedItemCount: queuedItems.length,
        inconsistenciesDetected: inconsistencies,
        reconciled: !dryRun && actionTaken !== 'NONE',
        actionTaken,
      };
    }

    // 2. Multiple Playing Items Invariant: at most one playing song per room
    if (playingItems.length > 1) {
      inconsistencies.push('MULTIPLE_PLAYING_ITEMS_DETECTED');

      if (!dryRun) {
        // Keep the item currently referenced by playbackState, or the earliest started item
        const keepId = playbackState?.currentQueueItemId
          ? playbackState.currentQueueItemId.toString()
          : playingItems[0]!._id.toString();

        const duplicateIds = playingItems
          .filter((item) => item._id.toString() !== keepId)
          .map((item) => item._id);

        if (duplicateIds.length > 0) {
          const res = await RoomQueueItemModel.updateMany(
            { roomId: roomObjectId, _id: { $in: duplicateIds }, status: 'playing' },
            { $set: { status: 'skipped', position: 0, completedAt: new Date() } }
          ).exec();

          if (res.modifiedCount > 0) {
            if (actionTaken === 'NONE') {
              actionTaken = 'MULTIPLE_PLAYING_DEDUPLICATED';
            }
            ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
          }

          logger.info(
            { roomId, keepId, duplicateCount: duplicateIds.length, modified: res.modifiedCount },
            '🛠️ Reconciled duplicate playing items in room'
          );
        }
      } else {
        if (actionTaken === 'NONE') {
          actionTaken = 'MULTIPLE_PLAYING_DEDUPLICATED';
        }
      }
    }

    // 3. Queue Playing Item with Idle Playback Invariant
    if (playbackState && playbackState.status === 'idle' && playingItems.length > 0) {
      inconsistencies.push('QUEUE_PLAYING_ITEM_WITH_IDLE_PLAYBACK');

      if (!dryRun) {
        const orphanIds = playingItems.map((item) => item._id);
        const expectedVersion = playbackState.playbackVersion;

        const cleared = await runInTransaction(async (session: ClientSession | null) => {
          // CAS Fence: Verify that playbackState is STILL idle and matches expected version
          const fencedPlayback = await RoomPlaybackStateModel.findOneAndUpdate(
            {
              roomId: roomObjectId,
              playbackVersion: expectedVersion,
              status: 'idle',
            },
            {
              $inc: { queueVersion: 1 },
              $set: { lastTransitionId: crypto.randomUUID() },
            },
            { new: true, session: session || undefined }
          ).exec();

          if (!fencedPlayback) {
            return null;
          }

          const updateResult = await RoomQueueItemModel.updateMany(
            { roomId: roomObjectId, _id: { $in: orphanIds }, status: 'playing' },
            { $set: { status: 'completed', position: 0, completedAt: new Date() } },
            { session: session || undefined }
          ).exec();

          return updateResult.modifiedCount;
        });

        if (cleared !== null) {
          if (actionTaken === 'NONE') {
            actionTaken = 'ORPHANED_PLAYING_ITEM_CLEARED';
          }
          ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
          logger.info(
            { roomId, clearedCount: cleared, orphanIds: orphanIds.map((id) => id.toString()) },
            '🛠️ Reconciled orphaned playing items under CAS fencing for idle playback'
          );
        } else {
          logger.warn(
            { roomId, expectedPlaybackVersion: expectedVersion },
            'Aborting orphaned playing item cleanup: playback state changed concurrently (new track started)'
          );
        }
      } else {
        if (actionTaken === 'NONE') {
          actionTaken = 'ORPHANED_PLAYING_ITEM_CLEARED';
        }
      }
    }

    // 4. Playback Reference Validity Invariant
    if (playbackState && playbackState.currentQueueItemId) {
      const referencedItem = await RoomQueueItemModel.findById(playbackState.currentQueueItemId).exec();

      if (!referencedItem) {
        inconsistencies.push('PLAYBACK_REFERENCES_MISSING_QUEUE_ITEM');
        if (!dryRun) {
          const reset = await RoomPlaybackStateModel.commitConditionalPlaybackTransition(
            roomId,
            playbackState.playbackVersion,
            {
              currentQueueItemId: null,
              status: 'idle',
              positionMs: 0,
              anchorStartedAt: null,
              pausedAt: null,
              playbackExpiresAt: null,
            }
          );
          if (reset) {
            if (actionTaken === 'NONE') {
              actionTaken = 'ORPHANED_PLAYBACK_RESET';
            }
            ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
          }
        } else {
          if (actionTaken === 'NONE') actionTaken = 'ORPHANED_PLAYBACK_RESET';
        }
      } else if (referencedItem.roomId.toString() !== roomId) {
        inconsistencies.push('PLAYBACK_REFERENCES_FOREIGN_ROOM_ITEM');
        if (!dryRun) {
          const reset = await RoomPlaybackStateModel.commitConditionalPlaybackTransition(
            roomId,
            playbackState.playbackVersion,
            {
              currentQueueItemId: null,
              status: 'idle',
              positionMs: 0,
              anchorStartedAt: null,
              pausedAt: null,
              playbackExpiresAt: null,
            }
          );
          if (reset) {
            if (actionTaken === 'NONE') {
              actionTaken = 'ORPHANED_PLAYBACK_RESET';
            }
            ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
          }
        } else {
          if (actionTaken === 'NONE') actionTaken = 'ORPHANED_PLAYBACK_RESET';
        }
      } else if (referencedItem.status !== 'playing') {
        inconsistencies.push('PLAYBACK_REFERENCES_NON_PLAYING_ITEM');
        if (!dryRun) {
          if (playbackState.status === 'idle') {
            const reset = await RoomPlaybackStateModel.commitConditionalPlaybackTransition(
              roomId,
              playbackState.playbackVersion,
              {
                currentQueueItemId: null,
                status: 'idle',
                positionMs: 0,
                anchorStartedAt: null,
                pausedAt: null,
                playbackExpiresAt: null,
              }
            );
            if (reset) {
              if (actionTaken === 'NONE') {
                actionTaken = 'ORPHANED_PLAYBACK_RESET';
              }
              ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
            }
          } else {
            // If playback status was active but item is terminal, advance to next track
            const advanced = await karaokeService.advanceToNextTrack(roomId, {
              expectedPlaybackVersion: playbackState.playbackVersion,
              reason: 'reconciliation',
            });
            if (advanced) {
              if (actionTaken === 'NONE') {
                actionTaken = 'ORPHANED_PLAYBACK_RESET';
              }
              ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
            }
          }
        } else {
          if (actionTaken === 'NONE') actionTaken = 'ORPHANED_PLAYBACK_RESET';
        }
      }
    } else if (playbackState && playbackState.status !== 'idle') {
      // Playback is non-idle (e.g. playing/paused) without any currentQueueItemId
      inconsistencies.push(
        playbackState.status === 'playing' && playingItems.length === 0
          ? 'PLAYBACK_PLAYING_WITHOUT_PLAYING_ITEM'
          : 'PLAYBACK_ACTIVE_WITHOUT_CURRENT_ITEM'
      );
      if (!dryRun) {
        const reset = await RoomPlaybackStateModel.commitConditionalPlaybackTransition(
          roomId,
          playbackState.playbackVersion,
          {
            currentQueueItemId: null,
            status: 'idle',
            positionMs: 0,
            anchorStartedAt: null,
            pausedAt: null,
            playbackExpiresAt: null,
          }
        );
        if (reset) {
          if (actionTaken === 'NONE') {
            actionTaken = 'ORPHANED_PLAYBACK_RESET';
          }
          ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
        }
      } else {
        if (actionTaken === 'NONE') actionTaken = 'ORPHANED_PLAYBACK_RESET';
      }
    }

    // 5. Expired Worker Lease Invariant
    if (
      playbackState &&
      playbackState.leaseExpiresAt &&
      playbackState.leaseExpiresAt <= new Date() &&
      playbackState.leaseToken !== null
    ) {
      inconsistencies.push('EXPIRED_WORKER_LEASE_DETECTED');

      if (!dryRun && playbackState.leaseToken) {
        const expiredLeaseToken = playbackState.leaseToken;
        const released = await RoomPlaybackStateModel.releasePlaybackLease(roomId, expiredLeaseToken);
        if (released) {
          if (actionTaken === 'NONE') {
            actionTaken = 'EXPIRED_LEASE_CLEARED';
          }
          ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
        }
        logger.info({ roomId, expiredLeaseToken, released }, '🛠️ Reconciled expired worker lease');
      } else {
        if (actionTaken === 'NONE') {
          actionTaken = 'EXPIRED_LEASE_CLEARED';
        }
      }
    }

    // 6. Overdue Playback Invariant
    if (
      playbackState &&
      playbackState.status === 'playing' &&
      playbackState.currentQueueItemId
    ) {
      const activeQueueItem = await RoomQueueItemModel.findById(playbackState.currentQueueItemId)
        .populate('songId')
        .exec();

      if (activeQueueItem && activeQueueItem.status === 'playing') {
        const songDoc =
          activeQueueItem.songId && typeof activeQueueItem.songId === 'object' && 'title' in activeQueueItem.songId
            ? (activeQueueItem.songId as any)
            : null;
        const songDurationMs = songDoc?.durationMs || 180000;
        const now = Date.now();
        const elapsed = playbackState.anchorStartedAt
          ? now - playbackState.anchorStartedAt.getTime()
          : 0;
        const derivedMs = playbackState.anchorStartedAt
          ? playbackState.positionMs + Math.max(0, elapsed)
          : playbackState.positionMs;
        const expiresAtOverdue = Boolean(
          playbackState.playbackExpiresAt && playbackState.playbackExpiresAt.getTime() <= now
        );
        const missingTimeAnchor = !playbackState.anchorStartedAt && !playbackState.playbackExpiresAt;
        const missingCatalogSong = !songDoc;

        if (derivedMs >= songDurationMs || expiresAtOverdue || missingTimeAnchor || missingCatalogSong) {
          inconsistencies.push('PLAYBACK_OVERDUE_FOR_NATURAL_COMPLETION');

          if (!dryRun) {
            logger.info(
              { roomId, songDurationMs, derivedMs, expiresAtOverdue, missingCatalogSong },
              '🛠️ Reconciling overdue playback track'
            );
            const adv = await karaokeService.advanceToNextTrack(roomId, {
              expectedPlaybackVersion: playbackState.playbackVersion,
              expectedCurrentQueueItemId: playbackState.currentQueueItemId.toString(),
              reason: 'natural_completion',
            });
            if (adv) {
              if (actionTaken === 'NONE') {
                actionTaken = 'OVERDUE_PLAYBACK_COMPLETED';
              }
              ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));
            }
          } else {
            if (actionTaken === 'NONE') {
              actionTaken = 'OVERDUE_PLAYBACK_COMPLETED';
            }
          }
        }
      }
    }

    // 7. Queue Position Gaps & Ordering Check
    const uniquePositions = new Set(queuedItems.map((i) => i.position));
    const hasDuplicatePositions = uniquePositions.size !== queuedItems.length;
    const hasPositionGap =
      hasDuplicatePositions ||
      queuedItems.some((item, i) => item.position !== i + 1);

    if (hasPositionGap) {
      if (hasDuplicatePositions) {
        // AMBIGUOUS COLLISION: Two or more queued items share the same position.
        // Reconciliation cannot infer the original intended order without durable logs.
        inconsistencies.push('AMBIGUOUS_QUEUE_DUPLICATE_POSITIONS_DETECTED');
        logger.warn(
          {
            roomId,
            totalQueued: queuedItems.length,
            uniquePositionsCount: uniquePositions.size,
            positions: queuedItems.map((item) => ({ id: item._id.toString(), pos: item.position })),
          },
          '⚠️ Ambiguous queue position collision detected; cannot infer host intended order. Normalizing order as best-effort fallback.'
        );

        if (!dryRun) {
          await runInTransaction(async (session: ClientSession | null) => {
            await karaokeService.rebalanceQueuePositions(roomId, session);
            await RoomPlaybackStateModel.findOneAndUpdate(
              { roomId: roomObjectId },
              { $inc: { queueVersion: 1 } },
              { session: session || undefined }
            ).exec();
          });

          ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));

          if (actionTaken === 'NONE') {
            actionTaken = 'AMBIGUOUS_QUEUE_BEST_EFFORT_REBALANCED';
          }
        } else {
          if (actionTaken === 'NONE') {
            actionTaken = 'AMBIGUOUS_QUEUE_FLAGGED';
          }
        }
      } else {
        // DETERMINISTIC GAP: All items have unique, strictly ordered positions (e.g. [1, 3, 5] after removals).
        // Relative order is fully preserved when compacted to contiguous [1, 2, 3].
        inconsistencies.push('QUEUE_POSITIONS_NOT_SEQUENTIAL');

        if (!dryRun) {
          await runInTransaction(async (session: ClientSession | null) => {
            await karaokeService.rebalanceQueuePositions(roomId, session);
            await RoomPlaybackStateModel.findOneAndUpdate(
              { roomId: roomObjectId },
              { $inc: { queueVersion: 1 } },
              { session: session || undefined }
            ).exec();
          });

          ({ playbackState, playingItems, queuedItems } = await this.loadRoomKaraokeState(roomObjectId));

          if (actionTaken === 'NONE') {
            actionTaken = 'QUEUE_POSITIONS_REBALANCED';
          }
        } else {
          if (actionTaken === 'NONE') {
            actionTaken = 'QUEUE_POSITIONS_REBALANCED';
          }
        }
      }
    }

    // 8. Realtime Publication of Committed Reconciled State
    if (!dryRun && actionTaken !== 'NONE') {
      try {
        const io = getSocketServer();
        if (io) {
          const reconciledPlayback = await karaokeService.getPlaybackSnapshot(roomId);
          const reconciledQueue = await karaokeService.getQueueSnapshot(roomId);
          try {
            broadcastKaraokePlaybackUpdated(io, roomId, reconciledPlayback);
          } catch (pubErr) {
            logger.warn({ err: pubErr, roomId }, 'Could not broadcast reconciled playback state to socket channel');
          }
          try {
            broadcastKaraokeQueueUpdated(io, roomId, reconciledQueue, 'status_changed');
          } catch (pubErr) {
            logger.warn({ err: pubErr, roomId }, 'Could not broadcast reconciled queue state to socket channel');
          }
        }
      } catch (err) {
        logger.warn({ err, roomId }, 'Could not broadcast reconciled state to socket channel');
      }
    }

    const isAmbiguous = inconsistencies.includes('AMBIGUOUS_QUEUE_DUPLICATE_POSITIONS_DETECTED');

    return {
      roomId,
      roomStatus: room.status,
      playbackStatus: playbackState?.status || 'idle',
      playingItemCount: playingItems.length,
      queuedItemCount: queuedItems.length,
      inconsistenciesDetected: inconsistencies,
      reconciled: !dryRun && actionTaken !== 'NONE' && !isAmbiguous,
      actionTaken,
      ambiguityDetected: isAmbiguous,
      operatorInterventionRequired: isAmbiguous,
    };
  }

  /**
   * Scans all rooms with active queue items or active playback and repairs inconsistencies.
   * Also cleans up any expired leases across the database.
   */
  public async reconcileAllActiveRooms(dryRun = false): Promise<KaraokeReconcileSummary> {
    if (!dryRun) {
      // First clean up any expired leases database-wide
      await RoomPlaybackStateModel.releaseExpiredLeases();
    }

    // Find all rooms with playback not idle OR with active items
    const [activePlaybackRooms, activeQueueRooms] = await Promise.all([
      RoomPlaybackStateModel.find({ status: { $ne: 'idle' } }).select('roomId').exec(),
      RoomQueueItemModel.distinct('roomId', { status: { $in: ['queued', 'playing'] } }).exec(),
    ]);

    const roomIdsSet = new Set<string>();
    activePlaybackRooms.forEach((p) => {
      if (p.roomId) {
        roomIdsSet.add(p.roomId.toString());
      }
    });
    activeQueueRooms.forEach((r) => {
      if (r) {
        roomIdsSet.add(r.toString());
      }
    });

    const roomIds = Array.from(roomIdsSet);
    const details: KaraokeReconcileResult[] = [];
    let inconsistentCount = 0;

    // Bounded single-pass sweep over the distinct room snapshot with per-room error isolation
    for (let i = 0; i < roomIds.length; i++) {
      const roomId = roomIds[i]!;
      try {
        const result = await this.reconcileRoom(roomId, dryRun);
        if (result) {
          details.push(result);
          if (result.inconsistenciesDetected.length > 0) {
            inconsistentCount++;
          }
        }
      } catch (err) {
        logger.error({ err, roomId }, 'Error reconciling room karaoke state');
      }
    }

    logger.info(
      { totalChecked: roomIds.length, inconsistentCount, dryRun },
      'Karaoke reconciliation cycle completed'
    );

    return {
      dryRun,
      totalRoomsChecked: roomIds.length,
      inconsistentRoomsCount: inconsistentCount,
      details,
    };
  }
}

export const karaokeReconciliationService = new KaraokeReconciliationService();
