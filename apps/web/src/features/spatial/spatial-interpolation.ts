import {
  RoomDirection,
  RoomSpatialSnapshotDto,
  SpatialMemberMovedEvent,
  SpatialPosition,
} from '@ktv/contracts';
import {
  DEFAULT_TILE_DIMENSIONS,
  ScreenPosition,
  TileDimensions,
} from '@/features/virtual-room/engine/scene-types';
import { worldToScreenSnapped } from '@/features/virtual-room/engine/isometric-projection';
import { SpatialVisualAvatarFrame } from './spatial.types';

export interface ActiveWalkAnimation {
  userId: string;
  memberVersion: number;
  spatialVersion: number;
  waypoints: SpatialPosition[];
  startedAtClientMs: number;
  durationMs: number;
  finalDirection: RoomDirection;
}

export interface SampledWalkPoint extends SpatialVisualAvatarFrame {
  completed: boolean;
}

/**
 * Computes deterministic facing direction for an orthogonal step (from -> to).
 * Matches backend `computeMovementDirection`:
 * - `dRow < 0` -> `'back'`
 * - `dRow > 0` -> `'front'`
 * - `dCol < 0` -> `'left'`
 * - `dCol > 0` -> `'right'`
 */
export function computeStepFacingDirection(
  from: { col: number; row: number },
  to: { col: number; row: number },
  fallback: RoomDirection = 'back'
): RoomDirection {
  const dCol = to.col - from.col;
  const dRow = to.row - from.row;

  if (dCol === 0 && dRow === 0) {
    return fallback;
  }

  if (Math.abs(dRow) >= Math.abs(dCol)) {
    return dRow < 0 ? 'back' : 'front';
  }

  return dCol < 0 ? 'left' : 'right';
}

/**
 * Projects a fractional or integer world coordinate into integer-snapped 2:1 isometric screen pixels.
 */
export function projectSpatialPositionToScreen(
  col: number,
  row: number,
  elevation = 0,
  tileDimensions: TileDimensions = DEFAULT_TILE_DIMENSIONS
): ScreenPosition {
  return worldToScreenSnapped(col, row, elevation, tileDimensions);
}

/**
 * Constructs an `ActiveWalkAnimation` from a committed `SPATIAL_MEMBER_MOVED` event.
 *
 * Delayed-event handling:
 * - Uses `(event.serverTimestamp - event.startedAt)` to determine elapsed server time
 *   independently of client/server wall-clock skew.
 * - If the walk has already completed (`serverElapsedMs >= event.durationMs`) or has empty `path`,
 *   returns `null` so the avatar renders directly at authoritative `event.to`.
 */
export function createWalkAnimationFromMoveEvent(
  event: Pick<
    SpatialMemberMovedEvent,
    | 'userId'
    | 'memberVersion'
    | 'spatialVersion'
    | 'from'
    | 'to'
    | 'path'
    | 'direction'
    | 'startedAt'
    | 'durationMs'
    | 'serverTimestamp'
  >,
  localReceiveNowMs: number = Date.now()
): ActiveWalkAnimation | null {
  if (!event.path || event.path.length === 0 || event.durationMs <= 0) {
    return null;
  }

  const serverElapsedMs = Math.max(0, event.serverTimestamp - event.startedAt);
  if (serverElapsedMs >= event.durationMs) {
    return null;
  }

  const waypoints: SpatialPosition[] = [
    { ...event.from },
    ...event.path.map((step) => ({ ...step })),
  ];

  return {
    userId: event.userId,
    memberVersion: event.memberVersion,
    spatialVersion: event.spatialVersion,
    waypoints,
    startedAtClientMs: localReceiveNowMs - serverElapsedMs,
    durationMs: event.durationMs,
    finalDirection: event.direction,
  };
}

/**
 * Samples an `ActiveWalkAnimation` at `nowMs`.
 *
 * Guarantees:
 * - Strictly traverses orthogonal segments in `waypoints`; if two consecutive waypoints ever
 *   differ on both axes, splits into orthogonal Manhattan sub-legs so diagonal movement never occurs.
 * - Never moves past the final authoritative waypoint (`waypoints[waypoints.length - 1]`).
 * - Zero network or persistence calls per animation frame.
 */
export function sampleWalkAnimation(
  animation: ActiveWalkAnimation,
  nowMs: number
): SampledWalkPoint {
  const count = animation.waypoints.length;
  const destination = animation.waypoints[count - 1]!;

  if (count < 2 || animation.durationMs <= 0) {
    return {
      userId: animation.userId,
      col: destination.col,
      row: destination.row,
      elevation: destination.elevation ?? 0,
      direction: animation.finalDirection,
      isMoving: false,
      completed: true,
    };
  }

  const elapsedMs = Math.max(0, nowMs - animation.startedAtClientMs);
  if (elapsedMs >= animation.durationMs) {
    return {
      userId: animation.userId,
      col: destination.col,
      row: destination.row,
      elevation: destination.elevation ?? 0,
      direction: animation.finalDirection,
      isMoving: false,
      completed: true,
    };
  }

  const stepCount = count - 1;
  const totalProgress = (elapsedMs / animation.durationMs) * stepCount;
  const segIndex = Math.min(stepCount - 1, Math.floor(totalProgress));
  const t = totalProgress - segIndex;

  const start = animation.waypoints[segIndex]!;
  const end = animation.waypoints[segIndex + 1]!;
  const startElev = start.elevation ?? 0;
  const endElev = end.elevation ?? 0;

  let col: number;
  let row: number;
  let direction: RoomDirection;

  // Defensive orthogonal guard: even if malformed waypoints differed in both col and row,
  // traverse col first and row second rather than moving diagonally.
  if (start.col !== end.col && start.row !== end.row) {
    const mid = { col: end.col, row: start.row };
    if (t < 0.5) {
      const subT = t * 2;
      col = start.col + (mid.col - start.col) * subT;
      row = start.row;
      direction = computeStepFacingDirection(start, mid, animation.finalDirection);
    } else {
      const subT = (t - 0.5) * 2;
      col = mid.col;
      row = mid.row + (end.row - mid.row) * subT;
      direction = computeStepFacingDirection(mid, end, animation.finalDirection);
    }
  } else {
    col = start.col + (end.col - start.col) * t;
    row = start.row + (end.row - start.row) * t;
    direction = computeStepFacingDirection(start, end, animation.finalDirection);
  }

  const elevation = startElev + (endElev - startElev) * t;

  return {
    userId: animation.userId,
    col,
    row,
    elevation,
    direction,
    isMoving: true,
    completed: false,
  };
}

/**
 * Per-room visual interpolation tracker.
 *
 * Mid-walk redirection behavior:
 * - Never treats the client's intermediate fractional coordinate as an authoritative tile.
 * - When a newer `SPATIAL_MEMBER_MOVED` arrives (`event.memberVersion > current.memberVersion`),
 *   immediately supersedes the previous animation and interpolates along the server's new
 *   authoritative `[event.from, ...event.path]` using server `startedAt` and `durationMs`.
 * - Stale or duplicate move events (`event.memberVersion <= lastSeenMemberVersion`) are ignored
 *   so avatars never teleport backward.
 */
export class SpatialInterpolationTracker {
  private readonly animations = new Map<string, ActiveWalkAnimation>();
  private readonly lastSeenMemberVersion = new Map<string, number>();

  public startOrRedirectMove(
    event: Pick<
      SpatialMemberMovedEvent,
      | 'userId'
      | 'memberVersion'
      | 'spatialVersion'
      | 'from'
      | 'to'
      | 'path'
      | 'direction'
      | 'startedAt'
      | 'durationMs'
      | 'serverTimestamp'
    >,
    localNowMs: number = Date.now()
  ): boolean {
    const prevVersion = this.lastSeenMemberVersion.get(event.userId) ?? 0;
    if (event.memberVersion <= prevVersion) {
      return false;
    }

    this.lastSeenMemberVersion.set(event.userId, event.memberVersion);

    const anim = createWalkAnimationFromMoveEvent(event, localNowMs);
    if (!anim) {
      this.animations.delete(event.userId);
      return false;
    }

    this.animations.set(event.userId, anim);
    return true;
  }

  public cancelUser(userId: string, memberVersion?: number): void {
    if (typeof memberVersion === 'number') {
      const prev = this.lastSeenMemberVersion.get(userId) ?? 0;
      if (memberVersion > prev) {
        this.lastSeenMemberVersion.set(userId, memberVersion);
      }
    }
    this.animations.delete(userId);
  }

  public removeDepartedUser(userId: string): void {
    this.animations.delete(userId);
    this.lastSeenMemberVersion.delete(userId);
  }

  public reconcileWithSnapshot(snapshot: RoomSpatialSnapshotDto): void {
    const activeIds = new Set<string>();
    for (const avatar of snapshot.avatars) {
      activeIds.add(avatar.userId);
      const prevVer = this.lastSeenMemberVersion.get(avatar.userId) ?? 0;
      if (avatar.memberVersion > prevVer) {
        this.lastSeenMemberVersion.set(avatar.userId, avatar.memberVersion);
      }

      const activeAnim = this.animations.get(avatar.userId);
      if (
        activeAnim &&
        (avatar.posture === 'sitting' ||
          avatar.memberVersion > activeAnim.memberVersion)
      ) {
        this.animations.delete(avatar.userId);
      }
    }

    for (const userId of Array.from(this.animations.keys())) {
      if (!activeIds.has(userId)) {
        this.animations.delete(userId);
      }
    }
    for (const userId of Array.from(this.lastSeenMemberVersion.keys())) {
      if (!activeIds.has(userId)) {
        this.lastSeenMemberVersion.delete(userId);
      }
    }
  }

  public completeAllOnVisibilityHidden(): void {
    this.animations.clear();
  }

  public hasActiveAnimations(): boolean {
    return this.animations.size > 0;
  }

  public sampleAll(nowMs: number = Date.now()): Map<string, SpatialVisualAvatarFrame> {
    const frames = new Map<string, SpatialVisualAvatarFrame>();

    for (const [userId, anim] of Array.from(this.animations.entries())) {
      const sampled = sampleWalkAnimation(anim, nowMs);
      if (sampled.completed) {
        this.animations.delete(userId);
      } else {
        frames.set(userId, {
          userId: sampled.userId,
          col: sampled.col,
          row: sampled.row,
          elevation: sampled.elevation,
          direction: sampled.direction,
          isMoving: true,
        });
      }
    }

    return frames;
  }

  public reset(): void {
    this.animations.clear();
    this.lastSeenMemberVersion.clear();
  }
}
