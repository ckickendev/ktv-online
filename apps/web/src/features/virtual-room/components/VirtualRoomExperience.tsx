'use client';

import React, { useState, useEffect } from 'react';
import {
  Music2,
  Info,
  Maximize2,
  Minimize2,
  RefreshCw,
  Armchair,
  Footprints,
  AlertTriangle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { SceneViewport } from './scene/SceneViewport';
import { RoomScene } from './scene/RoomScene';
import {
  SceneEntity,
  StagePresentation,
  VirtualRoomVoiceMap,
} from '../engine/scene-types';
import type { SpatialSceneBinding } from '@/features/spatial/spatial.types';

interface VirtualRoomExperienceProps {
  roomId?: string;
  roomName?: string;
  stagePresentation?: StagePresentation;
  spatial?: SpatialSceneBinding;
  currentSongTitle?: string | null;
  currentSingerName?: string | null;
  currentSingerId?: string | null;
  isSingerSpeaking?: boolean;
  voiceParticipantsMap?: VirtualRoomVoiceMap;
  atmospherePreset?: string;
  karaokePlayerNode?: React.ReactNode;
  className?: string;
}

export function VirtualRoomExperience({
  roomId: _roomId,
  roomName: _roomName,
  stagePresentation,
  spatial,
  currentSongTitle,
  currentSingerName,
  currentSingerId,
  isSingerSpeaking = false,
  voiceParticipantsMap,
  atmospherePreset = 'midnight_lounge',
  karaokePlayerNode,
  className,
}: VirtualRoomExperienceProps) {
  const [selectedEntity, setSelectedEntity] = useState<SceneEntity | null>(null);
  const [selectedCoords, setSelectedCoords] = useState<{ col: number; row: number } | null>(null);
  const [isLyricsHudExpanded, setIsLyricsHudExpanded] = useState(false);

  // Prevent stale selectedEntity pointing to a removed or replaced stage singer
  useEffect(() => {
    if (stagePresentation === undefined) return;
    setSelectedEntity((prev) => {
      if (!prev || prev.id !== 'chibi_singer_1') return prev;
      if (stagePresentation.status !== 'occupied' || !stagePresentation.singer) {
        return null;
      }
      if (prev.userId && prev.userId !== stagePresentation.singer.userId) {
        return null;
      }
      return {
        ...prev,
        userId: stagePresentation.singer.userId,
        displayName: stagePresentation.singer.displayName,
      };
    });
  }, [stagePresentation]);
  const localSpatialMember = spatial?.localUserId
    ? spatial.members.find((m) => m.userId === spatial.localUserId) ?? null
    : null;
  const isLocalSeated = Boolean(
    localSpatialMember &&
    localSpatialMember.posture === 'sitting' &&
    localSpatialMember.seatId
  );

  const handleTileClick = (col: number, row: number) => {
    setSelectedCoords({ col, row });
    setSelectedEntity(null);
  };

  const handleEntitySelect = (entity: SceneEntity | null) => {
    setSelectedEntity(entity);
    if (entity) {
      setSelectedCoords(null);
    }
  };

  return (
    <div
      data-testid="virtual-room-experience"
      className={cn('flex flex-col gap-3 w-full relative', className)}
    >
      {/* 2.5D Isometric Scene Viewport */}
      <div className="relative w-full h-[540px] sm:h-[620px] rounded-3xl overflow-hidden border border-violet-500/30 shadow-2xl bg-[#030408]">
        <SceneViewport>
          <RoomScene
            stagePresentation={stagePresentation}
            spatial={spatial}
            currentSongTitle={currentSongTitle}
            currentSingerName={currentSingerName}
            currentSingerId={currentSingerId}
            isSingerSpeaking={isSingerSpeaking}
            voiceParticipantsMap={voiceParticipantsMap}
            atmospherePreset={atmospherePreset}
            onTileClick={handleTileClick}
            onEntitySelect={handleEntitySelect}
          />
        </SceneViewport>

        {/* Minimal S4.4 Spatial Status, Seat Controls & Pending Command Feedback */}
        {spatial && (
          <div
            data-testid="spatial-hud-strip"
            className="absolute top-12 left-3 z-30 flex flex-wrap items-center gap-1.5 max-w-[75%]"
          >
            <div
              data-testid="spatial-sync-badge"
              data-sync-status={spatial.syncStatus}
              className={cn(
                'px-2.5 py-1 rounded-lg backdrop-blur-md border text-[10px] font-semibold flex items-center gap-1.5 shadow-lg',
                spatial.syncStatus === 'synced'
                  ? 'bg-black/70 border-emerald-500/30 text-emerald-300'
                  : spatial.syncStatus === 'resyncing' ||
                    spatial.syncStatus === 'reconnecting' ||
                    spatial.syncStatus === 'loading'
                    ? 'bg-amber-950/80 border-amber-500/40 text-amber-200 animate-pulse'
                    : 'bg-rose-950/80 border-rose-500/40 text-rose-200'
              )}
            >
              <span
                className={cn(
                  'w-1.5 h-1.5 rounded-full',
                  spatial.syncStatus === 'synced'
                    ? 'bg-emerald-400'
                    : spatial.syncStatus === 'resyncing' ||
                      spatial.syncStatus === 'reconnecting' ||
                      spatial.syncStatus === 'loading'
                      ? 'bg-amber-400'
                      : 'bg-rose-400'
                )}
              />
              <span>
                {spatial.syncStatus === 'synced'
                  ? `Floor Synced (${spatial.seats.filter((s) => s.enabled && !s.occupiedBy).length}/${spatial.seats.filter((s) => s.enabled).length} seats open)`
                  : spatial.syncStatus === 'loading'
                    ? 'Loading lounge positions…'
                    : spatial.syncStatus === 'reconnecting'
                      ? 'Reconnecting lounge…'
                      : spatial.syncStatus === 'resyncing'
                        ? 'Re-syncing positions…'
                        : 'Floor sync paused'}
              </span>
              {spatial.syncStatus !== 'synced' && spatial.syncStatus !== 'closed' && (
                <button
                  type="button"
                  data-testid="spatial-resync-btn"
                  onClick={spatial.onManualResync}
                  className="ml-0.5 p-0.5 rounded hover:bg-white/15 transition-colors"
                  title="Re-sync lounge positions"
                >
                  <RefreshCw className="w-2.5 h-2.5" />
                </button>
              )}
            </div>

            {isLocalSeated && localSpatialMember?.seatId && (
              <button
                type="button"
                data-testid="spatial-stand-up-btn"
                disabled={
                  !spatial.canInteract || spatial.pendingSeatAction === 'vacate'
                }
                onClick={() =>
                  spatial.onVacateSeat(localSpatialMember.seatId ?? undefined)
                }
                className="px-2.5 py-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/40 text-cyan-200 text-[10px] font-semibold flex items-center gap-1 shadow-lg transition-colors disabled:opacity-50"
              >
                <Armchair className="w-3 h-3 text-cyan-300" />
                <span>
                  {spatial.pendingSeatAction === 'vacate'
                    ? 'Standing…'
                    : 'Stand Up'}
                </span>
              </button>
            )}

            {spatial.pendingMoveDestination && (
              <div
                data-testid="spatial-pending-move-badge"
                className="px-2 py-1 rounded-lg bg-emerald-950/80 border border-emerald-400/40 text-emerald-200 text-[10px] font-medium flex items-center gap-1 shadow-lg animate-pulse"
              >
                <Footprints className="w-3 h-3 text-emerald-300" />
                <span>
                  Walking to [{spatial.pendingMoveDestination.col},{' '}
                  {spatial.pendingMoveDestination.row}]…
                </span>
              </div>
            )}

            {spatial.pendingSeatAction === 'occupy' && spatial.pendingSeatId && (
              <div
                data-testid="spatial-pending-seat-badge"
                className="px-2 py-1 rounded-lg bg-amber-950/80 border border-amber-400/40 text-amber-200 text-[10px] font-medium flex items-center gap-1 shadow-lg animate-pulse"
              >
                <Armchair className="w-3 h-3 text-amber-300" />
                <span>Claiming seat…</span>
              </div>
            )}
          </div>
        )}

        {/* Seat Conflict & Spatial Interaction Notice */}
        {spatial?.interactionNotice && (
          <div
            data-testid="spatial-notice-banner"
            data-notice-kind={spatial.interactionNotice.kind}
            data-notice-code={spatial.interactionNotice.code || ''}
            className={cn(
              'absolute bottom-14 left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-xl backdrop-blur-md border text-xs shadow-xl flex items-center gap-2',
              spatial.interactionNotice.kind === 'conflict'
                ? 'bg-amber-950/90 border-amber-400/40 text-amber-100'
                : spatial.interactionNotice.kind === 'error'
                  ? 'bg-rose-950/90 border-rose-400/40 text-rose-100'
                  : 'bg-slate-900/90 border-cyan-400/30 text-cyan-100'
            )}
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-300" />
            <span>{spatial.interactionNotice.message}</span>
            <button
              type="button"
              onClick={spatial.onDismissNotice}
              className="text-slate-300 hover:text-white ml-1 text-xs"
              aria-label="Dismiss spatial notice"
            >
              ✕
            </button>
          </div>
        )}

        {/* Selected Entity / Tile Status Pill Overlay */}
        {(selectedEntity || selectedCoords) && (
          <div
            data-testid="selection-status-badge"
            className="absolute top-3 right-3 z-30 px-3 py-1.5 rounded-xl bg-black/80 backdrop-blur-md border border-white/15 text-xs text-white shadow-xl flex items-center gap-2 animate-in fade-in"
          >
            <Info className="w-3.5 h-3.5 text-cyan-400" />
            {selectedEntity ? (
              <span>
                Selected Entity: <strong className="text-violet-300">{selectedEntity.id}</strong> (
                {selectedEntity.type})
              </span>
            ) : (
              <span>
                Selected Tile: [
                <strong className="text-cyan-300">
                  {selectedCoords?.col}, {selectedCoords?.row}
                </strong>
                ]
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setSelectedEntity(null);
                setSelectedCoords(null);
              }}
              className="text-slate-400 hover:text-white ml-1 text-xs"
            >
              ✕
            </button>
          </div>
        )}

        {/* Floating Mini Lyrics HUD on Virtual Stage Screen */}
        {karaokePlayerNode && (
          <div
            className={cn(
              'absolute bottom-3 left-3 z-20 transition-all duration-300',
              isLyricsHudExpanded
                ? 'w-[calc(100%-24px)] max-h-[75%] bg-[#080b18]/95 p-3 rounded-2xl border border-violet-500/40 backdrop-blur-xl shadow-2xl'
                : 'max-w-xs'
            )}
          >
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-[10px] font-bold text-violet-300 uppercase tracking-wide flex items-center gap-1">
                <Music2 className="w-3 h-3 text-cyan-400" />
                <span>Karaoke HUD</span>
              </span>
              <button
                type="button"
                onClick={() => setIsLyricsHudExpanded(!isLyricsHudExpanded)}
                className="p-1 rounded bg-white/10 hover:bg-white/20 text-slate-300 text-xs transition-colors"
                title={isLyricsHudExpanded ? 'Collapse HUD' : 'Expand Lyrics HUD'}
              >
                {isLyricsHudExpanded ? (
                  <Minimize2 className="w-3 h-3" />
                ) : (
                  <Maximize2 className="w-3 h-3" />
                )}
              </button>
            </div>
            {isLyricsHudExpanded && (
              <div className="overflow-y-auto max-h-[340px] pt-1">
                {karaokePlayerNode}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
