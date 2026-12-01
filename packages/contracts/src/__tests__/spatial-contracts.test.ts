import { describe, it, expect } from 'vitest';
import {
  DEFAULT_ROOM_LAYOUT_ID,
  LOUNGE_S1_12X12_LAYOUT,
  RoomMemberSpatialStateSchema,
  RoomSpatialSnapshotDtoSchema,
  RoomSpatialStateSchema,
  SpatialErrorCodeSchema,
  SpatialMoveCommandInputSchema,
  SpatialMoveResultDtoSchema,
  getRoomLayout,
  getSeatDefinition,
  isSeatAnchorTile,
  isStageRestrictedTile,
  isTileWalkable,
  isWithinLayoutBounds,
  selectDeterministicSpawn,
} from '../index.js';

describe('S4.2 Canonical Room Layout & Spatial Contracts', () => {
  it('validates lounge_s1_12x12 dimensions, tile dimensions, and registry lookup', () => {
    const layout = getRoomLayout(DEFAULT_ROOM_LAYOUT_ID);
    expect(layout).toBeDefined();
    expect(layout!.cols).toBe(12);
    expect(layout!.rows).toBe(12);
    expect(layout!.tileDimensions).toEqual({ width: 64, height: 32 });
    expect(isWithinLayoutBounds(layout!, 0, 0)).toBe(true);
    expect(isWithinLayoutBounds(layout!, 11, 11)).toBe(true);
    expect(isWithinLayoutBounds(layout!, -1, 0)).toBe(false);
    expect(isWithinLayoutBounds(layout!, 12, 5)).toBe(false);
    expect(isWithinLayoutBounds(layout!, 3.5, 4)).toBe(false);
  });

  it('blocks stage restricted area, speakers, back-wall clearance, coffee table, and sofa footprints', () => {
    const layout = LOUNGE_S1_12X12_LAYOUT;

    // Stage restricted area: col 4..7, row 1..3
    for (let c = 4; c <= 7; c++) {
      for (let r = 1; r <= 3; r++) {
        expect(isStageRestrictedTile(layout, c, r)).toBe(true);
        expect(isTileWalkable(layout, c, r)).toBe(false);
      }
    }

    // Back-wall clearance: row 0 (col 0..11) and col 0 (row 1..3)
    for (let c = 0; c < 12; c++) {
      expect(isTileWalkable(layout, c, 0)).toBe(false);
    }
    for (let r = 1; r <= 3; r++) {
      expect(isTileWalkable(layout, 0, r)).toBe(false);
    }

    // Speakers & coffee table
    expect(isTileWalkable(layout, 3, 1)).toBe(false);
    expect(isTileWalkable(layout, 8, 1)).toBe(false);
    expect(isTileWalkable(layout, 5, 6)).toBe(false);
    expect(isTileWalkable(layout, 6, 6)).toBe(false);

    // Walkable lounge floor samples
    expect(isTileWalkable(layout, 4, 5)).toBe(true);
    expect(isTileWalkable(layout, 4, 8)).toBe(true);
    expect(isTileWalkable(layout, 5, 10)).toBe(true);
  });

  it('validates all 7 seat anchors are non-walkable and all seat entry tiles are walkable adjacent floor tiles', () => {
    const layout = LOUNGE_S1_12X12_LAYOUT;
    const expectedSeatIds = [
      'seat_sofa_main_1',
      'seat_sofa_main_2',
      'seat_sofa_main_3',
      'seat_vip_1',
      'seat_vip_2',
      'seat_vip_3',
      'seat_vip_4',
    ];
    expect(layout.seats.map((s) => s.id)).toEqual(expectedSeatIds);

    for (const seat of layout.seats) {
      expect(getSeatDefinition(layout, seat.id)).toEqual(seat);
      expect(seat.anchor.elevation).toBe(6);
      expect(isSeatAnchorTile(layout, seat.anchor.col, seat.anchor.row)).toBe(true);
      expect(isTileWalkable(layout, seat.anchor.col, seat.anchor.row)).toBe(false);

      // Entry tile must be valid walkable floor tile at elevation 0 adjacent to seat anchor
      expect(seat.entryTile.elevation).toBe(0);
      expect(isTileWalkable(layout, seat.entryTile.col, seat.entryTile.row)).toBe(true);
      const manhattan =
        Math.abs(seat.anchor.col - seat.entryTile.col) +
        Math.abs(seat.anchor.row - seat.entryTile.row);
      expect(manhattan).toBe(1);
    }
  });

  it('produces deterministic, walkable spawn positions inside col 2..7, row 9..11', () => {
    const layout = LOUNGE_S1_12X12_LAYOUT;
    expect(layout.spawnTiles.length).toBe(18);

    for (const tile of layout.spawnTiles) {
      expect(tile.col).toBeGreaterThanOrEqual(2);
      expect(tile.col).toBeLessThanOrEqual(7);
      expect(tile.row).toBeGreaterThanOrEqual(9);
      expect(tile.row).toBeLessThanOrEqual(11);
      expect(tile.elevation).toBe(0);
      expect(isTileWalkable(layout, tile.col, tile.row)).toBe(true);
    }

    const s1 = selectDeterministicSpawn(layout, 'room_abc', 'user_123');
    const s2 = selectDeterministicSpawn(layout, 'room_abc', 'user_123');
    expect(s1).toEqual(s2);
    expect(s1.direction).toBe('back');
    expect(isTileWalkable(layout, s1.position.col, s1.position.row)).toBe(true);
  });

  it('validates spatial domain DTO schemas and all required error codes', () => {
    const requiredErrors = [
      'INVALID_DESTINATION',
      'TILE_NOT_WALKABLE',
      'PATH_BLOCKED',
      'SEAT_NOT_FOUND',
      'SEAT_ALREADY_OCCUPIED',
      'STALE_CLIENT_SEQUENCE',
      'STALE_MEMBER_VERSION',
      'FORBIDDEN_NOT_MEMBER',
      'ROOM_CLOSED',
      'INVALID_SPATIAL_STATE',
    ];
    for (const code of requiredErrors) {
      expect(SpatialErrorCodeSchema.safeParse(code).success).toBe(true);
    }

    const memberState = {
      roomId: '65f000000000000000000001',
      userId: '65f000000000000000000002',
      position: { col: 4, row: 10, elevation: 0 },
      direction: 'back' as const,
      posture: 'standing' as const,
      seatId: null,
      memberVersion: 1,
      lastClientSeq: 0,
      updatedAt: new Date().toISOString(),
    };
    expect(RoomMemberSpatialStateSchema.safeParse(memberState).success).toBe(true);

    const roomState = {
      roomId: '65f000000000000000000001',
      layoutId: DEFAULT_ROOM_LAYOUT_ID,
      spatialVersion: 1,
      updatedAt: new Date().toISOString(),
    };
    expect(RoomSpatialStateSchema.safeParse(roomState).success).toBe(true);

    const snapshot = {
      roomId: '65f000000000000000000001',
      layoutId: DEFAULT_ROOM_LAYOUT_ID,
      spatialVersion: 1,
      avatars: [{ ...memberState, username: 'alice', displayName: 'Alice', avatarUrl: null }],
      seats: LOUNGE_S1_12X12_LAYOUT.seats.map((s) => ({
        id: s.id,
        type: s.type,
        furnitureId: s.furnitureId,
        position: s.anchor,
        entryTile: s.entryTile,
        direction: s.direction,
        occupiedBy: null,
        enabled: s.enabled,
      })),
      generatedAt: new Date().toISOString(),
    };
    expect(RoomSpatialSnapshotDtoSchema.safeParse(snapshot).success).toBe(true);

    expect(
      SpatialMoveCommandInputSchema.safeParse({
        roomId: memberState.roomId,
        userId: memberState.userId,
        destination: { col: 4, row: 5 },
        clientSeq: 1,
        correlationId: 'corr_1',
      }).success
    ).toBe(true);

    expect(
      SpatialMoveResultDtoSchema.safeParse({
        roomId: memberState.roomId,
        userId: memberState.userId,
        from: { col: 4, row: 10, elevation: 0 },
        to: { col: 4, row: 9, elevation: 0 },
        path: [{ col: 4, row: 9, elevation: 0 }],
        direction: 'back',
        startedAt: Date.now(),
        durationMs: 180,
        vacatedSeatId: null,
        memberVersion: 2,
        spatialVersion: 2,
        memberState: {
          ...memberState,
          position: { col: 4, row: 9, elevation: 0 },
          memberVersion: 2,
          lastClientSeq: 1,
        },
      }).success
    ).toBe(true);
  });
});
