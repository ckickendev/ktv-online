import {
  GridCoord,
  RoomDirection,
  RoomLayoutDefinition,
  SpatialPosition,
  isTileWalkable,
  isWithinLayoutBounds,
  toTileKey,
} from '@ktv/contracts';
import { SpatialDomainError } from './spatial.errors.js';

/**
 * Maximum number of orthogonal tile steps allowed in a single movement command.
 */
export const MAX_BFS_PATH_STEPS = 32;

/**
 * Duration in milliseconds per orthogonal tile step (~5.55 tiles/sec).
 */
export const STEP_DURATION_MS = 180;

/**
 * Fixed 4-directional neighbor traversal order:
 * 1. back (up-stage, row - 1)
 * 2. right (col + 1)
 * 3. front (down-stage, row + 1)
 * 4. left (col - 1)
 *
 * Diagonal movement and corner-cutting are strictly disallowed.
 */
export const ORTHOGONAL_NEIGHBOR_DELTAS: readonly { dCol: number; dRow: number; dir: RoomDirection }[] =
  Object.freeze([
    { dCol: 0, dRow: -1, dir: 'back' },
    { dCol: 1, dRow: 0, dir: 'right' },
    { dCol: 0, dRow: 1, dir: 'front' },
    { dCol: -1, dRow: 0, dir: 'left' },
  ]);

/**
 * Computes deterministic facing direction from movement displacement.
 *
 * Convention:
 * - `back`: toward smaller row values (`dRow < 0`)
 * - `front`: toward larger row values (`dRow > 0`)
 * - `left`: toward smaller col values (`dCol < 0`)
 * - `right`: toward larger col values (`dCol > 0`)
 *
 * Dominant-axis rule:
 * - Compares `|dRow|` vs `|dCol|`.
 * - Tie-breaker for equal magnitude (`|dRow| === |dCol|`): row axis (`back` / `front`) wins,
 *   orienting avatars naturally along the stage/lounge depth axis.
 * - Zero displacement (`dCol === 0 && dRow === 0`) preserves `fallbackDirection`.
 */
export function computeMovementDirection(
  from: GridCoord,
  to: GridCoord,
  fallbackDirection: RoomDirection = 'back'
): RoomDirection {
  const dCol = to.col - from.col;
  const dRow = to.row - from.row;

  if (dCol === 0 && dRow === 0) {
    return fallbackDirection;
  }

  if (Math.abs(dRow) >= Math.abs(dCol)) {
    return dRow < 0 ? 'back' : 'front';
  }

  return dCol < 0 ? 'left' : 'right';
}

export interface PathfinderOptions {
  maxSteps?: number;
}

export interface ComputedWalkPath {
  from: SpatialPosition;
  to: SpatialPosition;
  path: SpatialPosition[];
  direction: RoomDirection;
  durationMs: number;
}

/**
 * Validates `destination` against layout bounds and walkability rules.
 * Throws:
 * - `INVALID_DESTINATION` (400) if non-integer or outside `[0..cols-1] x [0..rows-1]`.
 * - `TILE_NOT_WALKABLE` (400) if tile is stage-restricted, static obstacle, wall buffer, or seat anchor.
 */
export function validateWalkDestination(
  layout: RoomLayoutDefinition,
  destination: { col: number; row: number }
): void {
  if (
    !destination ||
    typeof destination.col !== 'number' ||
    typeof destination.row !== 'number' ||
    !Number.isFinite(destination.col) ||
    !Number.isFinite(destination.row) ||
    !isWithinLayoutBounds(layout, destination.col, destination.row)
  ) {
    throw new SpatialDomainError(
      'INVALID_DESTINATION',
      400,
      `Destination (${String(destination?.col)}, ${String(destination?.row)}) is outside room grid bounds`
    );
  }

  if (!isTileWalkable(layout, destination.col, destination.row)) {
    throw new SpatialDomainError(
      'TILE_NOT_WALKABLE',
      400,
      `Tile (${destination.col}, ${destination.row}) is not walkable`
    );
  }
}

/**
 * Pure, deterministic 4-directional shortest-path BFS on a canonical `RoomLayoutDefinition`.
 *
 * Rules:
 * - Validates destination bounds (`INVALID_DESTINATION`) and walkability (`TILE_NOT_WALKABLE`).
 * - Validates source walkability (`INVALID_SPATIAL_STATE`).
 * - If `source` equals `destination`, returns an empty `path: []` with `durationMs: 0` and `fallbackDirection`.
 * - Explores 4-directional neighbors in `ORTHOGONAL_NEIGHBOR_DELTAS` order (`back`, `right`, `front`, `left`).
 * - Rejects with `PATH_BLOCKED` if no walkable path exists or shortest path exceeds `maxSteps`.
 */
export function findShortestWalkPath(
  layout: RoomLayoutDefinition,
  source: GridCoord,
  destination: GridCoord,
  fallbackDirection: RoomDirection = 'back',
  options?: PathfinderOptions
): ComputedWalkPath {
  validateWalkDestination(layout, destination);

  if (!isTileWalkable(layout, source.col, source.row)) {
    throw new SpatialDomainError(
      'INVALID_SPATIAL_STATE',
      409,
      `Source tile (${source.col}, ${source.row}) is not a valid walkable floor tile`
    );
  }

  const maxSteps = options?.maxSteps ?? MAX_BFS_PATH_STEPS;
  const fromPos: SpatialPosition = { col: source.col, row: source.row, elevation: 0 };
  const toPos: SpatialPosition = { col: destination.col, row: destination.row, elevation: 0 };

  // Idempotent zero-displacement move when standing at destination
  if (source.col === destination.col && source.row === destination.row) {
    return {
      from: fromPos,
      to: toPos,
      path: [],
      direction: fallbackDirection,
      durationMs: 0,
    };
  }

  const startKey = toTileKey(source.col, source.row);
  const goalKey = toTileKey(destination.col, destination.row);

  const visited = new Set<string>([startKey]);
  const parentByKey = new Map<string, { prevKey: string; coord: GridCoord }>();
  const queue: { col: number; row: number; depth: number }[] = [
    { col: source.col, row: source.row, depth: 0 },
  ];

  let head = 0;
  let found = false;

  while (head < queue.length) {
    const current = queue[head++]!;
    if (current.depth >= maxSteps) {
      continue;
    }

    const currentKey = toTileKey(current.col, current.row);

    for (const delta of ORTHOGONAL_NEIGHBOR_DELTAS) {
      const nextCol = current.col + delta.dCol;
      const nextRow = current.row + delta.dRow;

      if (!isTileWalkable(layout, nextCol, nextRow)) {
        continue;
      }

      const nextKey = toTileKey(nextCol, nextRow);
      if (visited.has(nextKey)) {
        continue;
      }

      visited.add(nextKey);
      parentByKey.set(nextKey, {
        prevKey: currentKey,
        coord: { col: nextCol, row: nextRow },
      });

      if (nextKey === goalKey) {
        found = true;
        break;
      }

      queue.push({ col: nextCol, row: nextRow, depth: current.depth + 1 });
    }

    if (found) {
      break;
    }
  }

  if (!found) {
    throw new SpatialDomainError(
      'PATH_BLOCKED',
      409,
      `No valid walkable path within ${maxSteps} steps from (${source.col}, ${source.row}) to (${destination.col}, ${destination.row})`
    );
  }

  // Reconstruct shortest path from destination back to source (excluding source, including destination)
  const reversedSteps: SpatialPosition[] = [];
  let cursorKey = goalKey;
  while (cursorKey !== startKey) {
    const entry = parentByKey.get(cursorKey);
    if (!entry) {
      throw new SpatialDomainError('PATH_BLOCKED', 409, 'Failed to reconstruct walkable path');
    }
    reversedSteps.push({
      col: entry.coord.col,
      row: entry.coord.row,
      elevation: 0,
    });
    cursorKey = entry.prevKey;
  }

  const path = reversedSteps.reverse();
  const direction = computeMovementDirection(source, destination, fallbackDirection);

  return {
    from: fromPos,
    to: toPos,
    path,
    direction,
    durationMs: path.length * STEP_DURATION_MS,
  };
}
