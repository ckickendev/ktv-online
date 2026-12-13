'use client';

import React, { memo, useState, useMemo, useEffect } from 'react';
import {
  LOUNGE_S1_12X12_LAYOUT,
  getRoomLayout,
} from '@ktv/contracts';
import {
  SceneEntity,
  StagePresentation,
  VirtualRoomVoiceMap,
  WorldPosition,
} from '../../engine/scene-types';
import { LAYER_PRIORITIES } from '../../engine/depth-sorting';
import { FloorLayer } from '../environment/FloorLayer';
import { WallLayer } from '../environment/WallLayer';
import { AtmosphereLayer } from '../environment/AtmosphereLayer';
import { SceneRenderer } from './SceneRenderer';
import type { SpatialSceneBinding } from '@/features/spatial/spatial.types';

export const DEFAULT_S1_ROOM_ENTITIES: SceneEntity[] = [
  // 1. Raised Karaoke Stage Platform (Footprint 4 cols x 3 rows)
  // Explicit back-corner depthAnchor prevents the flat stage floor surface from sorting
  // in front of entities standing on top of it (mic_stand_1 at (5,2) and chibi_singer_1 at (6,2)).
  {
    id: 'stage_platform_1',
    type: 'stage',
    position: { col: 4, row: 1, elevation: 0 },
    footprint: { widthCols: 4, depthRows: 3 },
    depthAnchor: { col: 4, row: 1, elevation: 0 },
    layerPriority: LAYER_PRIORITIES.STAGE_ELEMENT,
    assetId: 'stage_platform',
  },
  // 2. Stage Left & Right Sound Monitors / Speakers
  {
    id: 'speaker_left',
    type: 'furniture',
    position: { col: 3, row: 1, elevation: 0 },
    footprint: { widthCols: 1, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.FURNITURE,
    assetId: 'stage_speaker',
  },
  {
    id: 'speaker_right',
    type: 'furniture',
    position: { col: 8, row: 1, elevation: 0 },
    footprint: { widthCols: 1, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.FURNITURE,
    assetId: 'stage_speaker',
  },
  // 3. Stage Microphone Stand on Stage
  {
    id: 'mic_stand_1',
    type: 'furniture',
    position: { col: 5, row: 2, elevation: 14 },
    footprint: { widthCols: 1, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.STAGE_ELEMENT,
    assetId: 'stage_microphone_stand',
  },
  // 4. Lead Singer Chibi Avatar on Stage Platform (elevation = 14px)
  {
    id: 'chibi_singer_1',
    type: 'avatar',
    position: { col: 6, row: 2, elevation: 14 },
    footprint: { widthCols: 1, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.AVATAR,
    assetId: 'chibi_singer',
  },
  // 5. Main Lounge Velvet Sofa (Footprint 3 cols x 1 row)
  {
    id: 'sofa_main_1',
    type: 'furniture',
    position: { col: 4, row: 7, elevation: 0 },
    footprint: { widthCols: 3, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.FURNITURE,
    assetId: 'sofa_main',
  },
  // 6. Glass Coffee Table in front of Main Sofa
  {
    id: 'coffee_table_1',
    type: 'furniture',
    position: { col: 5, row: 6, elevation: 0 },
    footprint: { widthCols: 2, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.FURNITURE,
    assetId: 'coffee_table',
  },
  // 7. Audience Member Sitting on Main Sofa
  {
    id: 'chibi_audience_1',
    type: 'avatar',
    position: { col: 5, row: 7, elevation: 6 },
    footprint: { widthCols: 1, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.AVATAR,
    assetId: 'chibi_audience',
  },
  // 8. VIP Corner Sofa (Footprint 2 cols x 2 rows)
  {
    id: 'sofa_vip_1',
    type: 'furniture',
    position: { col: 8, row: 8, elevation: 0 },
    footprint: { widthCols: 2, depthRows: 2 },
    layerPriority: LAYER_PRIORITIES.FURNITURE,
    assetId: 'sofa_vip',
  },
  // 9. Audience Member in VIP Sofa
  {
    id: 'chibi_vip_audience_2',
    type: 'avatar',
    position: { col: 9, row: 9, elevation: 6 },
    footprint: { widthCols: 1, depthRows: 1 },
    layerPriority: LAYER_PRIORITIES.AVATAR,
    assetId: 'chibi_audience',
  },
];

function getOfficialStageSinger(stagePresentation?: StagePresentation) {
  if (
    stagePresentation?.status === 'occupied' &&
    stagePresentation.singer &&
    stagePresentation.singer.userId.trim().length > 0
  ) {
    return stagePresentation.singer;
  }
  return null;
}

export function bindVoiceParticipantsToSceneEntities(
  baseEntities: SceneEntity[],
  options: {
    stagePresentation?: StagePresentation;
    currentSingerId?: string | null;
    voiceParticipantsMap?: VirtualRoomVoiceMap;
  }
): SceneEntity[] {
  const { stagePresentation, currentSingerId, voiceParticipantsMap } = options;

  // Authoritative mode (production room): StagePresentation governs stage singer exclusively
  if (stagePresentation !== undefined) {
    const officialSinger = getOfficialStageSinger(stagePresentation);

    const audienceUserIds =
      voiceParticipantsMap && voiceParticipantsMap.size > 0
        ? Array.from(voiceParticipantsMap.keys()).filter(
            (uid) => !officialSinger || uid !== officialSinger.userId
          )
        : [];

    let audienceCursor = 0;
    const resolved: SceneEntity[] = [];

    for (const entity of baseEntities) {
      if (entity.id === 'chibi_singer_1') {
        if (!officialSinger) {
          // Hide static demo singer when mic is empty or requested
          continue;
        }
        resolved.push({
          ...entity,
          userId: officialSinger.userId,
          displayName: officialSinger.displayName || officialSinger.username,
        });
        continue;
      }

      if (entity.assetId === 'chibi_audience' && !entity.userId) {
        const assignedUserId = audienceUserIds[audienceCursor];
        if (assignedUserId) {
          audienceCursor += 1;
          resolved.push({ ...entity, userId: assignedUserId });
          continue;
        }
      }

      resolved.push(entity);
    }

    return resolved;
  }

  // Legacy demo/preview mode (stagePresentation omitted, e.g. /virtual-room-preview)
  if (!voiceParticipantsMap || voiceParticipantsMap.size === 0) {
    return baseEntities.map((entity) =>
      entity.id === 'chibi_singer_1' && currentSingerId
        ? { ...entity, userId: currentSingerId }
        : entity
    );
  }

  const audienceUserIds = Array.from(voiceParticipantsMap.keys()).filter(
    (uid) => uid !== currentSingerId
  );

  let audienceCursor = 0;

  return baseEntities.map((entity) => {
    if (entity.id === 'chibi_singer_1' && currentSingerId) {
      return { ...entity, userId: currentSingerId };
    }
    if (entity.assetId === 'chibi_audience' && !entity.userId) {
      const assignedUserId = audienceUserIds[audienceCursor];
      if (assignedUserId) {
        audienceCursor += 1;
        return { ...entity, userId: assignedUserId };
      }
    }
    return entity;
  });
}

const SEAT_HOTSPOT_LAYER_PRIORITY = 35;

function resolveFurnitureFrontDepthAnchor(
  entities: readonly SceneEntity[],
  furnitureId: string | undefined,
  fallbackPosition: WorldPosition
): WorldPosition {
  if (!furnitureId) {
    return fallbackPosition;
  }
  const furniture = entities.find((e) => e.id === furnitureId);
  if (!furniture) {
    return fallbackPosition;
  }
  const maxCol = furniture.footprint
    ? furniture.position.col + Math.max(0, furniture.footprint.widthCols - 1)
    : furniture.position.col;
  const maxRow = furniture.footprint
    ? furniture.position.row + Math.max(0, furniture.footprint.depthRows - 1)
    : furniture.position.row;

  return {
    col: Math.max(fallbackPosition.col, maxCol),
    row: Math.max(fallbackPosition.row, maxRow),
    elevation: fallbackPosition.elevation,
  };
}

export function buildSpatialSceneEntities(
  baseEntities: SceneEntity[],
  options: {
    spatial: SpatialSceneBinding;
    stagePresentation?: StagePresentation;
    currentSingerId?: string | null;
  }
): SceneEntity[] {
  const { spatial, stagePresentation, currentSingerId } = options;

  // Exclude S1 demo placeholder audience avatars when authoritative spatial state is active
  const staticEntities = baseEntities.filter(
    (e) => e.id !== 'chibi_audience_1' && e.id !== 'chibi_vip_audience_2'
  );

  // Stage singer remains strictly controlled by StagePresentation (S3.5.3) or legacy preview
  const officialSinger = getOfficialStageSinger(stagePresentation);
  const processedStatic: SceneEntity[] = [];
  for (const entity of staticEntities) {
    if (entity.id === 'chibi_singer_1') {
      if (stagePresentation !== undefined) {
        if (officialSinger) {
          processedStatic.push({
            ...entity,
            userId: officialSinger.userId,
            displayName: officialSinger.displayName || officialSinger.username,
          });
        }
      } else {
        processedStatic.push(
          currentSingerId ? { ...entity, userId: currentSingerId } : entity
        );
      }
      continue;
    }
    processedStatic.push(entity);
  }

  const memberByUserId = new Map(spatial.members.map((m) => [m.userId, m]));

  // Canonical interactive seat cushion entities
  const seatEntities: SceneEntity[] = spatial.seats
    .filter((seat) => seat.enabled)
    .map((seat) => {
      const occupant = seat.occupiedBy
        ? memberByUserId.get(seat.occupiedBy)
        : undefined;
      const occupantName = occupant
        ? (occupant.displayName && occupant.displayName.trim()) ||
          occupant.username ||
          null
        : null;

      const seatPos: WorldPosition = {
        col: seat.position.col,
        row: seat.position.row,
        elevation: seat.position.elevation ?? 6,
      };

      return {
        id: seat.id,
        type: 'seat',
        position: seatPos,
        depthAnchor: resolveFurnitureFrontDepthAnchor(
          processedStatic,
          seat.furnitureId,
          seatPos
        ),
        layerPriority: SEAT_HOTSPOT_LAYER_PRIORITY,
        assetId: 'seat_hotspot',
        seatMeta: {
          seatId: seat.id,
          seatType: seat.type,
          occupiedBy: seat.occupiedBy,
          occupantName,
          isLocalOccupant: Boolean(
            spatial.localUserId && seat.occupiedBy === spatial.localUserId
          ),
          isPendingClaim:
            spatial.pendingSeatAction === 'occupy' &&
            spatial.pendingSeatId === seat.id,
          enabled: seat.enabled,
        },
      };
    });

  // Authoritative member spatial avatars (interpolated smoothly only along committed walk paths)
  const seatById = new Map(spatial.seats.map((s) => [s.id, s]));
  const avatarEntities: SceneEntity[] = spatial.members.map((member) => {
    const visualFrame = spatial.visualFramesByUserId.get(member.userId);
    const isWalking = Boolean(
      visualFrame && visualFrame.isMoving && member.posture !== 'sitting'
    );

    const worldPos: WorldPosition =
      isWalking && visualFrame
        ? {
            col: visualFrame.col,
            row: visualFrame.row,
            elevation: visualFrame.elevation,
          }
        : {
            col: member.position.col,
            row: member.position.row,
            elevation: member.position.elevation ?? 0,
          };

    const facingDirection =
      isWalking && visualFrame ? visualFrame.direction : member.direction;

    const avatarPosture =
      member.posture === 'sitting'
        ? 'sitting'
        : isWalking
          ? 'walking'
          : 'standing';

    const seatDef =
      member.posture === 'sitting' && member.seatId
        ? seatById.get(member.seatId)
        : undefined;

    const depthAnchor =
      member.posture === 'sitting'
        ? resolveFurnitureFrontDepthAnchor(
            processedStatic,
            seatDef?.furnitureId,
            worldPos
          )
        : undefined;

    const displayName =
      (member.displayName && member.displayName.trim()) ||
      member.username ||
      'Member';

    return {
      id: `spatial_avatar_${member.userId}`,
      type: 'avatar',
      position: worldPos,
      ...(depthAnchor ? { depthAnchor } : {}),
      footprint: { widthCols: 1, depthRows: 1 },
      layerPriority: LAYER_PRIORITIES.AVATAR,
      assetId: 'chibi_audience',
      userId: member.userId,
      displayName,
      direction: facingDirection,
      avatarPosture,
      isLocalUser: Boolean(
        spatial.localUserId && member.userId === spatial.localUserId
      ),
    };
  });

  return [...processedStatic, ...seatEntities, ...avatarEntities];
}

interface RoomSceneProps {
  entities?: SceneEntity[];
  stagePresentation?: StagePresentation;
  spatial?: SpatialSceneBinding;
  currentSongTitle?: string | null;
  currentSingerName?: string | null;
  currentSingerId?: string | null;
  isSingerSpeaking?: boolean;
  voiceParticipantsMap?: VirtualRoomVoiceMap;
  atmospherePreset?: string;
  onTileClick?: (col: number, row: number) => void;
  onEntitySelect?: (entity: SceneEntity | null) => void;
}

export const RoomScene = memo(function RoomScene({
  entities = DEFAULT_S1_ROOM_ENTITIES,
  stagePresentation,
  spatial,
  currentSongTitle,
  currentSingerName,
  currentSingerId,
  isSingerSpeaking = false,
  voiceParticipantsMap,
  atmospherePreset = 'midnight_lounge',
  onTileClick,
  onEntitySelect,
}: RoomSceneProps) {
  const [selectedTile, setSelectedTile] = useState<{ col: number; row: number } | null>(null);
  const [selectedEntitySnapshot, setSelectedEntitySnapshot] = useState<{
    id: string;
    userId?: string;
  } | null>(null);

  const isStagePresentationControlled = stagePresentation !== undefined;
  const officialStageSinger = getOfficialStageSinger(stagePresentation);

  const effectiveStageSingerName = isStagePresentationControlled
    ? officialStageSinger
      ? officialStageSinger.displayName || officialStageSinger.username
      : null
    : currentSingerName;

  const effectiveStageSingerId = isStagePresentationControlled
    ? officialStageSinger?.userId ?? null
    : currentSingerId;

  const effectiveIsSingerSpeaking = isStagePresentationControlled
    ? false
    : isSingerSpeaking;

  const boundEntities = useMemo(() => {
    if (spatial) {
      return buildSpatialSceneEntities(entities, {
        spatial,
        stagePresentation,
        currentSingerId,
      });
    }
    return bindVoiceParticipantsToSceneEntities(entities, {
      stagePresentation,
      currentSingerId,
      voiceParticipantsMap,
    });
  }, [entities, spatial, stagePresentation, currentSingerId, voiceParticipantsMap]);

  const blockedTileKeys = useMemo(() => {
    if (!spatial) return undefined;
    const layout = getRoomLayout(spatial.layoutId) ?? LOUNGE_S1_12X12_LAYOUT;
    return layout.blockedTileKeys;
  }, [spatial]);

  // Clean up selection if selected entity was removed or its bound userId was replaced
  useEffect(() => {
    if (!selectedEntitySnapshot) return;
    const match = boundEntities.find((e) => e.id === selectedEntitySnapshot.id);
    if (!match || match.userId !== selectedEntitySnapshot.userId) {
      setSelectedEntitySnapshot(null);
      onEntitySelect?.(null);
    }
  }, [boundEntities, selectedEntitySnapshot, onEntitySelect]);

  const handleTileClick = (col: number, row: number) => {
    setSelectedTile({ col, row });
    setSelectedEntitySnapshot(null);
    onTileClick?.(col, row);

    if (spatial && spatial.canInteract) {
      const seatAtTile = spatial.seats.find(
        (s) =>
          s.enabled && s.position.col === col && s.position.row === row
      );
      if (seatAtTile) {
        if (
          spatial.localUserId &&
          seatAtTile.occupiedBy === spatial.localUserId
        ) {
          spatial.onVacateSeat(seatAtTile.id);
        } else {
          spatial.onOccupySeat(seatAtTile.id);
        }
        return;
      }
      spatial.onMoveToTile(col, row);
    }
  };

  const handleEntityClick = (entity: SceneEntity) => {
    if (entity.type === 'seat' && entity.seatMeta && spatial) {
      if (!spatial.canInteract) return;
      if (entity.seatMeta.isLocalOccupant) {
        spatial.onVacateSeat(entity.seatMeta.seatId);
      } else {
        spatial.onOccupySeat(entity.seatMeta.seatId);
      }
      return;
    }

    setSelectedEntitySnapshot({ id: entity.id, userId: entity.userId });
    setSelectedTile(null);
    onEntitySelect?.(entity);
  };

  return (
    <div
      data-testid="room-scene-container"
      className="relative w-0 h-0 select-none pointer-events-auto"
      style={{
        // Logical origin (0,0) is centered inside this anchor
        position: 'relative',
      }}
    >
      {/* 1. Isometric Floor Layer (12 x 12 grid) */}
      <FloorLayer
        onTileClick={handleTileClick}
        selectedTile={selectedTile}
        pendingDestinationTile={spatial?.pendingMoveDestination ?? null}
        blockedTileKeys={blockedTileKeys}
      />

      {/* 2. Isometric Wall Layer & Stage Screen Frame */}
      <WallLayer
        stagePresentation={stagePresentation}
        currentSongTitle={currentSongTitle}
        currentSingerName={effectiveStageSingerName}
      />

      {/* 3. Depth-Sorted Scene Entities (Furniture, Stage, Avatars) */}
      <SceneRenderer
        entities={boundEntities}
        stagePresentation={stagePresentation}
        onEntityClick={handleEntityClick}
        selectedEntityId={selectedEntitySnapshot?.id ?? null}
        currentSingerName={effectiveStageSingerName}
        currentSingerId={effectiveStageSingerId}
        isSingerSpeaking={effectiveIsSingerSpeaking}
        voiceParticipantsMap={voiceParticipantsMap}
      />

      {/* 4. Ambient Atmosphere & Lighting Overlay */}
      <AtmosphereLayer
        preset={atmospherePreset}
        isStageActive={
          isStagePresentationControlled
            ? Boolean(officialStageSinger || currentSongTitle)
            : Boolean(currentSongTitle)
        }
      />
    </div>
  );
});
