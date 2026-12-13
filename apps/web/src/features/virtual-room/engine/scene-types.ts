import type { VoiceConnectionState } from '@ktv/contracts';

export interface VirtualRoomVoiceState {
  userId: string;
  isSpeaking: boolean;
  isMuted: boolean;
  connectionState: VoiceConnectionState;
}

export type VirtualRoomVoiceMap = Map<string, VirtualRoomVoiceState>;

export type StagePresentationStatus =
  | 'empty'
  | 'requested'
  | 'occupied';

export interface StageSingerPresentation {
  userId: string;
  username: string;
  displayName: string;
  avatar: string | null;
}

export interface StagePresentation {
  status: StagePresentationStatus;
  singer: StageSingerPresentation | null;
  pendingCount: number;
}

export const EMPTY_STAGE_PRESENTATION: StagePresentation = Object.freeze<StagePresentation>({
  status: 'empty',
  singer: null,
  pendingCount: 0,
});

export interface WorldPosition {
  col: number;
  row: number;
  elevation: number;
}

export interface ScreenPosition {
  x: number;
  y: number;
}

export interface TileDimensions {
  width: number;
  height: number;
}

export const DEFAULT_TILE_DIMENSIONS: TileDimensions = {
  width: 64,
  height: 32,
};

export interface SceneEntityFootprint {
  widthCols: number;
  depthRows: number;
}

export type SceneEntityType =
  | 'floor'
  | 'wall'
  | 'furniture'
  | 'stage'
  | 'avatar'
  | 'seat'
  | 'effect';

export type SceneAvatarDirection = 'front' | 'left' | 'right' | 'back';

export type SceneAvatarPosture =
  | 'idle'
  | 'standing'
  | 'walking'
  | 'sitting'
  | 'singing';

export interface SceneSeatMetadata {
  seatId: string;
  seatType: 'sofa' | 'vip' | 'stage';
  occupiedBy: string | null;
  occupantName?: string | null;
  isLocalOccupant?: boolean;
  isPendingClaim?: boolean;
  enabled: boolean;
}

export interface SceneEntity {
  id: string;
  type: SceneEntityType;
  position: WorldPosition;
  footprint?: SceneEntityFootprint;
  depthAnchor?: WorldPosition;
  layerPriority?: number;
  assetId?: string;
  zIndex?: number;
  userId?: string;
  displayName?: string;
  direction?: SceneAvatarDirection;
  avatarPosture?: SceneAvatarPosture;
  isLocalUser?: boolean;
  seatMeta?: SceneSeatMetadata;
}

export interface CameraState {
  x: number;
  y: number;
  zoom: number;
  minZoom: number;
  maxZoom: number;
  mode: 'default' | 'focus' | 'follow';
  targetEntityId?: string;
}

export const DEFAULT_CAMERA_CONFIG = {
  defaultZoom: 1,
  minZoom: 0.75,
  maxZoom: 2.5,
} as const;

export interface CameraBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}
