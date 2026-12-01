import { z } from 'zod';

export const SpatialPositionSchema = z.object({
  col: z.number().int(),
  row: z.number().int(),
  elevation: z.number().default(0),
});
export type SpatialPosition = z.infer<typeof SpatialPositionSchema>;

export const GridCoordSchema = z.object({
  col: z.number().int(),
  row: z.number().int(),
});
export type GridCoord = z.infer<typeof GridCoordSchema>;

export const RoomSeatTypeSchema = z.enum(['sofa', 'vip', 'stage']);
export type RoomSeatType = z.infer<typeof RoomSeatTypeSchema>;

export const RoomDirectionSchema = z.enum(['front', 'left', 'right', 'back']);
export type RoomDirection = z.infer<typeof RoomDirectionSchema>;

export interface StaticObstacleFootprint {
  id: string;
  kind: 'wall_buffer' | 'stage_restricted' | 'furniture';
  originCol: number;
  originRow: number;
  widthCols: number;
  depthRows: number;
  elevation: number;
}

export interface RoomSeatDefinition {
  id: string;
  type: RoomSeatType;
  furnitureId: string;
  anchor: SpatialPosition;
  entryTile: SpatialPosition;
  direction: RoomDirection;
  enabled: boolean;
}

export interface RoomLayoutDefinition {
  id: string;
  name: string;
  cols: number;
  rows: number;
  tileDimensions: {
    width: number;
    height: number;
  };
  stageArea: {
    originCol: number;
    originRow: number;
    widthCols: number;
    depthRows: number;
    elevation: number;
    officialSingerSpot: SpatialPosition;
    micStandSpot: SpatialPosition;
  };
  obstacles: readonly StaticObstacleFootprint[];
  seats: readonly RoomSeatDefinition[];
  spawnZone: {
    minCol: number;
    maxCol: number;
    minRow: number;
    maxRow: number;
  };
  spawnTiles: readonly SpatialPosition[];
  blockedTileKeys: ReadonlySet<string>;
  walkableTiles: readonly GridCoord[];
}

export const DEFAULT_ROOM_LAYOUT_ID = 'lounge_s1_12x12' as const;

export function toTileKey(col: number, row: number): string {
  return `${col},${row}`;
}

export function isWithinLayoutBounds(
  layout: Pick<RoomLayoutDefinition, 'cols' | 'rows'>,
  col: number,
  row: number
): boolean {
  return (
    Number.isInteger(col) &&
    Number.isInteger(row) &&
    col >= 0 &&
    col < layout.cols &&
    row >= 0 &&
    row < layout.rows
  );
}

export function isStageRestrictedTile(
  layout: Pick<RoomLayoutDefinition, 'stageArea'>,
  col: number,
  row: number
): boolean {
  const { originCol, originRow, widthCols, depthRows } = layout.stageArea;
  return (
    col >= originCol &&
    col < originCol + widthCols &&
    row >= originRow &&
    row < originRow + depthRows
  );
}

export function isSeatAnchorTile(
  layout: Pick<RoomLayoutDefinition, 'seats'>,
  col: number,
  row: number
): boolean {
  return layout.seats.some((s) => s.anchor.col === col && s.anchor.row === row);
}

export function isTileWalkable(
  layout: Pick<RoomLayoutDefinition, 'cols' | 'rows' | 'blockedTileKeys'>,
  col: number,
  row: number
): boolean {
  if (!isWithinLayoutBounds(layout, col, row)) {
    return false;
  }
  return !layout.blockedTileKeys.has(toTileKey(col, row));
}

export function getSeatDefinition(
  layout: Pick<RoomLayoutDefinition, 'seats'>,
  seatId: string
): RoomSeatDefinition | undefined {
  return layout.seats.find((s) => s.id === seatId && s.enabled);
}

/**
 * Deterministic FNV-1a 32-bit hash for concurrency-safe spawn tile selection.
 * Two concurrent initializations for the same (roomId, userId) always select the exact same tile,
 * and different members spread deterministically across walkable spawn candidates.
 */
export function hashSpatialSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function selectDeterministicSpawn(
  layout: Pick<RoomLayoutDefinition, 'spawnTiles'>,
  roomId: string,
  userId: string
): { position: SpatialPosition; direction: RoomDirection } {
  if (layout.spawnTiles.length === 0) {
    throw new Error('Room layout defines zero walkable spawn tiles');
  }
  const idx = hashSpatialSeed(`${roomId}:${userId}`) % layout.spawnTiles.length;
  const tile = layout.spawnTiles[idx]!;
  return {
    position: {
      col: tile.col,
      row: tile.row,
      elevation: tile.elevation,
    },
    direction: 'back',
  };
}

function buildLayoutDefinition(config: {
  id: string;
  name: string;
  cols: number;
  rows: number;
  tileDimensions: { width: number; height: number };
  stageArea: RoomLayoutDefinition['stageArea'];
  obstacles: readonly StaticObstacleFootprint[];
  seats: readonly RoomSeatDefinition[];
  spawnZone: RoomLayoutDefinition['spawnZone'];
}): RoomLayoutDefinition {
  const blocked = new Set<string>();

  // 1. Mark stage area non-walkable for general avatar movement
  for (
    let c = config.stageArea.originCol;
    c < config.stageArea.originCol + config.stageArea.widthCols;
    c++
  ) {
    for (
      let r = config.stageArea.originRow;
      r < config.stageArea.originRow + config.stageArea.depthRows;
      r++
    ) {
      blocked.add(toTileKey(c, r));
    }
  }

  // 2. Mark all static obstacle footprints blocked
  for (const obs of config.obstacles) {
    for (let c = obs.originCol; c < obs.originCol + obs.widthCols; c++) {
      for (let r = obs.originRow; r < obs.originRow + obs.depthRows; r++) {
        blocked.add(toTileKey(c, r));
      }
    }
  }

  // 3. Mark all seat anchors non-walkable
  for (const seat of config.seats) {
    blocked.add(toTileKey(seat.anchor.col, seat.anchor.row));
  }

  const walkableTiles: GridCoord[] = [];
  for (let row = 0; row < config.rows; row++) {
    for (let col = 0; col < config.cols; col++) {
      if (!blocked.has(toTileKey(col, row))) {
        walkableTiles.push(Object.freeze({ col, row }));
      }
    }
  }

  const spawnTiles: SpatialPosition[] = [];
  for (let row = config.spawnZone.minRow; row <= config.spawnZone.maxRow; row++) {
    for (let col = config.spawnZone.minCol; col <= config.spawnZone.maxCol; col++) {
      if (
        col >= 0 &&
        col < config.cols &&
        row >= 0 &&
        row < config.rows &&
        !blocked.has(toTileKey(col, row))
      ) {
        spawnTiles.push(Object.freeze({ col, row, elevation: 0 }));
      }
    }
  }

  return Object.freeze({
    id: config.id,
    name: config.name,
    cols: config.cols,
    rows: config.rows,
    tileDimensions: Object.freeze({ ...config.tileDimensions }),
    stageArea: Object.freeze({
      ...config.stageArea,
      officialSingerSpot: Object.freeze({ ...config.stageArea.officialSingerSpot }),
      micStandSpot: Object.freeze({ ...config.stageArea.micStandSpot }),
    }),
    obstacles: Object.freeze(config.obstacles.map((o) => Object.freeze({ ...o }))),
    seats: Object.freeze(
      config.seats.map((s) =>
        Object.freeze({
          ...s,
          anchor: Object.freeze({ ...s.anchor }),
          entryTile: Object.freeze({ ...s.entryTile }),
        })
      )
    ),
    spawnZone: Object.freeze({ ...config.spawnZone }),
    spawnTiles: Object.freeze(spawnTiles),
    blockedTileKeys: blocked,
    walkableTiles: Object.freeze(walkableTiles),
  });
}

export const LOUNGE_S1_12X12_LAYOUT: RoomLayoutDefinition = buildLayoutDefinition({
  id: DEFAULT_ROOM_LAYOUT_ID,
  name: 'S1 Neon Karaoke Lounge (12x12)',
  cols: 12,
  rows: 12,
  tileDimensions: { width: 64, height: 32 },
  stageArea: {
    originCol: 4,
    originRow: 1,
    widthCols: 4,
    depthRows: 3,
    elevation: 14,
    officialSingerSpot: { col: 6, row: 2, elevation: 14 },
    micStandSpot: { col: 5, row: 2, elevation: 14 },
  },
  obstacles: [
    // Back-wall clearance along top-right wall (row 0, col 0..11) and top-left acoustic wall (col 0, row 1..3)
    {
      id: 'wall_clearance_back_top',
      kind: 'wall_buffer',
      originCol: 0,
      originRow: 0,
      widthCols: 12,
      depthRows: 1,
      elevation: 0,
    },
    {
      id: 'wall_clearance_back_left',
      kind: 'wall_buffer',
      originCol: 0,
      originRow: 1,
      widthCols: 1,
      depthRows: 3,
      elevation: 0,
    },
    // Stage left & right speakers
    {
      id: 'speaker_left',
      kind: 'furniture',
      originCol: 3,
      originRow: 1,
      widthCols: 1,
      depthRows: 1,
      elevation: 0,
    },
    {
      id: 'speaker_right',
      kind: 'furniture',
      originCol: 8,
      originRow: 1,
      widthCols: 1,
      depthRows: 1,
      elevation: 0,
    },
    // Glass coffee table in front of main sofa: (5,6) and (6,6)
    {
      id: 'coffee_table_1',
      kind: 'furniture',
      originCol: 5,
      originRow: 6,
      widthCols: 2,
      depthRows: 1,
      elevation: 0,
    },
    // Main velvet sofa footprint: (4,7), (5,7), (6,7)
    {
      id: 'sofa_main_1',
      kind: 'furniture',
      originCol: 4,
      originRow: 7,
      widthCols: 3,
      depthRows: 1,
      elevation: 0,
    },
    // VIP corner sofa footprint: (8,8), (9,8), (8,9), (9,9)
    {
      id: 'sofa_vip_1',
      kind: 'furniture',
      originCol: 8,
      originRow: 8,
      widthCols: 2,
      depthRows: 2,
      elevation: 0,
    },
  ],
  seats: [
    {
      id: 'seat_sofa_main_1',
      type: 'sofa',
      furnitureId: 'sofa_main_1',
      anchor: { col: 4, row: 7, elevation: 6 },
      entryTile: { col: 4, row: 8, elevation: 0 },
      direction: 'back',
      enabled: true,
    },
    {
      id: 'seat_sofa_main_2',
      type: 'sofa',
      furnitureId: 'sofa_main_1',
      anchor: { col: 5, row: 7, elevation: 6 },
      entryTile: { col: 5, row: 8, elevation: 0 },
      direction: 'back',
      enabled: true,
    },
    {
      id: 'seat_sofa_main_3',
      type: 'sofa',
      furnitureId: 'sofa_main_1',
      anchor: { col: 6, row: 7, elevation: 6 },
      entryTile: { col: 6, row: 8, elevation: 0 },
      direction: 'back',
      enabled: true,
    },
    {
      id: 'seat_vip_1',
      type: 'vip',
      furnitureId: 'sofa_vip_1',
      anchor: { col: 8, row: 8, elevation: 6 },
      entryTile: { col: 7, row: 8, elevation: 0 },
      direction: 'left',
      enabled: true,
    },
    {
      id: 'seat_vip_2',
      type: 'vip',
      furnitureId: 'sofa_vip_1',
      anchor: { col: 9, row: 8, elevation: 6 },
      entryTile: { col: 9, row: 7, elevation: 0 },
      direction: 'left',
      enabled: true,
    },
    {
      id: 'seat_vip_3',
      type: 'vip',
      furnitureId: 'sofa_vip_1',
      anchor: { col: 8, row: 9, elevation: 6 },
      entryTile: { col: 7, row: 9, elevation: 0 },
      direction: 'left',
      enabled: true,
    },
    {
      id: 'seat_vip_4',
      type: 'vip',
      furnitureId: 'sofa_vip_1',
      anchor: { col: 9, row: 9, elevation: 6 },
      entryTile: { col: 9, row: 10, elevation: 0 },
      direction: 'left',
      enabled: true,
    },
  ],
  spawnZone: {
    minCol: 2,
    maxCol: 7,
    minRow: 9,
    maxRow: 11,
  },
});

export const ROOM_LAYOUTS: Readonly<Record<string, RoomLayoutDefinition>> = Object.freeze({
  [DEFAULT_ROOM_LAYOUT_ID]: LOUNGE_S1_12X12_LAYOUT,
});

export function getRoomLayout(layoutId: string = DEFAULT_ROOM_LAYOUT_ID): RoomLayoutDefinition | undefined {
  return ROOM_LAYOUTS[layoutId];
}

export { buildLayoutDefinition };
