import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  MicOwnershipSnapshotDto,
  MicPendingRequestDto,
} from '@ktv/contracts';
import {
  DEFAULT_S1_ROOM_ENTITIES,
  EMPTY_STAGE_PRESENTATION,
  StagePresentation,
  VirtualRoomExperience,
  VirtualRoomVoiceMap,
  bindVoiceParticipantsToSceneEntities,
  useSceneCameraStore,
} from '@/features/virtual-room';
import { INITIAL_MIC_STORE_DATA } from '@/features/mic';
import { toStagePresentation } from '@/features/rooms/adapters';
import VirtualRoomPreviewPage from '@/app/(platform)/virtual-room-preview/page';

const ROOM_ID = '65f000000000000000000353';
const ISO_NOW = '2026-11-26T00:10:00.000Z';

function buildPending(
  idx: number,
  overrides: Partial<MicPendingRequestDto> = {}
): MicPendingRequestDto {
  return {
    requestId: `req-${idx}`,
    userId: `user-req-${idx}`,
    username: `waiting_${idx}`,
    displayName: `Waiting ${idx}`,
    avatar: null,
    requestedAt: ISO_NOW,
    ...overrides,
  };
}

function buildMicSnapshot(
  overrides: Partial<MicOwnershipSnapshotDto> = {}
): MicOwnershipSnapshotDto {
  return {
    roomId: ROOM_ID,
    state: 'AVAILABLE',
    currentSinger: null,
    currentSingerId: null,
    currentSingerSessionId: null,
    pendingRequests: [],
    ownershipVersion: 1,
    grantedAt: null,
    expiresAt: null,
    updatedAt: ISO_NOW,
    ...overrides,
  };
}

describe('S3.5.3 – Official Singer Stage Rendering & Scene Integration', () => {
  beforeEach(() => {
    useSceneCameraStore.getState().resetCamera();
  });

  // =========================================================================
  // A. STAGE PRESENTATION STATES & LIFECYCLE TRANSITIONS
  // =========================================================================
  describe('A. Stage presentation states & lifecycle transitions', () => {
    it('1. renders explicit empty presentation during initial production loading without flashing Lead Singer', () => {
      const initialPresentation = toStagePresentation(INITIAL_MIC_STORE_DATA);
      expect(initialPresentation).toBe(EMPTY_STAGE_PRESENTATION);

      render(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          roomName="Neon Lounge"
          stagePresentation={initialPresentation}
          currentSongTitle={null}
        />
      );

      expect(screen.queryByTestId('entity-chibi_singer_1')).not.toBeInTheDocument();
      expect(screen.queryByText('Lead Singer')).not.toBeInTheDocument();
      expect(screen.getByTestId('entity-mic_stand_1')).toBeInTheDocument();
      expect(screen.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'empty'
      );
      expect(screen.getByTestId('wall-mic-status')).toHaveTextContent(
        'Stage Mic Open'
      );
    });

    it('2-4. transitions cleanly across empty -> pending requests -> occupied official singer', () => {
      const emptyPresentation = toStagePresentation(
        buildMicSnapshot({ state: 'AVAILABLE', ownershipVersion: 1 })
      );

      const { rerender } = render(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={emptyPresentation}
          currentSongTitle="Starlight Echo"
        />
      );

      // State 2: Empty mic
      expect(screen.queryByTestId('entity-chibi_singer_1')).not.toBeInTheDocument();
      expect(screen.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'empty'
      );
      expect(screen.getByTestId('wall-song-title')).toHaveTextContent(
        '♪ Starlight Echo'
      );
      expect(screen.getByTestId('wall-mic-status')).toHaveTextContent(
        'Stage Mic Open'
      );

      // State 3: Pending mic requests waiting
      const requestedPresentation = toStagePresentation(
        buildMicSnapshot({
          state: 'REQUEST_PENDING',
          pendingRequests: [buildPending(1), buildPending(2)],
          ownershipVersion: 2,
        })
      );
      rerender(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={requestedPresentation}
          currentSongTitle="Starlight Echo"
        />
      );

      expect(screen.queryByTestId('entity-chibi_singer_1')).not.toBeInTheDocument();
      expect(screen.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'requested'
      );
      expect(screen.getByTestId('mic-stand-requested-ring')).toBeInTheDocument();
      expect(screen.getByTestId('wall-mic-status')).toHaveTextContent(
        'Mic Requests Waiting'
      );

      // State 4: Official singer occupied
      const occupiedPresentation = toStagePresentation(
        buildMicSnapshot({
          state: 'OCCUPIED',
          currentSingerId: 'singer-aria',
          currentSingerSessionId: 'sess-aria-1',
          currentSinger: {
            userId: 'singer-aria',
            username: 'aria_v',
            displayName: 'Aria Velvet',
            avatar: null,
            sessionId: 'sess-aria-1',
          },
          pendingRequests: [buildPending(2)],
          ownershipVersion: 3,
          grantedAt: ISO_NOW,
        })
      );
      rerender(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={occupiedPresentation}
          currentSongTitle="Starlight Echo"
        />
      );

      const singerEntity = screen.getByTestId('entity-chibi_singer_1');
      expect(singerEntity).toBeInTheDocument();
      expect(singerEntity).toHaveTextContent('Aria Velvet');
      expect(screen.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'occupied'
      );
      expect(screen.getByTestId('mic-stand-occupied-ring')).toBeInTheDocument();
      expect(screen.getByTestId('wall-mic-status')).toHaveTextContent(
        'On Mic: Aria Velvet'
      );
    });

    it('5-10. clears singer & stale selection while preserving camera, stand, and scene across release, force-release, leave, kick, disconnect grace expiry, and room close', () => {
      const occupiedByAria = toStagePresentation(
        buildMicSnapshot({
          state: 'OCCUPIED',
          currentSingerId: 'singer-aria',
          currentSingerSessionId: 'sess-1',
          currentSinger: {
            userId: 'singer-aria',
            username: 'aria',
            displayName: 'Aria',
          },
          ownershipVersion: 2,
        })
      );

      const { rerender } = render(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={occupiedByAria}
        />
      );

      // Pan & zoom camera before lifecycle transitions
      useSceneCameraStore.getState().setPan(45, -30);
      useSceneCameraStore.getState().setZoom(1.75);
      const floorLayerBefore = screen.getByTestId('floor-layer');

      // Select the official singer avatar
      fireEvent.click(screen.getByTestId('entity-chibi_singer_1'));
      expect(screen.getByTestId('selection-status-badge')).toHaveTextContent(
        'chibi_singer_1'
      );

      const departureTransitions: Array<{
        label: string;
        presentation: StagePresentation;
        expectedStatus: 'empty' | 'requested';
      }> = [
        {
          label: 'voluntary singer release (with pending queue)',
          presentation: toStagePresentation(
            buildMicSnapshot({
              state: 'REQUEST_PENDING',
              pendingRequests: [buildPending(1)],
              ownershipVersion: 3,
            })
          ),
          expectedStatus: 'requested',
        },
        {
          label: 'host force release',
          presentation: toStagePresentation(
            buildMicSnapshot({ state: 'AVAILABLE', ownershipVersion: 5 })
          ),
          expectedStatus: 'empty',
        },
        {
          label: 'singer leave',
          presentation: toStagePresentation(
            buildMicSnapshot({ state: 'AVAILABLE', ownershipVersion: 7 })
          ),
          expectedStatus: 'empty',
        },
        {
          label: 'singer kick',
          presentation: toStagePresentation(
            buildMicSnapshot({ state: 'AVAILABLE', ownershipVersion: 9 })
          ),
          expectedStatus: 'empty',
        },
        {
          label: 'disconnect grace expiration',
          presentation: toStagePresentation(
            buildMicSnapshot({ state: 'AVAILABLE', ownershipVersion: 11 })
          ),
          expectedStatus: 'empty',
        },
        {
          label: 'room close (store reset)',
          presentation: toStagePresentation(INITIAL_MIC_STORE_DATA),
          expectedStatus: 'empty',
        },
      ];

      for (const step of departureTransitions) {
        // Re-occupy and select before testing each departure transition
        rerender(
          <VirtualRoomExperience
            roomId={ROOM_ID}
            stagePresentation={occupiedByAria}
          />
        );
        fireEvent.click(screen.getByTestId('entity-chibi_singer_1'));
        expect(screen.getByTestId('selection-status-badge')).toBeInTheDocument();

        rerender(
          <VirtualRoomExperience
            roomId={ROOM_ID}
            stagePresentation={step.presentation}
          />
        );

        expect(
          screen.queryByTestId('entity-chibi_singer_1'),
          `singer removed on ${step.label}`
        ).not.toBeInTheDocument();
        expect(
          screen.queryByTestId('selection-status-badge'),
          `stale selection cleared on ${step.label}`
        ).not.toBeInTheDocument();
        expect(screen.getByTestId('entity-mic_stand_1')).toBeInTheDocument();
        expect(screen.getByTestId('procedural-mic-stand')).toHaveAttribute(
          'data-mic-status',
          step.expectedStatus
        );

        // Floor DOM node and camera pan/zoom are preserved without recreating scene
        expect(screen.getByTestId('floor-layer')).toBe(floorLayerBefore);
        expect(useSceneCameraStore.getState().x).toBe(45);
        expect(useSceneCameraStore.getState().y).toBe(-30);
        expect(useSceneCameraStore.getState().zoom).toBe(1.75);
      }
    });
  });

  // =========================================================================
  // B. DOMAIN INDEPENDENCE (KARAOKE & LIVEKIT SEPARATION)
  // =========================================================================
  describe('B. Domain independence', () => {
    const officialSingerPresentation: StagePresentation = {
      status: 'occupied',
      singer: {
        userId: 'official-singer-1',
        username: 'official_maya',
        displayName: 'Maya Stage',
        avatar: null,
      },
      pendingCount: 0,
    };

    it('1-3. renders official singer independently of Karaoke performer and song changes', () => {
      const { rerender } = render(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={officialSingerPresentation}
          currentSongTitle="Tokyo Drift"
          currentSingerId="karaoke-performer-bob"
          currentSingerName="Karaoke Bob"
          isSingerSpeaking={true}
        />
      );

      // Official singer Maya renders; Karaoke Bob is never shown as stage singer
      expect(screen.getByTestId('entity-chibi_singer_1')).toHaveTextContent(
        'Maya Stage'
      );
      expect(screen.queryByText('Karaoke Bob')).not.toBeInTheDocument();
      expect(screen.getByTestId('wall-song-title')).toHaveTextContent(
        '♪ Tokyo Drift'
      );
      expect(screen.getByTestId('wall-mic-status')).toHaveTextContent(
        'On Mic: Maya Stage'
      );

      // Karaoke has no active song/performer -> official singer remains visible
      rerender(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={officialSingerPresentation}
          currentSongTitle={null}
          currentSingerId={null}
          currentSingerName={null}
        />
      );
      expect(screen.getByTestId('entity-chibi_singer_1')).toHaveTextContent(
        'Maya Stage'
      );
      expect(screen.getByTestId('wall-song-title')).toHaveTextContent(
        'Waiting for Song...'
      );
      expect(screen.getByTestId('wall-mic-status')).toHaveTextContent(
        'On Mic: Maya Stage'
      );

      // Karaoke song & performer change to Charlie -> official singer remains Maya
      rerender(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={officialSingerPresentation}
          currentSongTitle="Plastic Love"
          currentSingerId="karaoke-charlie"
          currentSingerName="Charlie Track"
        />
      );
      expect(screen.getByTestId('entity-chibi_singer_1')).toHaveTextContent(
        'Maya Stage'
      );
      expect(screen.getByTestId('wall-song-title')).toHaveTextContent(
        '♪ Plastic Love'
      );
      expect(screen.getByTestId('wall-mic-status')).toHaveTextContent(
        'On Mic: Maya Stage'
      );
    });

    it('4-6. applies LiveKit speaking telemetry strictly as a visual overlay without affecting singer ownership', () => {
      // 4. Official singer NOT connected to LiveKit (and another voice user IS speaking)
      const otherSpeakingMap: VirtualRoomVoiceMap = new Map([
        [
          'chat-member-1',
          {
            userId: 'chat-member-1',
            isSpeaking: true,
            isMuted: false,
            connectionState: 'connected',
          },
        ],
      ]);

      const { rerender } = render(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={officialSingerPresentation}
          voiceParticipantsMap={otherSpeakingMap}
          isSingerSpeaking={true} // Legacy Karaoke speaking prop must be ignored in authoritative mode
        />
      );

      const singerDisconnected = screen.getByTestId('entity-chibi_singer_1');
      expect(singerDisconnected).toHaveTextContent('Maya Stage');
      expect(
        singerDisconnected.querySelector('[data-speaking="false"]')
      ).toBeTruthy();
      expect(
        singerDisconnected.querySelector('[data-testid="avatar-speaking-ripple"]')
      ).toBeNull();

      // 5. Official singer joins LiveKit and speaks -> speaking ripple appears
      const singerSpeakingMap: VirtualRoomVoiceMap = new Map([
        [
          'official-singer-1',
          {
            userId: 'official-singer-1',
            isSpeaking: true,
            isMuted: false,
            connectionState: 'connected',
          },
        ],
      ]);

      rerender(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={officialSingerPresentation}
          voiceParticipantsMap={singerSpeakingMap}
        />
      );

      const singerSpeaking = screen.getByTestId('entity-chibi_singer_1');
      expect(
        singerSpeaking.querySelector('[data-speaking="true"]')
      ).toBeTruthy();
      expect(
        singerSpeaking.querySelector('[data-testid="avatar-speaking-ripple"]')
      ).toBeTruthy();

      // 6. Official singer disconnects from LiveKit -> ripple disappears, singer avatar stays on stage
      rerender(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={officialSingerPresentation}
          voiceParticipantsMap={new Map()}
        />
      );

      const singerAfterVoiceDisconnect = screen.getByTestId(
        'entity-chibi_singer_1'
      );
      expect(singerAfterVoiceDisconnect).toBeInTheDocument();
      expect(singerAfterVoiceDisconnect).toHaveTextContent('Maya Stage');
      expect(
        singerAfterVoiceDisconnect.querySelector(
          '[data-testid="avatar-speaking-ripple"]'
        )
      ).toBeNull();
    });
  });

  // =========================================================================
  // C. AUDIENCE VOICE-SLOT ASSIGNMENT & FILTERING
  // =========================================================================
  describe('C. Audience assignment & deduplication', () => {
    it('excludes official singer from audience slots while occupied and restores them upon mic release', () => {
      const voiceMap: VirtualRoomVoiceMap = new Map([
        [
          'user-leo',
          {
            userId: 'user-leo',
            isSpeaking: true,
            isMuted: false,
            connectionState: 'connected',
          },
        ],
        [
          'user-nina',
          {
            userId: 'user-nina',
            isSpeaking: false,
            isMuted: true,
            connectionState: 'connected',
          },
        ],
      ]);

      const leoOccupied: StagePresentation = {
        status: 'occupied',
        singer: {
          userId: 'user-leo',
          username: 'leo',
          displayName: 'Leo Stage',
          avatar: null,
        },
        pendingCount: 0,
      };

      const occupiedEntities = bindVoiceParticipantsToSceneEntities(
        DEFAULT_S1_ROOM_ENTITIES,
        {
          stagePresentation: leoOccupied,
          voiceParticipantsMap: voiceMap,
        }
      );

      const leoBindings = occupiedEntities.filter((e) => e.userId === 'user-leo');
      expect(leoBindings).toHaveLength(1);
      expect(leoBindings[0]?.id).toBe('chibi_singer_1');

      const audience1Occupied = occupiedEntities.find(
        (e) => e.id === 'chibi_audience_1'
      );
      const audience2Occupied = occupiedEntities.find(
        (e) => e.id === 'chibi_vip_audience_2'
      );
      expect(audience1Occupied?.userId).toBe('user-nina');
      expect(audience2Occupied?.userId).toBeUndefined();

      // Release mic -> Leo returns to audience assignment while connected to LiveKit
      const releasedEntities = bindVoiceParticipantsToSceneEntities(
        DEFAULT_S1_ROOM_ENTITIES,
        {
          stagePresentation: EMPTY_STAGE_PRESENTATION,
          voiceParticipantsMap: voiceMap,
        }
      );

      expect(
        releasedEntities.find((e) => e.id === 'chibi_singer_1')
      ).toBeUndefined();
      expect(
        releasedEntities.find((e) => e.id === 'chibi_audience_1')?.userId
      ).toBe('user-leo');
      expect(
        releasedEntities.find((e) => e.id === 'chibi_vip_audience_2')?.userId
      ).toBe('user-nina');
    });
  });

  // =========================================================================
  // D. PREVIEW COMPATIBILITY (/virtual-room-preview)
  // =========================================================================
  describe('D. Preview compatibility', () => {
    it('preserves legacy demo singer when stagePresentation is omitted on /virtual-room-preview', () => {
      render(<VirtualRoomPreviewPage />);

      const demoSinger = screen.getByTestId('entity-chibi_singer_1');
      expect(demoSinger).toBeInTheDocument();
      expect(demoSinger).toHaveTextContent('NeonVocalist');
      expect(
        demoSinger.querySelector('[data-testid="avatar-speaking-ripple"]')
      ).toBeTruthy();
      expect(screen.getByText('Singer: NeonVocalist')).toBeInTheDocument();
    });
  });

  // =========================================================================
  // E. RENDERED DOM Z-INDEX DEPTH ORDERING
  // =========================================================================
  describe('E. Rendered DOM z-index depth ordering', () => {
    it('assigns monotonic DOM z-index placing stage_platform_1 behind mic_stand_1 and chibi_singer_1', () => {
      const occupiedPresentation: StagePresentation = {
        status: 'occupied',
        singer: {
          userId: 'singer-z',
          username: 'z_vocal',
          displayName: 'Z Vocal',
          avatar: null,
        },
        pendingCount: 0,
      };

      render(
        <VirtualRoomExperience
          roomId={ROOM_ID}
          stagePresentation={occupiedPresentation}
        />
      );

      const getZIndex = (testId: string) =>
        Number(screen.getByTestId(testId).style.zIndex);

      const zSpeakerLeft = getZIndex('entity-speaker_left');
      const zStagePlatform = getZIndex('entity-stage_platform_1');
      const zMicStand = getZIndex('entity-mic_stand_1');
      const zSinger = getZIndex('entity-chibi_singer_1');
      const zSpeakerRight = getZIndex('entity-speaker_right');
      const zCoffeeTable = getZIndex('entity-coffee_table_1');
      const zAudienceMain = getZIndex('entity-chibi_audience_1');
      const zSofaMain = getZIndex('entity-sofa_main_1');
      const zSofaVip = getZIndex('entity-sofa_vip_1');

      expect(zSpeakerLeft).toBeLessThan(zStagePlatform);
      expect(zStagePlatform).toBeLessThan(zMicStand);
      expect(zMicStand).toBeLessThan(zSinger);
      expect(zSinger).toBeLessThan(zSpeakerRight);
      expect(zSpeakerRight).toBeLessThan(zCoffeeTable);
      expect(zCoffeeTable).toBeLessThan(zAudienceMain);
      expect(zAudienceMain).toBeLessThan(zSofaMain);
      expect(zSofaMain).toBeLessThan(zSofaVip);
    });
  });
});
