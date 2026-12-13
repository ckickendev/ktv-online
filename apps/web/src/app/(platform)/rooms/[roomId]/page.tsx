'use client';

import React, { useState, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import {
  Mic,
  Users,
  LogOut,
  Crown,
  MessageSquare,
  ListMusic,
  Share2,
  AlertCircle,
  LogIn,
  CheckCircle2,
  Settings,
  Sparkles,
  Lock,
  Unlock,
  Shield,
  Activity,
  X,
  PhoneCall,
  MicOff,
  Paintbrush,
  Info,
  Loader2,
  HelpCircle,
  Tv,
} from 'lucide-react';
import { RoomStatusBadge } from '@/components/shared/room-status-badge';
import { EmptyState } from '@/components/shared/empty-state';
import { LoadingState } from '@/components/shared/loading-state';
import { RoomMemberList } from '@/components/shared/room-member-list';
import { LeaveRoomDialog } from '@/components/rooms/leave-room-dialog';
import { RoomChatPanel } from '@/components/chat/room-chat-panel';
import { RoomActivityTimeline } from '@/components/chat/room-activity-timeline';
import { KickMemberDialog } from '@/components/rooms/kick-member-dialog';
import { TransferHostDialog } from '@/components/rooms/transfer-host-dialog';
import { RoomIdentityDialog } from '@/components/rooms/room-identity-dialog';
import { RoomCustomizationDialog } from '@/components/rooms/room-customization-dialog';
import { InviteFriendsDialog } from '@/components/rooms/invite-friends-dialog';
import { StartSocialSessionDialog, useFriends } from '@/features/friends';
import { RoomGuideDialog } from '@/components/rooms/room-guide-dialog';
import { useOnboarding } from '@/hooks/use-onboarding';
import {
  useJoinRoom,
  useLeaveRoom,
} from '@/hooks/queries/use-room';
import {
  useUpdateRoom,
  useUpdateMemberRole,
  useMuteMember,
  useTransferHost,
  useSetRoomLock,
} from '@/hooks/queries/use-room-mutations';
import { useKickMember } from '@/hooks/queries/use-chat';
import { useAuth } from '@/hooks/use-auth';
import { useRoomState } from '@/hooks/use-room-state';
import { useRoomChat } from '@/hooks/use-room-chat';
import { useVoiceClient, VoiceControls } from '@/features/voice';
import { useRoomAtmosphere } from '@/features/rooms/atmosphere';
import { useUserPreferences } from '@/hooks/queries/use-user-preferences';
import {
  useKaraoke,
  useStageReactions,
  useVirtualGifts,
  KaraokePlayer,
  RoomSongQueue,
  SongSearchDialog,
  GiftSelectorDialog,
} from '@/features/karaoke';
import { VirtualRoomExperience } from '@/features/virtual-room';
import { MicOwnershipBar, useMicOwnership } from '@/features/mic';
import { useRoomSpatial } from '@/features/spatial';
import { toStagePresentation } from '@/features/rooms/adapters';
import { cn } from '@/lib/utils';

export default function RoomDetailPage() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const roomId = params?.roomId as string;

  const { isAuthenticated, user: currentUser } = useAuth();
  const {
    room,
    host,
    members,
    onlineUserIds,
    totalOnline,
    viewer,
    version: roomStateVersion,
    syncStatus,
    connectionStatus,
    isRoomChannelJoined,
    isLoading: isRoomLoading,
    isError: isRoomError,
    errorMessage: roomErrorMessage,
    roomClosedNotice,
    isKicked: stateIsKicked,
    kickedReason: stateKickedReason,
    refreshState,
  } = useRoomState(roomId, { enabled: Boolean(roomId) });

  const joinMutation = useJoinRoom();
  const leaveMutation = useLeaveRoom();

  const [isLeaveDialogOpen, setIsLeaveDialogOpen] = useState(false);
  const [joinErrorMessage, setJoinErrorMessage] = useState<string | null>(null);
  const [leaveErrorMessage, setLeaveErrorMessage] = useState<string | null>(null);

  // Room Identity & Atmosphere Customization Dialogs
  const [isIdentityOpen, setIsIdentityOpen] = useState(false);
  const [isCustomizationOpen, setIsCustomizationOpen] = useState(false);
  const [isInviteOpen, setIsInviteOpen] = useState(false);
  const [isHostSocialStarterOpen, setIsHostSocialStarterOpen] = useState(false);
  const { data: friendsData } = useFriends();
  const acceptedFriends = friendsData?.items || [];
  const { showRoomGuide, dismissRoomGuide, reopenRoomGuide } = useOnboarding();
  const updateRoomMutation = useUpdateRoom();
  const atmosphere = useRoomAtmosphere({ authoritativePreset: room?.atmospherePreset });

  // Desktop sidebar active tab (default to queue for instant entertainment focus)
  const [activeTab, setActiveTab] = useState<'queue' | 'chat' | 'people' | 'activities'>('queue');

  // S1: 2.5D Social Lounge View Mode (defaults to 'virtual' or URL ?view=...)
  const initialView = searchParams?.get('view') === 'stage' ? 'stage' : 'virtual';
  const [roomViewMode, setRoomViewMode] = useState<'virtual' | 'stage'>(initialView);

  // Mobile dedicated slide-over drawer / sheet state
  const [mobileDrawer, setMobileDrawer] = useState<'queue' | 'chat' | 'people' | 'activities' | null>(null);

  const {
    messages: chatMessages,
    activities,
    isLoadingMessages,
    isSending: isSendingChatMessage,
    isKicked,
    kickedReason,
    sendMessage,
    deleteMessage,
    addReaction,
    removeReaction,
  } = useRoomChat(roomId, { enabled: isAuthenticated });

  const voice = useVoiceClient({
    roomId,
    enabled: Boolean(
      roomId &&
        isAuthenticated &&
        viewer?.isMember &&
        room?.status !== 'closed' &&
        !stateIsKicked &&
        !isKicked
    ),
    currentUserId: currentUser?.id,
  });

  const [kickTarget, setKickTarget] = useState<{ userId: string; username: string } | null>(null);
  const kickMutation = useKickMember(roomId);

  const [transferTarget, setTransferTarget] = useState<{
    userId: string;
    username: string;
    displayName?: string | null;
  } | null>(null);

  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const isMember = Boolean(viewer?.isMember);
  const isHost = isMember && viewer?.role === 'host';
  const isModerator = isMember && viewer?.role === 'moderator';

  // Sprint 3.8 Moderation Mutations
  const updateRoleMutation = useUpdateMemberRole(roomId);
  const muteMemberMutation = useMuteMember(roomId);
  const transferHostMutation = useTransferHost(roomId);
  const setRoomLockMutation = useSetRoomLock(roomId);

  const karaoke = useKaraoke(roomId, {
    enabled: Boolean(roomId),
    currentUserId: currentUser?.id,
    isHost,
    isModerator,
    isMember,
    roomStatus: room?.status,
  });

  // S3: Authoritative Virtual Microphone Ownership & Singer Experience
  const mic = useMicOwnership({
    roomId,
    enabled: Boolean(
      roomId &&
        room?.status !== 'closed' &&
        !stateIsKicked &&
        !isKicked
    ),
    currentUserId: currentUser?.id,
    isRoomChannelJoined,
    connectionStatus,
    isMember,
    isHost,
    isMuted: Boolean(viewer?.isMuted),
  });

  // S3.5.2: Room-level scene presentation projection (always explicit; never undefined in production)
  const stagePresentation = useMemo(
    () =>
      toStagePresentation({
        state: mic.state,
        currentSinger: mic.currentSinger,
        currentSingerId: mic.currentSingerId,
        pendingRequests: mic.pendingRequests,
        ownershipVersion: mic.ownershipVersion,
        isInitialized: mic.isInitialized,
      }),
    [
      mic.state,
      mic.currentSinger,
      mic.currentSingerId,
      mic.pendingRequests,
      mic.ownershipVersion,
      mic.isInitialized,
    ]
  );

  // S4.4: Single-mount authoritative multiplayer spatial controller (independent from Mic & LiveKit)
  const spatial = useRoomSpatial({
    roomId,
    enabled: Boolean(
      roomId &&
        isAuthenticated &&
        isMember &&
        room?.status !== 'closed' &&
        !stateIsKicked &&
        !isKicked
    ),
    currentUserId: currentUser?.id,
    isRoomChannelJoined,
    connectionStatus,
    isMember,
    members,
  });

  // Real-time Stage Audience Reactions (Sprint 3.3)
  const stageReactions = useStageReactions(roomId, {
    enabled: Boolean(
      roomId &&
        isAuthenticated &&
        viewer?.isMember &&
        room?.status !== 'closed' &&
        !stateIsKicked &&
        !isKicked
    ),
    currentUserId: currentUser?.id,
  });

  // Reset stage audience cheer counter whenever song changes (Sprint 5.5)
  const currentSongId = karaoke.playback?.currentItem?.id;
  React.useEffect(() => {
    stageReactions.resetCheerCount();
  }, [currentSongId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Real-time Virtual Gifts & Performer Appreciation (Sprint 3.4)
  const [isGiftSelectorOpen, setIsGiftSelectorOpen] = useState(false);
  const virtualGifts = useVirtualGifts(roomId, {
    enabled: Boolean(
      roomId &&
        isAuthenticated &&
        viewer?.isMember &&
        room?.status !== 'closed' &&
        !stateIsKicked &&
        !isKicked
    ),
    currentUserId: currentUser?.id,
  });

  // Personal Karaoke Viewing Preferences (Sprint 3.5)
  const { preferences: userPreferences } = useUserPreferences();

  // Authoritative LiveKit Voice speaking & connection detection for stage performer
  const currentSingerId = karaoke.currentSinger?.id || karaoke.currentSingerId;
  const currentSingerParticipant = voice.participants.find(
    (p) => p.userId === currentSingerId
  );
  const isSingerSpeaking = Boolean(
    (voice.isConnected && currentUser?.id === currentSingerId && voice.isSpeaking) ||
      currentSingerParticipant?.isSpeaking
  );
  const isSingerVoiceConnected = Boolean(
    (voice.isConnected && currentUser?.id === currentSingerId) ||
      currentSingerParticipant
  );
  const isSingerMuted = Boolean(
    (voice.isConnected && currentUser?.id === currentSingerId && voice.isMuted) ||
      currentSingerParticipant?.isMuted
  );

  const handleOpenEqModal = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ktv_open_audio_settings'));
    }
  }, []);

  const handleJoin = async () => {
    setJoinErrorMessage(null);
    try {
      const rawInvitationId = searchParams?.get('invitationId')?.trim();
      const rawInviteToken = searchParams?.get('inviteToken')?.trim();

      // Enforce client credential precedence: invitationId takes precedence as sole credential
      const invitationId = rawInvitationId ? rawInvitationId : undefined;
      const inviteToken = invitationId ? undefined : (rawInviteToken ? rawInviteToken : undefined);

      await joinMutation.mutateAsync({ roomId, invitationId, inviteToken });
      refreshState();
    } catch (err: unknown) {
      const errorMsg =
        err instanceof Error
          ? err.message
          : 'Unable to join lounge. Please check availability and try again.';
      setJoinErrorMessage(errorMsg);
    }
  };

  const handleLeaveConfirm = async () => {
    setLeaveErrorMessage(null);
    try {
      await voice.leaveVoice();
      await leaveMutation.mutateAsync(roomId);
      setIsLeaveDialogOpen(false);
      refreshState();
    } catch (err: unknown) {
      const errorMsg =
        err instanceof Error ? err.message : 'Unable to leave lounge. Please try again.';
      setLeaveErrorMessage(errorMsg);
    }
  };

  const handleToggleLock = async () => {
    if (!room) return;
    try {
      await setRoomLockMutation.mutateAsync(!room.isLocked);
      refreshState();
    } catch (err: unknown) {
      console.error('Failed to toggle room lock:', err);
    }
  };

  const handleMuteMember = async (targetUserId: string, _username: string, shouldMute: boolean) => {
    try {
      await muteMemberMutation.mutateAsync({
        userId: targetUserId,
        isMuted: shouldMute,
      });
      refreshState();
    } catch (err: unknown) {
      console.error(`Failed to ${shouldMute ? 'mute' : 'unmute'} member:`, err);
    }
  };

  const handleUpdateRole = async (targetUserId: string, _username: string, newRole: 'moderator' | 'member') => {
    try {
      await updateRoleMutation.mutateAsync({
        userId: targetUserId,
        role: newRole,
      });
      refreshState();
    } catch (err: unknown) {
      console.error(`Failed to update role to ${newRole}:`, err);
    }
  };

  const handleTransferHost = (targetUserId: string, targetUsername: string, displayName?: string | null) => {
    setTransferTarget({ userId: targetUserId, username: targetUsername, displayName });
  };

  const handleConfirmTransferHost = async () => {
    if (!transferTarget) return;
    try {
      await transferHostMutation.mutateAsync({ newHostUserId: transferTarget.userId });
      setTransferTarget(null);
      refreshState();
    } catch (err: unknown) {
      console.error('Failed to transfer host ownership:', err);
      throw err;
    }
  };

  if (isRoomLoading) {
    return (
      <div className="flex-1 flex items-center justify-center py-20 bg-[#07090f]">
        <LoadingState message="Connecting to karaoke lounge & audio channels..." />
      </div>
    );
  }

  if (isRoomError || !room) {
    return (
      <div className="flex-1 flex items-center justify-center py-20 bg-[#07090f]">
        <EmptyState
          icon={AlertCircle}
          title="Lounge Not Found"
          description={
            roomErrorMessage || 'The requested karaoke lounge could not be loaded or has been closed.'
          }
          action={{
            label: 'Back to Lounges',
            onClick: () => {
              router.push('/rooms');
            },
          }}
        />
      </div>
    );
  }

  const isClosed = room.status === 'closed' || Boolean(roomClosedNotice);
  const isFull = (room.currentParticipantsCount ?? 0) >= room.capacity;
  const isPrivate = room.visibility === 'private';
  const effectiveIsKicked = isKicked || stateIsKicked;
  const effectiveKickedReason = kickedReason || stateKickedReason;
  const totalQueueCount = (karaoke.currentItem ? 1 : 0) + (karaoke.queue?.items?.length || 0);

  return (
    <div
      className={cn(
        'flex-1 flex flex-col overflow-x-hidden min-h-screen text-slate-100 transition-colors duration-500 relative',
        atmosphere.activeConfig.styles.rootBackground
      )}
    >
      {/* Ambient Atmosphere Spotlight Glow */}
      <div
        className={cn(
          'absolute top-0 left-0 right-0 h-[450px] pointer-events-none transition-opacity duration-700 z-0',
          atmosphere.activeConfig.styles.ambientGlow
        )}
      />

      {/* Zone 1: Persistent Room Header & Voice Lounge Bar */}
      <header className="border-b border-white/10 bg-[#0b0e19]/95 backdrop-blur-md px-3 sm:px-5 py-2.5 sticky top-0 z-30 shadow-md">
        <div className="max-w-[1600px] mx-auto flex flex-wrap items-center justify-between gap-3">
          {/* Left: Lounge Info & Identity */}
          <div className="flex items-center gap-2.5 min-w-0">
            <Link
              href="/rooms"
              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white transition-colors shrink-0"
              title="Back to Lounges"
            >
              <LogOut className="w-4 h-4" />
            </Link>

            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  data-testid="room-identity-info-trigger"
                  onClick={() => setIsIdentityOpen(true)}
                  className="font-bold text-white text-sm sm:text-base tracking-tight truncate max-w-[180px] sm:max-w-xs md:max-w-md hover:text-violet-300 transition-colors flex items-center gap-1.5 text-left"
                  title="View Lounge Identity & Details"
                >
                  <span className="truncate">{room.name}</span>
                  <Info className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                </button>
                <RoomStatusBadge status={room.status} />
                {room.isLocked && (
                  <span
                    data-testid="room-locked-indicator"
                    className="inline-flex items-center gap-1 text-[10px] font-semibold text-rose-300 bg-rose-500/10 border border-rose-500/30 px-1.5 py-0.5 rounded-md shrink-0"
                    title="Lounge is locked to new participants"
                  >
                    <Lock className="w-2.5 h-2.5 text-rose-400" />
                    Locked
                  </span>
                )}
                {isPrivate && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-400 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded-md shrink-0">
                    <Lock className="w-2.5 h-2.5" />
                    Private
                  </span>
                )}
                <span className="hidden sm:inline-block text-[10px] font-semibold text-cyan-400 uppercase tracking-wide bg-cyan-500/10 border border-cyan-500/20 px-1.5 py-0.5 rounded-md shrink-0">
                  {room.category}
                </span>
                <button
                  type="button"
                  data-testid="header-atmosphere-badge"
                  onClick={() => setIsIdentityOpen(true)}
                  className={cn(
                    'hidden xs:inline-flex items-center gap-1 text-[10px] font-semibold border px-2 py-0.5 rounded-full shrink-0 transition-transform active:scale-95',
                    atmosphere.activeConfig.styles.badgeClass
                  )}
                  title={`Lounge Atmosphere: ${atmosphere.activeConfig.name}`}
                >
                  <Sparkles className="w-2.5 h-2.5" />
                  <span>{atmosphere.activeConfig.name}</span>
                </button>
              </div>
              {room.description && (
                <p className="text-[11px] text-slate-400 hidden md:block truncate max-w-sm">
                  {room.description}
                </p>
              )}
            </div>
          </div>

          {/* Right: Telemetry, Persistent Voice Bar & Lounge Controls */}
          <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap">
            {/* Participant Capacity Counter */}
            <div
              data-testid="room-capacity-counter"
              className="flex items-center gap-1 text-xs text-slate-300 px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/5"
              title={`Occupancy: ${room.currentParticipantsCount ?? 0} of ${room.capacity}`}
            >
              <Users className="w-3.5 h-3.5 text-violet-400 shrink-0" />
              <span className="font-semibold text-white">{room.currentParticipantsCount ?? 0}</span>
              <span className="text-slate-500">/</span>
              <span>{room.capacity}</span>
              {isFull && (
                <span className="ml-1 text-[9px] font-bold uppercase text-amber-400 bg-amber-500/15 px-1 py-0.2 rounded">
                  Full
                </span>
              )}
            </div>

            {/* Realtime Socket Sync Status Pill */}
            <div
              data-testid="realtime-status-pill"
              className={cn(
                'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors',
                syncStatus === 'synced' && connectionStatus === 'connected' && 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30',
                (syncStatus === 'initializing' || connectionStatus === 'connecting') && 'bg-cyan-500/10 text-cyan-400 border-cyan-500/30',
                (syncStatus === 'reconnecting' || connectionStatus === 'reconnecting') && 'bg-amber-500/10 text-amber-400 border-amber-500/30 animate-pulse',
                syncStatus === 'desynchronized' && 'bg-amber-500/10 text-amber-300 border-amber-500/30 animate-pulse',
                (connectionStatus === 'disconnected' || connectionStatus === 'error') &&
                  'bg-white/5 text-slate-400 border-white/5'
              )}
              title={`Realtime presence: ${connectionStatus} (v${roomStateVersion}, ${syncStatus})`}
            >
              <span
                className={cn(
                  'w-2 h-2 rounded-full shrink-0',
                  syncStatus === 'synced' && connectionStatus === 'connected' && 'bg-emerald-400 shadow-sm shadow-emerald-400/50',
                  (syncStatus === 'initializing' || connectionStatus === 'connecting') && 'bg-cyan-400 animate-ping',
                  (syncStatus === 'reconnecting' || connectionStatus === 'reconnecting') && 'bg-amber-400 animate-bounce',
                  syncStatus === 'desynchronized' && 'bg-amber-400 animate-pulse',
                  (connectionStatus === 'disconnected' || connectionStatus === 'error') && 'bg-slate-500'
                )}
              />
              <span className="hidden sm:inline capitalize">
                {syncStatus === 'desynchronized' ? 'Re-syncing...' : connectionStatus}
              </span>
              {connectionStatus === 'connected' && <span>({totalOnline})</span>}
            </div>

            {/* LiveKit Voice Header Badge */}
            {voice.isConnected && (
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent('ktv_open_audio_settings'))}
                data-testid="header-voice-indicator"
                className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/20 transition-colors cursor-pointer"
                title={`LiveKit Voice: connected (${voice.participants.length} in voice). Click to open Singer Studio.`}
              >
                <Mic className={cn('w-3.5 h-3.5', voice.isSpeaking && 'animate-pulse text-emerald-300')} />
                <span>Voice ({voice.participants.length})</span>
              </button>
            )}

            {/* Persistent Voice Controls Bar (Workstream G) */}
            <VoiceControls
              variant="bar"
              connectionState={voice.connectionState}
              isConnected={voice.isConnected}
              isConnecting={voice.isConnecting}
              isMuted={voice.isMuted}
              isSpeaking={voice.isSpeaking}
              isAudioBlocked={voice.isAudioBlocked}
              errorMessage={voice.errorMessage}
              audioDevices={voice.audioDevices}
              activeDeviceId={voice.activeDeviceId}
              isRoomMember={isMember}
              isServerMuted={Boolean(viewer?.isMuted)}
              onJoinVoice={voice.joinVoice}
              onLeaveVoice={voice.leaveVoice}
              onToggleMute={voice.toggleMute}
              onUnlockAudio={voice.unlockAudio}
              onSwitchDevice={voice.switchDevice}
              audioInputDevices={voice.audioInputDevices}
              activeAudioInputId={voice.activeAudioInputId}
              permissionState={voice.permissionState}
              capturePreferences={voice.capturePreferences}
              onUpdateCapturePreferences={voice.updateCapturePreferences}
              audioOutputDevices={voice.audioOutputDevices}
              activeAudioOutputId={voice.activeAudioOutputId}
              isOutputSelectionSupported={voice.isOutputSelectionSupported}
              onSwitchAudioInputDevice={voice.switchAudioInputDevice}
              onSwitchAudioOutputDevice={voice.switchAudioOutputDevice}
            />

            {/* Host Controls or Member Leave Room Button */}
            {isMember ? (
              <div className="flex items-center gap-1.5">
                {isHost ? (
                  <div className="flex items-center gap-1.5">
                    <span
                      data-testid="host-status-indicator"
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold bg-amber-500/10 text-amber-300 border border-amber-500/30"
                    >
                      <Crown className="w-3.5 h-3.5 fill-amber-300" />
                      Host
                    </span>
                    <button
                      type="button"
                      data-testid="toggle-room-lock-button"
                      onClick={handleToggleLock}
                      disabled={setRoomLockMutation.isPending}
                      className={cn(
                        'flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-all active:scale-95',
                        room.isLocked
                          ? 'bg-rose-500/20 text-rose-200 border-rose-500/40 hover:bg-rose-500/30'
                          : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10'
                      )}
                      title={room.isLocked ? 'Unlock lounge to allow new participants' : 'Lock lounge to prevent new participants from joining'}
                    >
                      {room.isLocked ? <Lock className="w-3.5 h-3.5 text-rose-400" /> : <Unlock className="w-3.5 h-3.5 text-slate-400" />}
                      <span className="hidden md:inline">{room.isLocked ? 'Unlock' : 'Lock'}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="customize-atmosphere-button"
                      onClick={() => setIsCustomizationOpen(true)}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-violet-600/20 hover:bg-violet-600/30 text-violet-200 text-xs font-semibold border border-violet-500/30 transition-all active:scale-95"
                      title="Customize Lounge Atmosphere"
                    >
                      <Paintbrush className="w-3.5 h-3.5" />
                      <span className="hidden md:inline">Vibe</span>
                    </button>
                    <button
                      type="button"
                      data-testid="invite-friends-header-button"
                      onClick={() => setIsHostSocialStarterOpen(true)}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 text-xs font-semibold border border-cyan-500/30 transition-all active:scale-95"
                      title="Invite Friends to Lounge"
                    >
                      <Share2 className="w-3.5 h-3.5 text-cyan-400" />
                      <span className="hidden md:inline">Invite</span>
                    </button>
                    <Link
                      href="/my-rooms"
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium border border-white/10 transition-colors"
                      title="Manage Lounge"
                    >
                      <Settings className="w-3.5 h-3.5" />
                      <span className="hidden md:inline">Settings</span>
                    </Link>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    {isModerator && (
                      <span
                        data-testid="moderator-status-indicator"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-semibold bg-sky-500/10 text-sky-300 border border-sky-500/30"
                      >
                        <Shield className="w-3.5 h-3.5 fill-sky-300" />
                        Mod
                      </span>
                    )}
                    <button
                      type="button"
                      data-testid="leave-room-button"
                      onClick={() => setIsLeaveDialogOpen(true)}
                      disabled={leaveMutation.isPending}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-xs font-medium border border-rose-500/30 transition-colors disabled:opacity-50"
                      title="Leave karaoke room"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Leave Lounge</span>
                    </button>
                  </div>
                )}
              </div>
            ) : null}

            {/* Share / Invite Button */}
            <button
              onClick={() => (isHost ? setIsHostSocialStarterOpen(true) : setIsInviteOpen(true))}
              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white transition-colors border border-white/5"
              title="Invite friends or share lounge"
            >
              <Share2 className="w-3.5 h-3.5" />
            </button>

            {/* Lounge Guide / Quick Tips Button */}
            <button
              type="button"
              onClick={reopenRoomGuide}
              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white transition-colors border border-white/5"
              title="Lounge Quick Guide & Tips"
            >
              <HelpCircle className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Room Closed Notification Alert */}
      {roomClosedNotice && (
        <div className="max-w-[1600px] w-full mx-auto px-4 pt-3">
          <div
            data-testid="room-closed-alert"
            className="p-3.5 rounded-2xl border border-rose-500/30 bg-rose-950/40 flex items-center justify-between gap-3 text-rose-200 shadow-lg shadow-rose-950/50"
          >
            <div className="flex items-center gap-2.5">
              <AlertCircle className="w-5 h-5 text-rose-400 shrink-0" />
              <div>
                <h4 className="text-xs sm:text-sm font-semibold text-white">Lounge Closed</h4>
                <p className="text-xs text-rose-300">{roomClosedNotice}</p>
              </div>
            </div>
            <button
              onClick={() => router.push('/rooms')}
              className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition-colors shrink-0"
            >
              Back to Lounges
            </button>
          </div>
        </div>
      )}

      {/* Kicked by Host Notification Banner */}
      {effectiveIsKicked && (
        <div className="bg-rose-500/20 border-b border-rose-500/40 px-4 py-2.5 flex items-center justify-between text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>
              <strong>Removed by Host:</strong> {effectiveKickedReason || 'You were removed from this room by the host.'}
            </span>
          </div>
          <button
            onClick={() => router.push('/rooms')}
            className="px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded-lg font-semibold transition-colors"
          >
            Return to Lobby
          </button>
        </div>
      )}

      {/* Muted by Moderation Notification Banner */}
      {viewer?.isMuted && !effectiveIsKicked && (
        <div
          data-testid="viewer-muted-banner"
          className="bg-amber-500/20 border-b border-amber-500/40 px-4 py-2.5 flex items-center justify-between text-xs text-amber-200"
        >
          <div className="flex items-center gap-2">
            <MicOff className="w-4 h-4 text-amber-400 shrink-0" />
            <span>
              <strong>Microphone Muted:</strong> You have been muted by room moderation. You cannot speak until unmuted by the host or a moderator.
            </span>
          </div>
        </div>
      )}

      {/* Main Lounge Viewport (Desktop 3-Zone Composition: Stage ~68% Width + Sidebar ~32% Width) */}
      <main className="flex-1 max-w-[1600px] w-full mx-auto p-3 sm:p-4 flex flex-col lg:grid lg:grid-cols-12 gap-4 pb-24 lg:pb-4 min-h-0">
        {/* Zone 2: Main Karaoke Stage Area (Col 8) — Greatest Visual Weight */}
        <div className="lg:col-span-8 flex flex-col gap-3 min-h-0">
          {/* Guest / Non-member Step Onto Stage Callout */}
          {!isMember && (
            <div
              data-testid="join-lounge-banner"
              className="glass-panel p-4 sm:p-5 rounded-2xl border border-violet-500/30 bg-gradient-to-br from-violet-950/40 via-[#0e121e] to-cyan-950/20 space-y-3 shadow-xl shadow-violet-950/30"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-cyan-400" />
                    <h2 className="text-sm sm:text-base font-bold text-white tracking-wide">
                      Welcome to {room.name}
                    </h2>
                  </div>
                  <p className="text-xs text-slate-300 leading-relaxed max-w-xl">
                    Step up to the mic, queue your favorite tracks, and sing along with friends in real time.
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <span className="text-xs font-semibold text-slate-300 block">
                    Capacity: {room.currentParticipantsCount ?? 0}/{room.capacity}
                  </span>
                  <span className="text-[10px] text-slate-400">
                    Host: {host?.username ?? 'Lounge Host'}
                  </span>
                </div>
              </div>

              {joinErrorMessage && (
                <div
                  data-testid="join-error-alert"
                  className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/25 text-xs text-rose-300 flex items-center gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                  <span>{joinErrorMessage}</span>
                </div>
              )}

              {/* Action based on room capacity and status */}
              {isClosed ? (
                <div
                  data-testid="room-closed-notice"
                  className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-300 flex items-center justify-between"
                >
                  <span>This lounge is closed and is no longer accepting new singers.</span>
                  <Link
                    href="/rooms"
                    className="text-xs font-semibold text-amber-400 hover:underline ml-2 shrink-0"
                  >
                    Browse Lounges
                  </Link>
                </div>
              ) : isFull ? (
                <div
                  data-testid="room-full-notice"
                  className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-300 flex items-center justify-between"
                >
                  <span>This lounge is currently at full capacity ({room.capacity}/{room.capacity}).</span>
                  <button
                    disabled
                    data-testid="join-room-button-disabled"
                    className="px-4 py-2 rounded-xl bg-white/5 text-slate-500 text-xs font-semibold cursor-not-allowed border border-white/5"
                  >
                    Lounge Full
                  </button>
                </div>
              ) : room.isLocked ? (
                <div
                  data-testid="room-locked-notice"
                  className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/25 text-xs text-rose-300 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2">
                    <Lock className="w-4 h-4 text-rose-400 shrink-0" />
                    <span>This lounge has been locked by the host and is not accepting new participants.</span>
                  </div>
                  <button
                    disabled
                    data-testid="join-room-button-locked"
                    className="px-4 py-2 rounded-xl bg-white/5 text-slate-500 text-xs font-semibold cursor-not-allowed border border-white/5 shrink-0"
                  >
                    Lounge Locked
                  </button>
                </div>
              ) : !isAuthenticated ? (
                <div className="flex items-center justify-between pt-1">
                  <span className="text-xs text-slate-400">
                    Sign in to participate and step onto the stage.
                  </span>
                  <Link
                    href={`/login?redirect=/rooms/${roomId}`}
                    data-testid="join-login-button"
                    className="flex items-center gap-2 px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 to-cyan-500 hover:from-violet-500 hover:to-cyan-400 text-white text-xs font-semibold shadow-lg shadow-violet-600/25 transition-all"
                  >
                    <LogIn className="w-3.5 h-3.5" />
                    <span>Sign in to Join</span>
                  </Link>
                </div>
              ) : (
                <div className="flex items-center justify-between pt-1">
                  <div className="text-xs text-slate-400 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Slot available for you</span>
                  </div>
                  <button
                    type="button"
                    data-testid="join-room-button"
                    onClick={handleJoin}
                    disabled={joinMutation.isPending}
                    className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-violet-600 to-cyan-500 hover:from-violet-500 hover:to-cyan-400 text-white text-xs font-semibold shadow-lg shadow-violet-600/25 transition-all disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{joinMutation.isPending ? 'Joining Stage...' : 'Join Lounge'}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {leaveErrorMessage && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/25 text-xs text-rose-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{leaveErrorMessage}</span>
            </div>
          )}

          {/* S3: Official Virtual Stage Microphone Ownership Bar (Visible in both 2.5D & Stage modes) */}
          <MicOwnershipBar
            state={mic.state}
            currentSinger={mic.currentSinger}
            currentUserId={currentUser?.id}
            pendingRequests={mic.pendingRequests}
            isInitialized={mic.isInitialized}
            isLoading={mic.isLoading}
            isSocketRoomReady={mic.isSocketRoomReady}
            isMember={isMember}
            isHost={isHost}
            isMuted={Boolean(viewer?.isMuted)}
            isCurrentSinger={mic.isCurrentSinger}
            myQueuePosition={mic.myQueuePosition}
            isQueueFull={mic.isQueueFull}
            isVoiceConnected={voice.isConnected}
            isVoiceMuted={voice.isMuted}
            actionStatus={mic.actionStatus}
            actingTargetUserId={mic.actingTargetUserId}
            canReleaseMic={mic.canReleaseMic}
            canForceRelease={mic.canForceRelease}
            errorMessage={mic.errorMessage}
            lastNotice={mic.lastNotice}
            onRequestMic={mic.requestMic}
            onCancelRequest={mic.cancelRequest}
            onApproveRequest={mic.approveRequest}
            onRejectRequest={mic.rejectRequest}
            onReleaseMic={mic.releaseMic}
            onForceReleaseMic={mic.forceReleaseMic}
            onClearError={mic.clearError}
            onClearNotice={mic.clearNotice}
          />

          {/* S1: 2.5D Social Virtual Room Presentation & Mode Switcher */}
          <div
            data-testid="room-view-mode-switcher"
            className="flex items-center justify-between gap-2 p-1.5 rounded-2xl bg-[#090c17]/90 border border-white/10 backdrop-blur-md mb-1 shrink-0 shadow-lg"
          >
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="view-mode-virtual-btn"
                onClick={() => setRoomViewMode('virtual')}
                className={cn(
                  'flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all',
                  roomViewMode === 'virtual'
                    ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/50'
                    : 'text-slate-400 hover:text-white hover:bg-white/5'
                )}
                title="Switch to 2.5D Social Lounge"
              >
                <Sparkles className="w-3.5 h-3.5 text-cyan-300" />
                <span>2.5D Lounge View</span>
              </button>

              <button
                type="button"
                data-testid="view-mode-stage-btn"
                onClick={() => setRoomViewMode('stage')}
                className={cn(
                  'flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all',
                  roomViewMode === 'stage'
                    ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/50'
                    : 'text-slate-400 hover:text-white hover:bg-white/5'
                )}
                title="Switch to Full Screen Stage Player"
              >
                <Tv className="w-3.5 h-3.5" />
                <span>Stage Player View</span>
              </button>
            </div>

            <div className="flex items-center gap-2 pr-1">
              <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/20 text-[10px] font-mono text-emerald-400 font-medium">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                S1 Scene Engine
              </span>
            </div>
          </div>

          {/* Virtual Room Experience Presentation (Active in 'virtual' mode) */}
          {roomViewMode === 'virtual' && (
            <VirtualRoomExperience
              roomId={roomId}
              roomName={room.name}
              stagePresentation={stagePresentation}
              spatial={isMember ? spatial.sceneBinding : undefined}
              currentSongTitle={karaoke.playback?.currentItem?.song?.title}
              voiceParticipantsMap={voice.voiceAdapterMap}
              atmospherePreset={room.atmospherePreset}
            />
          )}

          {/* Realtime Server-Authoritative Karaoke Stage & Player */}
          <KaraokePlayer
            playback={karaoke.playback}
            currentPositionMs={karaoke.currentPositionMs}
            isCurrentSinger={karaoke.isCurrentSinger}
            isNextUpSinger={karaoke.isNextUpSinger}
            currentSingerName={karaoke.currentSingerName}
            currentSinger={karaoke.currentSinger}
            currentRequester={karaoke.currentRequester}
            nextUpItem={karaoke.nextUpItem}
            nextSinger={karaoke.nextSinger}
            nextRequester={karaoke.nextRequester}
            performerState={karaoke.currentPerformerState}
            isSingerSpeaking={isSingerSpeaking}
            isSingerVoiceConnected={isSingerVoiceConnected}
            isSingerMuted={isSingerMuted}
            canControlPlayback={karaoke.canControlPlayback}
            isMutating={karaoke.isMutating}
            onPlay={karaoke.play}
            onPause={karaoke.pause}
            onSkip={karaoke.skip}
            onStop={karaoke.stop}
            onSeek={karaoke.seek}
            onOpenSearch={() => setIsSearchOpen(true)}
            onOpenEqSettings={handleOpenEqModal}
            atmosphereStyles={atmosphere.activeConfig.styles}
            onSendReaction={stageReactions.sendReaction}
            activeReactions={stageReactions.particles}
            cheerCount={stageReactions.cheerCount}
            prefersReducedMotion={stageReactions.prefersReducedMotion}
            activeGifts={virtualGifts.activeGifts}
            onOpenGiftSelector={() => setIsGiftSelectorOpen(true)}
            lyricsFontSize={userPreferences.lyricsFontSize}
            visualEffectsIntensity={userPreferences.visualEffectsIntensity}
            showReactions={userPreferences.showReactions}
            showGifts={userPreferences.showGifts}
          />
        </div>

        {/* Zone 3: Supporting Lounge Sidebar (Col 4 on Desktop, Drawer on Mobile) */}
        <aside
          className={cn(
            'hidden lg:flex lg:col-span-4 flex-col glass-panel rounded-3xl p-4 min-h-[580px] h-full shadow-2xl transition-all duration-300',
            atmosphere.activeConfig.styles.panelBackground,
            atmosphere.activeConfig.styles.panelBorder
          )}
        >
          {/* Navigation Tabs */}
          <nav aria-label="Lounge sidebar tabs" className="flex items-center gap-1 p-1 rounded-2xl bg-black/50 border border-white/5 mb-3.5 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('queue')}
              className={cn(
                'flex-1 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-all',
                activeTab === 'queue'
                  ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/50'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              <ListMusic className="w-3.5 h-3.5" />
              <span>Queue ({totalQueueCount})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('chat')}
              className={cn(
                'flex-1 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-all',
                activeTab === 'chat'
                  ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/50'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span>Chat ({chatMessages.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('people')}
              className={cn(
                'flex-1 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-all',
                activeTab === 'people'
                  ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/50'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              <Users className="w-3.5 h-3.5" />
              <span>People ({members?.length || 0})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('activities')}
              className={cn(
                'p-2 rounded-xl text-xs font-semibold flex items-center justify-center transition-all',
                activeTab === 'activities'
                  ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/50'
                  : 'text-slate-400 hover:text-white'
              )}
              title="Room Activity Feed"
            >
              <Activity className="w-3.5 h-3.5" />
            </button>
          </nav>

          {/* Active Tab Panel Body */}
          <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            {activeTab === 'queue' && (
              <div className="flex-1 flex flex-col min-h-0 h-full">
                <RoomSongQueue
                  queue={karaoke.queue}
                  currentItem={karaoke.currentItem}
                  currentUserId={currentUser?.id}
                  isHost={Boolean(isHost || isModerator)}
                  canAddSongs={karaoke.canAddSongs}
                  isMutating={karaoke.isMutating}
                  onRemove={karaoke.removeFromQueue}
                  onReorder={karaoke.reorderQueue}
                  onOpenSearch={() => setIsSearchOpen(true)}
                  className="h-full"
                />
              </div>
            )}

            {activeTab === 'chat' && (
              <div className="flex-1 flex flex-col min-h-0 h-full">
                <RoomChatPanel
                  messages={chatMessages}
                  isLoading={isLoadingMessages}
                  isSending={isSendingChatMessage}
                  isHost={isHost}
                  currentUserId={currentUser?.id}
                  isChatEnabled={room.isChatEnabled !== false}
                  onSendMessage={sendMessage}
                  onDeleteMessage={deleteMessage}
                  onAddReaction={addReaction}
                  onRemoveReaction={removeReaction}
                />
              </div>
            )}

            {activeTab === 'people' && (
              <div className="flex-1 flex flex-col min-h-0 h-full">
                {isHost && (
                  <div className="p-3 border-b border-white/5 bg-white/[0.02] shrink-0">
                    <button
                      type="button"
                      data-testid="lounge-host-invite-friends-button"
                      onClick={() => setIsHostSocialStarterOpen(true)}
                      className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-gradient-to-r from-violet-600 to-fuchsia-600 hover:from-violet-500 hover:to-fuchsia-500 text-white text-xs font-bold shadow-md shadow-violet-600/20 transition-all active:scale-95"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Invite Friends to Lounge</span>
                    </button>
                  </div>
                )}
                <RoomMemberList
                  roomId={roomId}
                  currentUserId={currentUser?.id}
                  members={members}
                  onlineUserIds={onlineUserIds}
                  isHost={isHost}
                  isModerator={isModerator}
                  onKickMember={(userId, username) => setKickTarget({ userId, username })}
                  onMuteMember={handleMuteMember}
                  onUpdateRole={handleUpdateRole}
                  onTransferHost={handleTransferHost}
                  onRefresh={refreshState}
                  voiceParticipants={voice.participants}
                  currentSingerName={karaoke.currentSingerName}
                  currentSingerUserId={karaoke.currentItem?.requestedBy.id}
                  officialSingerUserId={mic.currentSingerId}
                  pendingMicRequests={mic.pendingRequests}
                  className="h-full border-0 bg-transparent p-0"
                />
              </div>
            )}

            {activeTab === 'activities' && (
              <div className="flex-1 flex flex-col min-h-0 h-full">
                <RoomActivityTimeline activities={activities} />
              </div>
            )}
          </div>
        </aside>
      </main>

      {/* Mobile Fixed Bottom Navigation Dock (Workstream B Mobile Architecture) */}
      <nav aria-label="Mobile lounge dock" className="lg:hidden fixed bottom-0 inset-x-0 bg-[#0b0e19]/95 backdrop-blur-xl border-t border-white/10 px-3 py-1.5 z-30 flex items-center justify-around pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-2xl">
        {/* Quick Mic Mute / Voice Connect */}
        <button
          type="button"
          data-testid="mobile-dock-voice-btn"
          onClick={() => {
            if (!voice.isConnected) {
              voice.joinVoice();
            } else if (!viewer?.isMuted) {
              voice.toggleMute();
            }
          }}
          disabled={!isMember || voice.isConnecting || Boolean(voice.isConnected && viewer?.isMuted)}
          className={cn(
            'flex flex-col items-center justify-center gap-1 min-h-[44px] min-w-[44px] p-1 rounded-xl text-[10px] font-semibold transition-all',
            voice.isConnected
              ? viewer?.isMuted
                ? 'text-rose-400 opacity-90'
                : voice.isMuted
                ? 'text-rose-400'
                : voice.isSpeaking
                ? 'text-emerald-300 animate-pulse'
                : 'text-emerald-400'
              : 'text-slate-400'
          )}
          title={
            viewer?.isMuted
              ? 'Microphone muted by room moderation'
              : voice.isConnected
              ? voice.isMuted
                ? 'Unmute mic'
                : 'Mute mic'
              : 'Join voice'
          }
        >
          {voice.isConnecting ? (
            <Loader2 className="w-5 h-5 animate-spin text-cyan-400" />
          ) : voice.isConnected ? (
            viewer?.isMuted || voice.isMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />
          ) : (
            <PhoneCall className="w-5 h-5" />
          )}
          <span>
            {voice.isConnecting
              ? 'Connecting'
              : voice.isConnected
              ? viewer?.isMuted
                ? 'Muted (Mod)'
                : voice.isMuted
                ? 'Muted'
                : 'Speaking'
              : 'Voice'}
          </span>
        </button>

        {/* Queue Drawer Button */}
        <button
          type="button"
          data-testid="mobile-dock-queue-btn"
          onClick={() => setMobileDrawer('queue')}
          className="flex flex-col items-center justify-center gap-1 min-h-[44px] min-w-[44px] p-1 text-slate-300 relative text-[10px] font-semibold"
        >
          <div className="relative">
            <ListMusic className="w-5 h-5" />
            {totalQueueCount > 0 && (
              <span className="absolute -top-1 -right-2 px-1 min-w-[14px] h-[14px] rounded-full bg-violet-600 text-white text-[9px] font-bold flex items-center justify-center">
                {totalQueueCount}
              </span>
            )}
          </div>
          <span>Queue</span>
        </button>

        {/* Chat Drawer Button */}
        <button
          type="button"
          data-testid="mobile-dock-chat-btn"
          onClick={() => setMobileDrawer('chat')}
          className="flex flex-col items-center justify-center gap-1 min-h-[44px] min-w-[44px] p-1 text-slate-300 relative text-[10px] font-semibold"
        >
          <div className="relative">
            <MessageSquare className="w-5 h-5" />
            {chatMessages.length > 0 && (
              <span className="absolute -top-1 -right-2 px-1 min-w-[14px] h-[14px] rounded-full bg-cyan-500 text-black text-[9px] font-bold flex items-center justify-center">
                {chatMessages.length}
              </span>
            )}
          </div>
          <span>Chat</span>
        </button>

        {/* People Drawer Button */}
        <button
          type="button"
          data-testid="mobile-dock-people-btn"
          onClick={() => setMobileDrawer('people')}
          className="flex flex-col items-center justify-center gap-1 min-h-[44px] min-w-[44px] p-1 text-slate-300 relative text-[10px] font-semibold"
        >
          <div className="relative">
            <Users className="w-5 h-5" />
            {members && (
              <span className="absolute -top-1 -right-2 px-1 min-w-[14px] h-[14px] rounded-full bg-slate-700 text-white text-[9px] font-bold flex items-center justify-center">
                {members.length}
              </span>
            )}
          </div>
          <span>People</span>
        </button>

        {/* Activity Drawer Button */}
        <button
          type="button"
          data-testid="mobile-dock-activity-btn"
          onClick={() => setMobileDrawer('activities')}
          className="flex flex-col items-center justify-center gap-1 min-h-[44px] min-w-[44px] p-1 text-slate-300 text-[10px] font-semibold"
        >
          <Activity className="w-5 h-5" />
          <span>Activity</span>
        </button>
      </nav>

      {/* Mobile Slide-Over / Bottom Sheet Drawer */}
      {mobileDrawer && (
        <div className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end">
          {/* Backdrop */}
          <div
            className="fixed inset-0 bg-black/75 backdrop-blur-sm transition-opacity"
            onClick={() => setMobileDrawer(null)}
          />

          {/* Drawer Panel */}
          <div className="relative w-full max-h-[85vh] bg-[#0c1020] border-t border-white/15 rounded-t-3xl shadow-2xl flex flex-col p-4 z-10 animate-in slide-in-from-bottom duration-200 overscroll-contain pb-[max(1rem,env(safe-area-inset-bottom))]">
            {/* Drawer Header & Handle */}
            <div className="flex items-center justify-between pb-3 border-b border-white/10 mb-3 shrink-0">
              <div className="flex items-center gap-2">
                <span className="w-8 h-1 rounded-full bg-white/20 mx-auto block mb-1" />
                <h3 className="text-sm font-bold text-white capitalize flex items-center gap-1.5">
                  {mobileDrawer === 'queue' && <ListMusic className="w-4 h-4 text-violet-400" />}
                  {mobileDrawer === 'chat' && <MessageSquare className="w-4 h-4 text-cyan-400" />}
                  {mobileDrawer === 'people' && <Users className="w-4 h-4 text-emerald-400" />}
                  {mobileDrawer === 'activities' && <Activity className="w-4 h-4 text-amber-400" />}
                  <span>{mobileDrawer === 'people' ? 'People in Lounge' : mobileDrawer}</span>
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setMobileDrawer(null)}
                className="p-1 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300"
                title="Close drawer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Drawer Content Body */}
            <div className="flex-1 overflow-y-auto min-h-[300px]">
              {mobileDrawer === 'queue' && (
                <RoomSongQueue
                  queue={karaoke.queue}
                  currentItem={karaoke.currentItem}
                  currentUserId={currentUser?.id}
                  isHost={Boolean(isHost || isModerator)}
                  canAddSongs={karaoke.canAddSongs}
                  isMutating={karaoke.isMutating}
                  onRemove={karaoke.removeFromQueue}
                  onReorder={karaoke.reorderQueue}
                  onOpenSearch={() => {
                    setMobileDrawer(null);
                    setIsSearchOpen(true);
                  }}
                />
              )}

              {mobileDrawer === 'chat' && (
                <RoomChatPanel
                  messages={chatMessages}
                  isLoading={isLoadingMessages}
                  isSending={isSendingChatMessage}
                  isHost={isHost}
                  currentUserId={currentUser?.id}
                  isChatEnabled={room.isChatEnabled !== false}
                  onSendMessage={sendMessage}
                  onDeleteMessage={deleteMessage}
                  onAddReaction={addReaction}
                  onRemoveReaction={removeReaction}
                />
              )}

              {mobileDrawer === 'people' && (
                <div className="flex-1 flex flex-col min-h-0">
                  {isHost && (
                    <div className="p-3 border-b border-white/5 bg-white/[0.02] shrink-0">
                      <button
                        type="button"
                        data-testid="lounge-host-invite-friends-mobile-button"
                        onClick={() => {
                          setMobileDrawer(null);
                          setIsHostSocialStarterOpen(true);
                        }}
                        className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-gradient-to-r from-violet-600 to-fuchsia-600 hover:from-violet-500 hover:to-fuchsia-500 text-white text-xs font-bold shadow-md shadow-violet-600/20 transition-all active:scale-95"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>Invite Friends to Lounge</span>
                      </button>
                    </div>
                  )}
                  <RoomMemberList
                  roomId={roomId}
                  currentUserId={currentUser?.id}
                  members={members}
                  onlineUserIds={onlineUserIds}
                  isHost={isHost}
                  isModerator={isModerator}
                  onKickMember={(userId, username) => {
                    setMobileDrawer(null);
                    setKickTarget({ userId, username });
                  }}
                  onMuteMember={handleMuteMember}
                  onUpdateRole={handleUpdateRole}
                  onTransferHost={(userId, username, displayName) => {
                    setMobileDrawer(null);
                    handleTransferHost(userId, username, displayName);
                  }}
                  onRefresh={refreshState}
                  voiceParticipants={voice.participants}
                  currentSingerName={karaoke.currentSingerName}
                  currentSingerUserId={karaoke.currentItem?.requestedBy.id}
                  officialSingerUserId={mic.currentSingerId}
                  pendingMicRequests={mic.pendingRequests}
                  className="border-0 bg-transparent p-0"
                />
              </div>
            )}

              {mobileDrawer === 'activities' && (
                <RoomActivityTimeline activities={activities} />
              )}
            </div>
          </div>
        </div>
      )}

      {/* Leave Room Confirmation Dialog */}
      <LeaveRoomDialog
        isOpen={isLeaveDialogOpen}
        isPending={leaveMutation.isPending}
        roomName={room.name}
        onClose={() => setIsLeaveDialogOpen(false)}
        onConfirm={handleLeaveConfirm}
      />

      {/* Kick Member Confirmation Dialog */}
      <KickMemberDialog
        isOpen={Boolean(kickTarget)}
        targetUsername={kickTarget?.username || ''}
        isKicking={kickMutation.isPending}
        onConfirm={async (reason) => {
          if (kickTarget) {
            await kickMutation.mutateAsync({ userId: kickTarget.userId, reason });
            setKickTarget(null);
          }
        }}
        onCancel={() => setKickTarget(null)}
      />

      {/* Transfer Host Confirmation Dialog */}
      {isHost && (
        <TransferHostDialog
          isOpen={Boolean(transferTarget)}
          targetUsername={transferTarget?.username || ''}
          targetDisplayName={transferTarget?.displayName}
          isTransferring={transferHostMutation.isPending}
          onConfirm={handleConfirmTransferHost}
          onCancel={() => setTransferTarget(null)}
        />
      )}

      {/* Song Search & Queue Dialog */}
      <SongSearchDialog
        isOpen={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        onSelectSong={karaoke.addToQueue}
        isAddingSong={karaoke.isMutating}
        queueLength={karaoke.queue?.items?.length || 0}
        maxQueueSize={karaoke.queue?.maxQueueSize || 50}
      />

      {/* Room Identity & Lounge Info Dialog */}
      <RoomIdentityDialog
        room={room}
        host={host}
        totalOnline={totalOnline}
        voiceParticipantsCount={voice.participants.length}
        isOpen={isIdentityOpen}
        isHost={isHost}
        onClose={() => setIsIdentityOpen(false)}
        onOpenCustomization={() => setIsCustomizationOpen(true)}
      />

      {/* Host Room Customization Dialog */}
      {isHost && isCustomizationOpen && (
        <RoomCustomizationDialog
          room={room}
          stateVersion={roomStateVersion}
          isOpen={isCustomizationOpen}
          isSaving={updateRoomMutation.isPending}
          onClose={() => {
            atmosphere.clearPreview();
            setIsCustomizationOpen(false);
          }}
          onSave={async (updateData) => {
            await updateRoomMutation.mutateAsync({ roomId, data: updateData });
            refreshState();
          }}
          onPreviewPreset={atmosphere.setPreviewPreset}
          onResetPreview={atmosphere.clearPreview}
        />
      )}

      {/* Virtual Gift Selector Dialog (Sprint 3.4) */}
      <GiftSelectorDialog
        isOpen={isGiftSelectorOpen}
        onClose={() => setIsGiftSelectorOpen(false)}
        currentPerformer={karaoke.currentSinger}
        currentSongTitle={karaoke.currentItem?.song?.title}
        isCurrentSinger={karaoke.isCurrentSinger}
        isSending={virtualGifts.isSending}
        sendError={virtualGifts.sendError}
        onSendGift={virtualGifts.sendGift}
        onClearError={virtualGifts.clearError}
      />

      {/* Invite Friends / Social Invitations Dialog (Sprint 5.0) */}
      <InviteFriendsDialog
        isOpen={isInviteOpen}
        onClose={() => setIsInviteOpen(false)}
        room={room}
        isHost={isHost}
      />

      {/* Social Session Starter - In-Lounge Host Batch Invites (Sprint 5.7 Phase 4) */}
      {isHost && room && (
        <StartSocialSessionDialog
          isOpen={isHostSocialStarterOpen}
          onClose={() => setIsHostSocialStarterOpen(false)}
          friends={acceptedFriends}
          fixedRoomId={room.id}
          fixedRoomName={room.name}
        />
      )}

      {/* Room Quick Guide / First-Time Orientation Dialog (Sprint 5.1) */}
      <RoomGuideDialog
        isOpen={showRoomGuide}
        onClose={dismissRoomGuide}
        onDismissForever={dismissRoomGuide}
      />
    </div>
  );
}
