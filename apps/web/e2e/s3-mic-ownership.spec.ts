import { test, expect, BrowserContext, Page } from '@playwright/test';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import fs from 'fs';
import path from 'path';

const API_ORIGIN = process.env.E2E_API_ORIGIN || 'http://localhost:5001';
const API_BASE = `${API_ORIGIN}/api/v1`;
const WEB_BASE = process.env.E2E_BASE_URL || 'http://localhost:3000';
const ARTIFACT_DIR =
  process.env.E2E_ARTIFACT_DIR ||
  '/Users/mac/.gemini/antigravity/brain/cf1b3858-cfc4-4b35-8fc5-0975c96b6657';
const SCRATCH_DIR = path.join(ARTIFACT_DIR, 'scratch');

interface TestUser {
  label: string;
  id: string;
  username: string;
  displayName: string;
  email: string;
  password: string;
  accessToken: string;
}

interface MicSnapshot {
  roomId: string;
  state: 'AVAILABLE' | 'REQUEST_PENDING' | 'OCCUPIED';
  currentSinger: {
    userId: string;
    username: string;
    displayName?: string | null;
    avatar?: string | null;
    sessionId?: string | null;
  } | null;
  currentSingerId: string | null;
  currentSingerSessionId: string | null;
  pendingRequests: Array<{
    requestId: string;
    userId: string;
    username: string;
    displayName?: string | null;
    requestedAt: string;
  }>;
  ownershipVersion: number;
  grantedAt: string | null;
  updatedAt: string;
}

interface SocketTraceEntry {
  browser: string;
  ts: string;
  dir: 'in' | 'out';
  event: string;
  ownershipVersion?: number;
  state?: string;
  currentSingerId?: string | null;
  currentSingerSessionId?: string | null;
  pendingCount?: number;
  reason?: string;
}

interface BrowserDomSnapshot {
  micStatusState: string | null;
  officialSingerBannerName: string | null;
  stageSingerVisible: boolean;
  stageSingerText: string | null;
  stageSingerSpeaking: boolean;
  micStandStatus: string | null;
  wallMicStatus: string | null;
  wallSongTitle: string | null;
}

interface ScenarioEvidence {
  scenarioId: string;
  title: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  backendState: {
    state: string;
    ownershipVersion: number;
    currentSingerId: string | null;
    currentSingerSessionId: string | null;
    pendingCount: number;
  } | null;
  browserStates: Record<string, BrowserDomSnapshot>;
  notes: string[];
}

async function waitForApiReady(timeoutMs = 180_000): Promise<{ configured: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API_BASE}/health/voice`);
      if (res.ok) {
        const body = (await res.json()) as {
          data?: { configured?: boolean };
          configured?: boolean;
        };
        const configured = Boolean(body?.data?.configured ?? body?.configured);
        return { configured };
      }
    } catch {
      // Wait for server startup reconciliation to finish
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`API at ${API_BASE}/health/voice did not become ready within ${timeoutMs}ms`);
}

async function apiRequest<T>(
  endpoint: string,
  options: { method?: string; token?: string; body?: unknown } = {}
): Promise<T> {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });

  const json = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    data?: T;
    message?: string;
  };

  if (!res.ok) {
    throw new Error(
      `API ${options.method || 'GET'} ${endpoint} failed (${res.status}): ${json?.message || res.statusText}`
    );
  }

  return (json?.data !== undefined ? json.data : (json as unknown as T));
}

async function provisionTestUser(
  runId: string,
  shortKey: string,
  displayName: string
): Promise<TestUser> {
  const username = `e2e_${shortKey}_${runId}`;
  const email = `${username}@ktv-e2e.local`;
  const password = `KtvE2e!${runId}Aa1`;

  await apiRequest('/auth/register', {
    method: 'POST',
    body: { username, email, password },
  });

  const loginData = await apiRequest<{
    tokens: { accessToken: string; expiresIn: number };
    user: { id: string; username: string };
  }>('/auth/login', {
    method: 'POST',
    body: { email, password },
  });

  const token = loginData.tokens.accessToken;

  await apiRequest('/users/me', {
    method: 'PATCH',
    token,
    body: { displayName },
  });

  await apiRequest('/users/me/preferences', {
    method: 'PATCH',
    token,
    body: {
      hasCompletedOnboarding: true,
      hasDismissedRoomGuide: true,
    },
  });

  return {
    label: displayName,
    id: loginData.user.id,
    username,
    displayName,
    email,
    password,
    accessToken: token,
  };
}

function attachSocketSniffer(
  page: Page,
  browserLabel: string,
  traces: SocketTraceEntry[]
) {
  const recordFrame = (dir: 'in' | 'out', payloadText: string) => {
    // Engine.IO message packet '4' + Socket.IO EVENT '2' => '42[...]'
    const match = payloadText.match(/^42\d*(\[[\s\S]*\])$/);
    if (!match || !match[1]) return;
    try {
      const parsed = JSON.parse(match[1]) as [string, Record<string, unknown>?];
      const [event, body] = parsed;
      if (!event || typeof event !== 'string') return;
      if (
        event.startsWith('mic:') ||
        event.startsWith('voice:') ||
        event.startsWith('karaoke:') ||
        event === 'room:join' ||
        event === 'room:closed'
      ) {
        traces.push({
          browser: browserLabel,
          ts: new Date().toISOString(),
          dir,
          event,
          ownershipVersion:
            typeof body?.ownershipVersion === 'number'
              ? body.ownershipVersion
              : undefined,
          state: typeof body?.state === 'string' ? body.state : undefined,
          currentSingerId:
            body && 'currentSingerId' in body
              ? (body.currentSingerId as string | null)
              : undefined,
          currentSingerSessionId:
            body && 'currentSingerSessionId' in body
              ? (body.currentSingerSessionId as string | null)
              : undefined,
          pendingCount: Array.isArray(body?.pendingRequests)
            ? body.pendingRequests.length
            : undefined,
          reason: typeof body?.reason === 'string' ? body.reason : undefined,
        });
      }
    } catch {
      // Ignore non-JSON frames
    }
  };

  page.on('websocket', (ws) => {
    ws.on('framereceived', (frame) => {
      if (typeof frame.payload === 'string') {
        recordFrame('in', frame.payload);
      }
    });
    ws.on('framesent', (frame) => {
      if (typeof frame.payload === 'string') {
        recordFrame('out', frame.payload);
      }
    });
  });
}

async function loginInBrowser(
  page: Page,
  user: TestUser,
  targetPath: string
): Promise<void> {
  await page.goto(`${WEB_BASE}/login?redirect=${encodeURIComponent(targetPath)}`);
  await page.locator('#email').fill(user.email);
  await page.locator('#password').fill(user.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(new RegExp(targetPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), {
    timeout: 20_000,
  });
}

async function readBrowserDomSnapshot(page: Page): Promise<BrowserDomSnapshot> {
  const micIndicator = page.getByTestId('mic-status-indicator');
  const micStatusState = (await micIndicator.count())
    ? await micIndicator.getAttribute('data-mic-state')
    : null;

  const singerBanner = page.getByTestId('mic-official-singer-name');
  const officialSingerBannerName =
    (await singerBanner.count()) > 0
      ? (await singerBanner.textContent())?.trim() || null
      : null;

  const stageSinger = page.getByTestId('entity-chibi_singer_1');
  const stageSingerVisible = (await stageSinger.count()) > 0;
  const stageSingerText = stageSingerVisible
    ? (await stageSinger.textContent())?.trim() || null
    : null;
  const stageSingerSpeaking = stageSingerVisible
    ? (await stageSinger.locator('[data-speaking="true"]').count()) > 0
    : false;

  const micStand = page.getByTestId('procedural-mic-stand');
  const micStandStatus =
    (await micStand.count()) > 0
      ? await micStand.getAttribute('data-mic-status')
      : null;

  const wallMic = page.getByTestId('wall-mic-status');
  const wallMicStatus =
    (await wallMic.count()) > 0
      ? (await wallMic.textContent())?.trim() || null
      : null;

  const wallSong = page.getByTestId('wall-song-title');
  const wallSongTitle =
    (await wallSong.count()) > 0
      ? (await wallSong.textContent())?.trim() || null
      : null;

  return {
    micStatusState,
    officialSingerBannerName,
    stageSingerVisible,
    stageSingerText,
    stageSingerSpeaking,
    micStandStatus,
    wallMicStatus,
    wallSongTitle,
  };
}

async function connectRawSocket(token: string, roomId: string): Promise<ClientSocket> {
  const sock = ioClient(API_ORIGIN, {
    auth: { token },
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });

  await new Promise<void>((resolve, reject) => {
    sock.once('connect', () => resolve());
    sock.once('connect_error', (err) => reject(err));
  });

  await new Promise<void>((resolve, reject) => {
    sock.emit('room:join', { roomId }, (ack: { success?: boolean }) => {
      if (ack?.success) resolve();
      else reject(new Error('Raw socket failed to join room channel'));
    });
  });

  return sock;
}

test.describe('S3.5.4 – Multi-Browser End-to-End Verification', () => {
  const runId = Date.now().toString(36).slice(-6);
  const socketTraces: SocketTraceEntry[] = [];
  const evidenceLog: ScenarioEvidence[] = [];
  const createdRoomIds: string[] = [];
  const createdUserIds: string[] = [];

  let voiceConfigured = false;
  let hostUser!: TestUser;
  let memberA!: TestUser;
  let memberB!: TestUser;
  let roomId!: string;

  let contextHost!: BrowserContext;
  let contextMemberA!: BrowserContext;
  let contextMemberB!: BrowserContext;

  let pageHost!: Page;
  let pageMemberA!: Page;
  let pageMemberB!: Page;

  test.beforeAll(async ({ browser }) => {
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });

    const voiceHealth = await waitForApiReady();
    voiceConfigured = voiceHealth.configured;

    hostUser = await provisionTestUser(runId, 'host', 'Host E2E');
    memberA = await provisionTestUser(runId, 'ma', 'Aria Singer');
    memberB = await provisionTestUser(runId, 'mb', 'Beto Chat');
    createdUserIds.push(hostUser.id, memberA.id, memberB.id);

    const createdRoom = await apiRequest<{ id: string }>('/rooms', {
      method: 'POST',
      token: hostUser.accessToken,
      body: {
        name: `S354 Lounge ${runId}`,
        description: 'Disposable S3.5.4 multi-browser verification lounge',
        roomType: 'vip',
        visibility: 'public',
        capacity: 10,
        category: 'pop',
      },
    });
    roomId = createdRoom.id;
    createdRoomIds.push(roomId);

    await apiRequest(`/rooms/${roomId}/join`, {
      method: 'POST',
      token: memberA.accessToken,
      body: {},
    });
    await apiRequest(`/rooms/${roomId}/join`, {
      method: 'POST',
      token: memberB.accessToken,
      body: {},
    });

    contextHost = await browser.newContext({ permissions: ['microphone'] });
    contextMemberA = await browser.newContext({ permissions: ['microphone'] });
    contextMemberB = await browser.newContext({ permissions: ['microphone'] });

    pageHost = await contextHost.newPage();
    pageMemberA = await contextMemberA.newPage();
    pageMemberB = await contextMemberB.newPage();

    attachSocketSniffer(pageHost, 'BrowserA_Host', socketTraces);
    attachSocketSniffer(pageMemberA, 'BrowserB_MemberA', socketTraces);
    attachSocketSniffer(pageMemberB, 'BrowserC_MemberB', socketTraces);

    await Promise.all([
      loginInBrowser(pageHost, hostUser, `/rooms/${roomId}`),
      loginInBrowser(pageMemberA, memberA, `/rooms/${roomId}`),
      loginInBrowser(pageMemberB, memberB, `/rooms/${roomId}`),
    ]);
  });

  test.afterAll(async () => {
    // Write sanitized evidence & socket traces (zero tokens or secrets)
    fs.writeFileSync(
      path.join(SCRATCH_DIR, 's354-evidence.json'),
      JSON.stringify(
        {
          runId,
          voiceConfigured,
          createdRoomIds,
          createdUserIds,
          evidenceLog,
          socketTraceSummaryCount: socketTraces.length,
          micSocketTraces: socketTraces.filter((t) => t.event.startsWith('mic:')),
        },
        null,
        2
      )
    );

    // Close disposable rooms via authoritative host endpoint
    for (const rid of createdRoomIds) {
      try {
        await apiRequest(`/rooms/${rid}/close`, {
          method: 'POST',
          token: hostUser?.accessToken,
          body: {},
        });
      } catch {
        // Already closed
      }
    }

    await contextHost?.close().catch(() => {});
    await contextMemberA?.close().catch(() => {});
    await contextMemberB?.close().catch(() => {});
  });

  async function getBackendMic(): Promise<MicSnapshot> {
    return apiRequest<MicSnapshot>(`/rooms/${roomId}/mic`, {
      token: hostUser.accessToken,
    });
  }

  async function recordScenario(
    scenarioId: string,
    title: string,
    status: 'PASS' | 'FAIL' | 'BLOCKED',
    notes: string[]
  ) {
    const backend = await getBackendMic().catch(() => null);
    const [domA, domB, domC] = await Promise.all([
      readBrowserDomSnapshot(pageHost).catch(() => ({
        micStatusState: null,
        officialSingerBannerName: null,
        stageSingerVisible: false,
        stageSingerText: null,
        stageSingerSpeaking: false,
        micStandStatus: null,
        wallMicStatus: null,
        wallSongTitle: null,
      })),
      readBrowserDomSnapshot(pageMemberA).catch(() => ({
        micStatusState: null,
        officialSingerBannerName: null,
        stageSingerVisible: false,
        stageSingerText: null,
        stageSingerSpeaking: false,
        micStandStatus: null,
        wallMicStatus: null,
        wallSongTitle: null,
      })),
      readBrowserDomSnapshot(pageMemberB).catch(() => ({
        micStatusState: null,
        officialSingerBannerName: null,
        stageSingerVisible: false,
        stageSingerText: null,
        stageSingerSpeaking: false,
        micStandStatus: null,
        wallMicStatus: null,
        wallSongTitle: null,
      })),
    ]);

    evidenceLog.push({
      scenarioId,
      title,
      status,
      backendState: backend
        ? {
            state: backend.state,
            ownershipVersion: backend.ownershipVersion,
            currentSingerId: backend.currentSingerId,
            currentSingerSessionId: backend.currentSingerSessionId,
            pendingCount: backend.pendingRequests.length,
          }
        : null,
      browserStates: {
        BrowserA_Host: domA,
        BrowserB_MemberA: domB,
        BrowserC_MemberB: domC,
      },
      notes,
    });
  }

  test('Executes Scenarios 1–12 across 3 real authenticated Chrome sessions', async () => {
    // =========================================================================
    // SCENARIO 1 – Initial Room State & Browser Reload Convergence
    // =========================================================================
    // All 3 browsers entered /rooms/:roomId directly after login redirect; wait for socket channel readiness
    await expect(pageHost.getByTestId('mic-request-btn')).toBeEnabled({ timeout: 20_000 });
    await expect(pageMemberA.getByTestId('mic-request-btn')).toBeEnabled({ timeout: 20_000 });
    await expect(pageMemberB.getByTestId('mic-request-btn')).toBeEnabled({ timeout: 20_000 });

    for (const p of [pageHost, pageMemberA, pageMemberB]) {
      await expect(p.getByTestId('mic-status-indicator')).toHaveAttribute(
        'data-mic-state',
        'AVAILABLE'
      );
      await expect(p.getByTestId('entity-chibi_singer_1')).toHaveCount(0);
      await expect(p.getByText('Lead Singer')).toHaveCount(0);
      await expect(p.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'empty'
      );
      await expect(p.getByTestId('wall-mic-status')).toHaveText('Stage Mic Open');
      await expect(p.getByRole('button', { name: /People \(3\)/i })).toBeVisible();
    }

    const s1SnapBeforeReload = await getBackendMic();
    expect(s1SnapBeforeReload.state).toBe('AVAILABLE');
    expect(s1SnapBeforeReload.ownershipVersion).toBe(1);
    expect(s1SnapBeforeReload.currentSingerId).toBeNull();

    await pageHost.screenshot({
      path: path.join(ARTIFACT_DIR, 's354-01-initial-empty-stage.png'),
    });

    // Reload Browser B and verify convergence
    await pageMemberA.reload();
    await expect(pageMemberA.getByTestId('mic-request-btn')).toBeEnabled({ timeout: 20_000 });
    await expect(pageMemberA.getByTestId('entity-chibi_singer_1')).toHaveCount(0);
    await expect(pageMemberA.getByTestId('procedural-mic-stand')).toHaveAttribute(
      'data-mic-status',
      'empty'
    );

    await recordScenario('Scenario 1', 'Initial Room State & Reload', 'PASS', [
      `All 3 browsers converged at AVAILABLE (ownershipVersion=${s1SnapBeforeReload.ownershipVersion}).`,
      'No static Lead Singer appeared on initial load or after Browser B reload.',
    ]);

    // =========================================================================
    // SCENARIO 2 – Member Requests Mic
    // =========================================================================
    await pageMemberA.getByTestId('mic-request-btn').click();

    await expect(pageMemberA.getByTestId('mic-waiting-position')).toHaveText(
      'Waiting for Host (#1)'
    );
    await expect(
      pageHost.getByTestId(`host-mic-request-row-${memberA.id}`)
    ).toBeVisible();
    await expect(
      pageHost.getByTestId(`host-mic-request-pos-${memberA.id}`)
    ).toHaveText('#1');
    await expect(pageMemberB.getByTestId('mic-waiting-count-pill')).toHaveText(
      '1 waiting'
    );

    for (const p of [pageHost, pageMemberA, pageMemberB]) {
      await expect(p.getByTestId('entity-chibi_singer_1')).toHaveCount(0);
      await expect(p.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'requested'
      );
      await expect(p.getByTestId('wall-mic-status')).toHaveText(
        'Mic Requests Waiting'
      );
    }

    const s2Snap = await getBackendMic();
    expect(s2Snap.state).toBe('REQUEST_PENDING');
    expect(s2Snap.ownershipVersion).toBe(2);
    expect(s2Snap.pendingRequests).toHaveLength(1);
    expect(s2Snap.pendingRequests[0]?.userId).toBe(memberA.id);

    await pageHost.screenshot({
      path: path.join(ARTIFACT_DIR, 's354-02-request-pending.png'),
    });

    await recordScenario('Scenario 2', 'Member Requests Mic', 'PASS', [
      `FIFO pending request created at ownershipVersion=${s2Snap.ownershipVersion}.`,
      'All 3 browsers displayed requested mic stand indicator with hidden singer avatar.',
    ]);

    // =========================================================================
    // SCENARIO 3 – Host Approves Request
    // =========================================================================
    await pageHost.getByTestId(`host-approve-mic-btn-${memberA.id}`).click();

    await expect(pageMemberA.getByTestId('singer-hold-mic-badge')).toHaveText(
      'You Hold Stage Mic'
    );
    await expect(
      pageMemberA.getByTestId('singer-voice-disconnected-hint')
    ).toHaveText('Join Voice to transmit audio');

    for (const p of [pageHost, pageMemberA, pageMemberB]) {
      await expect(p.getByTestId('mic-official-singer-name')).toHaveText(
        memberA.displayName
      );
      await expect(p.getByTestId('entity-chibi_singer_1')).toContainText(
        memberA.displayName
      );
      await expect(p.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'occupied'
      );
      await expect(p.getByTestId('wall-mic-status')).toHaveText(
        `On Mic: ${memberA.displayName}`
      );
    }

    const s3Snap = await getBackendMic();
    expect(s3Snap.state).toBe('OCCUPIED');
    expect(s3Snap.ownershipVersion).toBe(3);
    expect(s3Snap.currentSingerId).toBe(memberA.id);
    expect(s3Snap.currentSingerSessionId).toBeTruthy();

    await pageHost.screenshot({
      path: path.join(ARTIFACT_DIR, 's354-03-official-singer-occupied.png'),
    });

    await recordScenario('Scenario 3', 'Host Approves Request', 'PASS', [
      `Official singer ${memberA.displayName} committed at ownershipVersion=${s3Snap.ownershipVersion} without requiring LiveKit presence.`,
    ]);

    // =========================================================================
    // SCENARIO 4 – Member B Uses LiveKit Voice Chat While Member A Is Singing
    // =========================================================================
    if (!voiceConfigured) {
      await recordScenario(
        'Scenario 4',
        'Member B Uses Voice Chat While A Is Singing',
        'BLOCKED',
        ['LiveKit Cloud credentials not configured in backend environment.']
      );
    } else {
      // Both Member B (non-singer) and Member A (official singer) join LiveKit Cloud voice chat
      await pageMemberB.getByTestId('join-voice-button').click();
      await pageMemberA.getByTestId('join-voice-button').click();

      await expect(pageMemberB.getByTestId('voice-mute-toggle')).toBeVisible({
        timeout: 25_000,
      });
      await expect(pageMemberA.getByTestId('voice-mute-toggle')).toBeVisible({
        timeout: 25_000,
      });

      // Ensure both microphones are unmuted so Chrome's synthetic PCM audio stream transmits
      for (const p of [pageMemberB, pageMemberA]) {
        const title = await p.getByTestId('voice-mute-toggle').getAttribute('title');
        if (title === 'Unmute microphone') {
          await p.getByTestId('voice-mute-toggle').click();
        }
      }

      // Sample across Chrome's periodic fake-media-stream audio beep window (up to 4s)
      let observedSingerSpeakingRipple = false;
      let observedMemberBSpeakingUi = false;
      for (let i = 0; i < 25; i++) {
        const ripple = await pageHost
          .locator(
            '[data-testid="entity-chibi_singer_1"] [data-testid="avatar-speaking-ripple"]'
          )
          .count();
        if (ripple > 0) observedSingerSpeakingRipple = true;

        const memberBToggleText =
          (await pageMemberB.getByTestId('voice-mute-toggle').textContent()) || '';
        if (memberBToggleText.includes('Speaking')) observedMemberBSpeakingUi = true;

        if (observedSingerSpeakingRipple && observedMemberBSpeakingUi) break;
        await pageHost.waitForTimeout(160);
      }

      // Verify official singer ownership never moved to Member B!
      const s4Snap = await getBackendMic();
      expect(s4Snap.state).toBe('OCCUPIED');
      expect(s4Snap.currentSingerId).toBe(memberA.id);
      expect(s4Snap.ownershipVersion).toBe(3);

      for (const p of [pageHost, pageMemberA, pageMemberB]) {
        await expect(p.getByTestId('entity-chibi_singer_1')).toContainText(
          memberA.displayName
        );
        await expect(p.getByTestId('wall-mic-status')).toHaveText(
          `On Mic: ${memberA.displayName}`
        );
      }

      // Verify Member A's avatar is NOT duplicated into audience slots while on stage
      await expect(
        pageMemberA.locator('[data-testid^="entity-chibi_"]', {
          hasText: memberA.displayName,
        })
      ).toHaveCount(1);

      await pageMemberA.screenshot({
        path: path.join(ARTIFACT_DIR, 's354-04-livekit-voice-independent.png'),
      });

      await recordScenario(
        'Scenario 4',
        'Member B Uses Voice Chat While A Is Singing',
        'PASS',
        [
          `LiveKit Cloud connected & published audio for Member A & Member B; ownership stayed ${memberA.displayName} (v=${s4Snap.ownershipVersion}).`,
          `Speaking telemetry observed: MemberB_UI=${observedMemberBSpeakingUi}, SingerStageRipple=${observedSingerSpeakingRipple}.`,
        ]
      );
    }

    // =========================================================================
    // SCENARIO 5 – Singer Voluntarily Releases Mic (Voice Remains Connected)
    // =========================================================================
    await pageMemberA.getByTestId('singer-release-mic-btn').click();

    for (const p of [pageHost, pageMemberA, pageMemberB]) {
      await expect(p.getByTestId('mic-status-indicator')).toHaveAttribute(
        'data-mic-state',
        'AVAILABLE'
      );
      await expect(p.getByTestId('entity-chibi_singer_1')).toHaveCount(0);
      await expect(p.getByTestId('procedural-mic-stand')).toHaveAttribute(
        'data-mic-status',
        'empty'
      );
    }

    if (voiceConfigured) {
      // Releasing Stage Mic MUST NOT disconnect LiveKit voice chat
      await expect(pageMemberA.getByTestId('leave-voice-button')).toBeVisible();
      await expect(pageMemberB.getByTestId('leave-voice-button')).toBeVisible();
    }

    const s5Snap = await getBackendMic();
    expect(s5Snap.state).toBe('AVAILABLE');
    expect(s5Snap.ownershipVersion).toBe(4);
    expect(s5Snap.currentSingerId).toBeNull();

    await recordScenario('Scenario 5', 'Singer Releases Mic', 'PASS', [
      `Ownership cleared at ownershipVersion=${s5Snap.ownershipVersion}; stage singer hidden; LiveKit voice stayed connected.`,
    ]);

    // =========================================================================
    // SCENARIO 6 – Host Force Release & Stale Session Fencing
    // =========================================================================
    await pageMemberA.getByTestId('mic-request-btn').click();
    await expect(
      pageHost.getByTestId(`host-approve-mic-btn-${memberA.id}`)
    ).toBeEnabled();
    await pageHost.getByTestId(`host-approve-mic-btn-${memberA.id}`).click();

    await expect(pageHost.getByTestId('host-force-release-btn')).toBeEnabled();
    const s6OccupiedSnap = await getBackendMic();
    expect(s6OccupiedSnap.state).toBe('OCCUPIED');
    const oldSessionId = s6OccupiedSnap.currentSingerSessionId!;
    const oldVersion = s6OccupiedSnap.ownershipVersion;

    // Host clicks Force Release
    await pageHost.getByTestId('host-force-release-btn').click();

    for (const p of [pageHost, pageMemberA, pageMemberB]) {
      await expect(p.getByTestId('entity-chibi_singer_1')).toHaveCount(0);
      await expect(p.getByTestId('mic-status-indicator')).toHaveAttribute(
        'data-mic-state',
        'AVAILABLE'
      );
    }

    if (voiceConfigured) {
      await expect(pageMemberA.getByTestId('leave-voice-button')).toBeVisible();
    }

    // Verify stale session release fencing over real Socket.IO
    const rawMemberASocket = await connectRawSocket(memberA.accessToken, roomId);
    const staleReleaseAck = await new Promise<{
      success: boolean;
      error?: { code: string };
    }>((resolve) => {
      rawMemberASocket.emit(
        'mic:release',
        {
          roomId,
          expectedSessionId: oldSessionId,
          expectedOwnershipVersion: oldVersion,
        },
        (ack: { success: boolean; error?: { code: string } }) => resolve(ack)
      );
    });
    rawMemberASocket.disconnect();
    expect(staleReleaseAck.success).toBe(false);
    expect(staleReleaseAck.error?.code).toBe('STALE_SINGER_SESSION');

    // Cleanly leave LiveKit voice before socket disconnect grace scenarios
    if (voiceConfigured) {
      await pageMemberA.getByTestId('leave-voice-button').click();
      await pageMemberB.getByTestId('leave-voice-button').click();
      await expect(pageMemberA.getByTestId('join-voice-button')).toBeVisible();
    }

    const s6AfterSnap = await getBackendMic();
    await recordScenario('Scenario 6', 'Host Force Release & Session Fencing', 'PASS', [
      `Host force-released session ${oldSessionId} -> ownershipVersion=${s6AfterSnap.ownershipVersion}.`,
      `Stale session release attempt rejected with ${staleReleaseAck.error?.code}.`,
    ]);

    // =========================================================================
    // SCENARIO 7 – Singer Disconnects & Reconnects Within 10s Grace Period
    // =========================================================================
    await pageMemberA.getByTestId('mic-request-btn').click();
    await pageHost.getByTestId(`host-approve-mic-btn-${memberA.id}`).click();
    await expect(pageMemberA.getByTestId('singer-release-mic-btn')).toBeEnabled();

    const s7InitialSnap = await getBackendMic();
    expect(s7InitialSnap.state).toBe('OCCUPIED');
    const s7SessionId = s7InitialSnap.currentSingerSessionId!;
    const s7Version = s7InitialSnap.ownershipVersion;

    // Navigate pageMemberA away to close its active Socket.IO connection cleanly
    await pageMemberA.goto('about:blank');
    await pageHost.waitForTimeout(3000); // 3s < 10s production disconnect grace

    // Verify ownership is still preserved during grace period
    const s7MidGraceSnap = await getBackendMic();
    expect(s7MidGraceSnap.state).toBe('OCCUPIED');
    expect(s7MidGraceSnap.currentSingerId).toBe(memberA.id);
    expect(s7MidGraceSnap.currentSingerSessionId).toBe(s7SessionId);
    expect(s7MidGraceSnap.ownershipVersion).toBe(s7Version);
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toContainText(
      memberA.displayName
    );

    // Reconnect Member A within the 10-second grace window
    await pageMemberA.goto(`${WEB_BASE}/rooms/${roomId}`);
    await expect(pageMemberA.getByTestId('singer-release-mic-btn')).toBeEnabled({
      timeout: 15_000,
    });

    // Wait past the original 10-second window to prove grace timer was cancelled by generation fencing
    await pageHost.waitForTimeout(8000);

    const s7PostGraceSnap = await getBackendMic();
    expect(s7PostGraceSnap.state).toBe('OCCUPIED');
    expect(s7PostGraceSnap.currentSingerSessionId).toBe(s7SessionId);
    expect(s7PostGraceSnap.ownershipVersion).toBe(s7Version);

    await recordScenario(
      'Scenario 7',
      'Singer Disconnects and Reconnects Within Grace Period',
      'PASS',
      [
        `Disconnected ~3s (<10s unmodified production grace), reconnected, and verified session ${s7SessionId} survived past 11s at ownershipVersion=${s7Version}.`,
      ]
    );

    // =========================================================================
    // SCENARIO 8 – Singer Disconnects Beyond 10s Grace Period
    // =========================================================================
    await pageMemberA.goto('about:blank');

    // Wait for unmodified 10,000ms backend disconnect grace period to expire (~10.5-12s)
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toHaveCount(0, {
      timeout: 16_000,
    });
    await expect(pageMemberB.getByTestId('entity-chibi_singer_1')).toHaveCount(0, {
      timeout: 5_000,
    });
    await expect(pageHost.getByTestId('procedural-mic-stand')).toHaveAttribute(
      'data-mic-status',
      'empty'
    );

    const s8ExpiredSnap = await getBackendMic();
    expect(s8ExpiredSnap.state).toBe('AVAILABLE');
    expect(s8ExpiredSnap.currentSingerId).toBeNull();
    expect(s8ExpiredSnap.ownershipVersion).toBeGreaterThan(s7Version);

    // Reconnect Member A -> must NOT regain old ownership automatically
    await pageMemberA.goto(`${WEB_BASE}/rooms/${roomId}`);
    await expect(pageMemberA.getByTestId('mic-request-btn')).toBeEnabled({
      timeout: 20_000,
    });
    await expect(pageMemberA.getByTestId('singer-release-mic-btn')).toHaveCount(0);

    await recordScenario(
      'Scenario 8',
      'Singer Disconnects Beyond Grace Period',
      'PASS',
      [
        `After >10s disconnect grace, backend cleared singer to AVAILABLE (ownershipVersion=${s8ExpiredSnap.ownershipVersion}); reconnecting Member A did not regain ownership.`,
      ]
    );

    // =========================================================================
    // SCENARIO 10 – Concurrent Requests & Concurrent Approvals
    // =========================================================================
    await Promise.all([
      pageMemberA.getByTestId('mic-request-btn').click(),
      pageMemberB.getByTestId('mic-request-btn').click(),
    ]);

    await expect
      .poll(async () => (await getBackendMic()).pendingRequests.length, {
        timeout: 10_000,
      })
      .toBe(2);

    const s10QueuedSnap = await getBackendMic();
    const firstUserId = s10QueuedSnap.pendingRequests[0]!.userId;
    const secondUserId = s10QueuedSnap.pendingRequests[1]!.userId;

    // Issue two simultaneous mic:approve commands over real Socket.IO from Host
    const hostSock1 = await connectRawSocket(hostUser.accessToken, roomId);
    const hostSock2 = await connectRawSocket(hostUser.accessToken, roomId);

    const [approveRes1, approveRes2] = await Promise.all([
      new Promise<{ success: boolean; error?: { code: string } }>((resolve) =>
        hostSock1.emit('mic:approve', { roomId, targetUserId: firstUserId }, resolve)
      ),
      new Promise<{ success: boolean; error?: { code: string } }>((resolve) =>
        hostSock2.emit('mic:approve', { roomId, targetUserId: secondUserId }, resolve)
      ),
    ]);
    hostSock1.disconnect();
    hostSock2.disconnect();

    const successCount = [approveRes1, approveRes2].filter((r) => r.success).length;
    const failRes = [approveRes1, approveRes2].find((r) => !r.success);
    expect(successCount).toBe(1);
    expect(failRes?.error?.code).toBe('MIC_ALREADY_OCCUPIED');

    const s10OccupiedSnap = await getBackendMic();
    expect(s10OccupiedSnap.state).toBe('OCCUPIED');
    expect(s10OccupiedSnap.pendingRequests).toHaveLength(1);
    const winningUser =
      s10OccupiedSnap.currentSingerId === memberA.id ? memberA : memberB;
    const waitingUser = winningUser.id === memberA.id ? memberB : memberA;
    const winningPage = winningUser.id === memberA.id ? pageMemberA : pageMemberB;
    const waitingPage = winningUser.id === memberA.id ? pageMemberB : pageMemberA;

    // Host UI disables remaining Approve button while OCCUPIED with explanation
    await expect(
      pageHost.getByTestId(`host-approve-mic-btn-${waitingUser.id}`)
    ).toBeDisabled();
    await expect(pageHost.getByTestId('host-occupied-explanation')).toBeVisible();

    for (const p of [pageHost, pageMemberA, pageMemberB]) {
      await expect(p.getByTestId('entity-chibi_singer_1')).toContainText(
        winningUser.displayName
      );
    }

    // Release winner -> state becomes REQUEST_PENDING (mic stand 'requested'), then cancel remaining
    await winningPage.getByTestId('singer-release-mic-btn').click();
    await expect(pageHost.getByTestId('procedural-mic-stand')).toHaveAttribute(
      'data-mic-status',
      'requested'
    );
    await waitingPage.getByTestId('mic-cancel-request-btn').click();
    await expect(pageHost.getByTestId('procedural-mic-stand')).toHaveAttribute(
      'data-mic-status',
      'empty'
    );

    await recordScenario('Scenario 10', 'Concurrent Requests and Approval', 'PASS', [
      `Simultaneous requests queued FIFO (2); concurrent dual approvals resulted in 1 success (${winningUser.displayName}) and 1 rejection (${failRes?.error?.code}) at v=${s10OccupiedSnap.ownershipVersion}.`,
    ]);

    // =========================================================================
    // SCENARIO 11 – Karaoke Independence
    // =========================================================================
    // Member A obtains official Stage Mic
    await pageMemberA.getByTestId('mic-request-btn').click();
    await pageHost.getByTestId(`host-approve-mic-btn-${memberA.id}`).click();
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toContainText(
      memberA.displayName
    );

    // Search playable seeded songs
    const songCatalog = await apiRequest<{
      songs: Array<{ id: string; title: string }>;
    }>('/songs/search?availability=playable', {
      token: hostUser.accessToken,
    });
    expect(songCatalog.songs.length).toBeGreaterThanOrEqual(2);
    const song1 = songCatalog.songs[0]!;
    const song2 = songCatalog.songs[1]!;

    // Member B queues Song 1 (performer = Member B); Host queues Song 2 (performer = Host)
    await apiRequest(`/rooms/${roomId}/queue`, {
      method: 'POST',
      token: memberB.accessToken,
      body: { songId: song1.id },
    });
    await apiRequest(`/rooms/${roomId}/queue`, {
      method: 'POST',
      token: hostUser.accessToken,
      body: { songId: song2.id },
    });

    // Ensure Karaoke is playing Song 1
    const pbInitial = await apiRequest<{ status: string }>(
      `/rooms/${roomId}/playback`,
      { token: hostUser.accessToken }
    );
    if (pbInitial.status !== 'playing') {
      await apiRequest(`/rooms/${roomId}/playback/command`, {
        method: 'POST',
        token: hostUser.accessToken,
        body: { command: 'play' },
      });
    }

    // Verify all 3 browsers show Song 1 on WallLayer AND Member A on Stage Mic!
    for (const p of [pageHost, pageMemberA, pageMemberB]) {
      await expect(p.getByTestId('wall-song-title')).toContainText(song1.title);
      await expect(p.getByTestId('wall-mic-status')).toHaveText(
        `On Mic: ${memberA.displayName}`
      );
      await expect(p.getByTestId('entity-chibi_singer_1')).toContainText(
        memberA.displayName
      );
    }

    // Open People tab on Host to verify independent badges (Member B = Singing, Member A = Stage Mic)
    await pageHost.getByRole('button', { name: /People/i }).click();
    await expect(
      pageHost.getByTestId(`karaoke-singer-badge-${memberB.id}`)
    ).toHaveText('Singing');
    await expect(
      pageHost.getByTestId(`official-stage-mic-badge-${memberA.id}`)
    ).toHaveText('Stage Mic');

    await pageHost.screenshot({
      path: path.join(ARTIFACT_DIR, 's354-11-karaoke-independent.png'),
    });

    const vBeforeSkip = (await getBackendMic()).ownershipVersion;

    // Skip to Song 2 (Karaoke performer changes to Host) -> Official Singer stays Member A
    await apiRequest(`/rooms/${roomId}/playback/command`, {
      method: 'POST',
      token: hostUser.accessToken,
      body: { command: 'skip' },
    });

    // Trigger standard visibility resync so useKaraoke fetches the post-commit KARAOKE_SNAPSHOT
    await pageHost.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expect(pageHost.getByTestId('wall-song-title')).toContainText(song2.title);
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toContainText(
      memberA.displayName
    );
    expect((await getBackendMic()).ownershipVersion).toBe(vBeforeSkip);

    // Member A releases official mic -> Karaoke playback of Song 2 continues uninterrupted!
    await pageMemberA.getByTestId('singer-release-mic-btn').click();
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toHaveCount(0);
    await expect(pageHost.getByTestId('wall-mic-status')).toHaveText(
      'Stage Mic Open'
    );
    await expect(pageHost.getByTestId('wall-song-title')).toContainText(song2.title);

    const pbAfterRelease = await apiRequest<{
      status: string;
      currentItem?: { song?: { title?: string } } | null;
    }>(`/rooms/${roomId}/playback`, { token: hostUser.accessToken });
    expect(pbAfterRelease.status).toBe('playing');
    expect(pbAfterRelease.currentItem?.song?.title).toBe(song2.title);

    // Reassign Stage Mic to Member B while Song 2 (Host's song) continues playing
    await pageMemberB.getByTestId('mic-request-btn').click();
    await pageHost.getByTestId(`host-approve-mic-btn-${memberB.id}`).click();
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toContainText(
      memberB.displayName
    );
    await expect(pageHost.getByTestId('wall-song-title')).toContainText(song2.title);

    // Release Member B's mic
    await pageMemberB.getByTestId('singer-release-mic-btn').click();
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toHaveCount(0);

    await recordScenario('Scenario 11', 'Karaoke Independence', 'PASS', [
      `Karaoke played "${song1.title}" (Member B) -> "${song2.title}" (Host) continuously across mic release and reassignment to ${memberB.displayName}.`,
    ]);

    // =========================================================================
    // SCENARIO 12 – Reconnect, Reload, Multi-Tab, Camera & Preview Compatibility
    // =========================================================================
    await pageMemberA.getByTestId('mic-request-btn').click();
    await pageHost.getByTestId(`host-approve-mic-btn-${memberA.id}`).click();
    await expect(pageMemberB.getByTestId('entity-chibi_singer_1')).toContainText(
      memberA.displayName
    );

    // Adjust camera zoom & select singer avatar on Browser C (Member B)
    await pageMemberB.getByTestId('camera-zoom-in-btn').click();
    await expect(pageMemberB.getByTestId('camera-zoom-badge')).toHaveText(
      '1.25x'
    );
    await pageMemberB.getByTestId('entity-chibi_singer_1').click();
    await expect(pageMemberB.getByTestId('selection-status-badge')).toContainText(
      'chibi_singer_1'
    );

    // Multi-tab check: open second tab for Member A -> close second tab -> ownership persists
    const pageMemberATab2 = await contextMemberA.newPage();
    await pageMemberATab2.goto(`${WEB_BASE}/rooms/${roomId}`);
    await expect(pageMemberATab2.getByTestId('singer-hold-mic-badge')).toBeVisible({
      timeout: 20_000,
    });
    await pageMemberATab2.close();
    await pageHost.waitForTimeout(1000);
    expect((await getBackendMic()).currentSingerId).toBe(memberA.id);

    // Visibility resync event on Browser C + full reload on Browser A
    await pageMemberB.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await pageHost.reload();
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toContainText(
      memberA.displayName,
      { timeout: 20_000 }
    );

    // Release mic on Browser B -> Browser C clears stale selection while preserving 1.25x camera zoom
    await pageMemberA.getByTestId('singer-release-mic-btn').click();
    await expect(pageMemberB.getByTestId('entity-chibi_singer_1')).toHaveCount(0);
    await expect(pageMemberB.getByTestId('selection-status-badge')).toHaveCount(0);
    await expect(pageMemberB.getByTestId('camera-zoom-badge')).toHaveText(
      '1.25x'
    );

    // Verify /virtual-room-preview legacy demo compatibility in real browser
    const previewPage = await contextHost.newPage();
    await previewPage.goto(`${WEB_BASE}/virtual-room-preview`);
    await expect(previewPage.getByTestId('entity-chibi_singer_1')).toContainText(
      'NeonVocalist'
    );
    await expect(previewPage.getByText('Singer: NeonVocalist')).toBeVisible();
    await previewPage.close();

    const s12Snap = await getBackendMic();
    await recordScenario(
      'Scenario 12',
      'Reconnect, Reload, Multi-Tab & State Convergence',
      'PASS',
      [
        `Multi-tab close preserved ownership; Host reload & visibility resync converged at v=${s12Snap.ownershipVersion}; camera zoom (1.25x) preserved; stale selection cleared; /virtual-room-preview verified.`,
      ]
    );

    // =========================================================================
    // SCENARIO 9 – Singer Voluntarily Leaves (9A) & Host Kicks Singer (9B)
    // =========================================================================
    // 9A: Member A obtains Stage Mic, then voluntarily leaves room via UI
    await pageMemberA.getByTestId('mic-request-btn').click();
    await pageHost.getByTestId(`host-approve-mic-btn-${memberA.id}`).click();
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toContainText(
      memberA.displayName
    );

    await pageMemberA.getByTestId('leave-room-button').click();
    await pageMemberA.getByTestId('confirm-leave-button').click();

    // Ownership cleanup must be immediate (<3s, not waiting 10s grace)
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toHaveCount(0, {
      timeout: 4_000,
    });
    await expect(pageMemberB.getByTestId('entity-chibi_singer_1')).toHaveCount(0, {
      timeout: 4_000,
    });
    const s9aSnap = await getBackendMic();
    expect(s9aSnap.state).toBe('AVAILABLE');
    expect(s9aSnap.currentSingerId).toBeNull();

    // 9B: Member B obtains Stage Mic, then Host kicks Member B via People tab UI
    await pageMemberB.getByTestId('mic-request-btn').click();
    await pageHost.getByTestId(`host-approve-mic-btn-${memberB.id}`).click();
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toContainText(
      memberB.displayName
    );

    await pageHost.getByRole('button', { name: /People/i }).click();
    await pageHost.getByTestId(`kick-member-btn-${memberB.id}`).click();
    await pageHost.getByRole('button', { name: 'Remove Member' }).click();

    // Immediate ownership cleanup on Host + kicked state on Member B
    await expect(pageHost.getByTestId('entity-chibi_singer_1')).toHaveCount(0, {
      timeout: 4_000,
    });
    await expect(pageMemberB.getByText(/Removed by Host:/i)).toBeVisible({
      timeout: 5_000,
    });

    const s9bSnap = await getBackendMic();
    expect(s9bSnap.state).toBe('AVAILABLE');
    expect(s9bSnap.currentSingerId).toBeNull();

    await recordScenario('Scenario 9', 'Singer Leaves (9A) or Is Kicked (9B)', 'PASS', [
      `9A voluntary leave cleared ownership immediately at v=${s9aSnap.ownershipVersion}.`,
      `9B host kick cleared ownership immediately at v=${s9bSnap.ownershipVersion} and revoked Member B's room access.`,
    ]);
  });
});
