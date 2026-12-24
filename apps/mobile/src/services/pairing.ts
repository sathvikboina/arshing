// Pairing sagas + Worker control-plane client (spec §5, §6, §11).
// Ordering rule: persist pending saga state in Keystore BEFORE any network call,
// and never generate a new opId on timeout/retry.
import { CONFIG, isSoloDemoEnabled } from '../config';
import {
  applyPartnerSafetyConfirm,
  getCoupleProfile,
  markLocalCodesConfirmed,
  markSafetyMismatch,
  setPartnerDeviceId,
  upsertCoupleProfile,
} from '../storage/db';
import { Keystore } from '../storage/keystore';
import type {
  PairingVerificationState,
  PendingPairing,
  PendingRegistration,
} from '../types/models';
import { randomHex, randomUuidV4, sha256Hex } from '../utils/crypto';
import { parsePairingLink, buildPairingLink } from '../utils/pairingLink';

export class PairingApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string
  ) {
    super(`Pairing API error ${status}: ${code}`);
    this.name = 'PairingApiError';
  }
}

/** Network failure / timeout: the pending saga is kept and retried with the same opId. */
export class PairingNetworkError extends Error {
  constructor(message = 'NETWORK_UNAVAILABLE') {
    super(message);
    this.name = 'PairingNetworkError';
  }
}

interface Identity {
  roomId: string;
  deviceId: string;
  token: string;
}

async function workerCall(
  method: 'GET' | 'POST',
  path: string,
  identity: Identity,
  body?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, any> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);
  let res: Response;
  try {
    res = await fetch(`${CONFIG.workerBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${identity.token}`,
        'X-Arsh-Room-Id': identity.roomId,
        'X-Arsh-Device-Id': identity.deviceId,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: controller.signal,
    });
  } catch {
    throw new PairingNetworkError();
  } finally {
    clearTimeout(timer);
  }
  let json: Record<string, any> = {};
  try {
    json = (await res.json()) as Record<string, any>;
  } catch {
    // Non-JSON response is treated as a transient upstream failure.
    if (res.ok) throw new PairingNetworkError('INVALID_RESPONSE');
  }
  return { status: res.status, body: json };
}

function expectOk(res: { status: number; body: Record<string, any> }): Record<string, any> {
  if (res.status >= 200 && res.status < 300) return res.body;
  const code = typeof res.body.error === 'string' ? res.body.error : `HTTP_${res.status}`;
  // 429/5xx are retryable with the same opId; 4xx terminal errors surface to the UI.
  if (res.status === 429 || res.status >= 500) throw new PairingNetworkError(code);
  throw new PairingApiError(res.status, code);
}

export async function ensureDeviceId(): Promise<string> {
  const existing = await Keystore.getDeviceId();
  if (existing) return existing;
  const id = randomUuidV4();
  await Keystore.setDeviceId(id);
  return id;
}

// ---------- Creator registration saga ----------

export interface RegistrationResult {
  roomId: string;
  invite: string;
  pairingLink: string;
  inviteExpiresAt: number;
  pairingVersion: number;
  resumed: boolean;
}

/**
 * Starts or resumes the creator registration. If a PendingRegistration exists
 * (crash/timeout during register), the exact same registerOpId is retried.
 */
export async function startOrResumeRegistration(myName: string): Promise<RegistrationResult> {
  const deviceId = await ensureDeviceId();
  let pending = await Keystore.getPendingReg();
  const resumed = pending !== null;

  if (!pending) {
    const invite = randomHex(32);
    pending = {
      roomId: randomUuidV4(),
      sharedSecret: randomHex(32),
      deviceToken: randomHex(32),
      deviceId,
      registerOpId: randomUuidV4(),
      invite,
      inviteHash: await sha256Hex(invite),
      pairingVersion: 1,
      createdAt: Date.now(),
      state: 'prepared',
    };
    await Keystore.setPendingReg(pending);
  }

  pending = { ...pending, state: 'registering' };
  await Keystore.setPendingReg(pending);

  const res = await workerCall(
    'POST',
    '/pair/register',
    { roomId: pending.roomId, deviceId: pending.deviceId, token: pending.deviceToken },
    {
      registerOpId: pending.registerOpId,
      inviteHash: pending.inviteHash,
      pairingVersion: pending.pairingVersion,
    }
  );
  const body = expectOk(res);

  // Authoritative 200/201 received -> local commit.
  pending = { ...pending, state: 'registered_local_commit_pending' };
  await Keystore.setPendingReg(pending);

  await Keystore.commitActivePairing({
    roomId: pending.roomId,
    sharedSecret: pending.sharedSecret,
    deviceToken: pending.deviceToken,
    deviceId: pending.deviceId,
  });
  await Keystore.setActiveInvite(pending.invite);
  await upsertCoupleProfile({
    myName,
    partnerName: '',
    partnerDeviceId: null,
    pairingVersion: pending.pairingVersion,
    verificationState: 'unverified',
  });
  await Keystore.clearPendingReg();

  return {
    roomId: pending.roomId,
    invite: pending.invite,
    pairingLink: buildPairingLink({
      roomId: pending.roomId,
      sharedSecret: pending.sharedSecret,
      invite: pending.invite,
      inviterName: myName,
      pairingVersion: pending.pairingVersion,
    }),
    inviteExpiresAt: Number(body.inviteExpiresAt ?? pending.createdAt + 15 * 60_000),
    pairingVersion: pending.pairingVersion,
    resumed,
  };
}

/** Explicit user action for terminal 401/409 during registration. */
export async function cancelPendingRegistration(): Promise<void> {
  await Keystore.clearPendingReg();
  await Keystore.clearActivePairing();
}

// ---------- Awaiting-partner status ----------

export interface PairStatus {
  state: 'awaiting_partner' | 'paired' | 'revoked';
  pairingVersion: number;
  partnerDeviceId: string | null;
  inviteExpiresAt: number | null;
}

export async function pollPairingStatus(): Promise<PairStatus> {
  const identity = await activeIdentity();
  const res = await workerCall('GET', '/pair/status', identity);
  const body = expectOk(res);
  const status: PairStatus = {
    state: body.state,
    pairingVersion: Number(body.pairingVersion),
    partnerDeviceId: body.partnerDeviceId ?? null,
    inviteExpiresAt: body.inviteExpiresAt ?? null,
  };
  if (status.state === 'paired') {
    // Wipe the raw invite the moment the DO reports paired.
    await Keystore.clearActiveInvite();
    if (status.partnerDeviceId) await setPartnerDeviceId(status.partnerDeviceId);
  }
  return status;
}

export async function regenerateInvite(): Promise<{ invite: string; pairingLink: string; inviteExpiresAt: number }> {
  const identity = await activeIdentity();
  const roomId = await Keystore.getRoomId();
  const sharedSecret = await Keystore.getSharedSecret();
  if (!roomId || !sharedSecret) throw new Error('NO_ACTIVE_ROOM');
  const profile = await getCoupleProfile();
  const invite = randomHex(32);
  const inviteHash = await sha256Hex(invite);
  const res = await workerCall('POST', '/pair/regenerate-invite', identity, { inviteHash });
  const body = expectOk(res);
  await Keystore.setActiveInvite(invite);
  const pairingVersion = Number(body.pairingVersion ?? profile?.pairing_version ?? 1);
  return {
    invite,
    pairingLink: buildPairingLink({
      roomId,
      sharedSecret,
      invite,
      inviterName: profile?.my_name || 'Partner',
      pairingVersion,
    }),
    inviteExpiresAt: Number(body.inviteExpiresAt ?? Date.now() + 15 * 60_000),
  };
}

// ---------- Partner B claim saga ----------

export interface ClaimResult {
  roomId: string;
  pairingVersion: number;
  partnerDeviceId: string | null;
  resumed: boolean;
}

export async function claimFromInvite(rawLink: string, myName: string): Promise<ClaimResult> {
  const parsed = parsePairingLink(rawLink);
  if (!parsed.ok) throw new PairingApiError(400, parsed.error);
  const inv = parsed.value;
  const deviceId = await ensureDeviceId();

  let pending = await Keystore.getPendingPair();
  const resumed = pending !== null;
  if (pending && (pending.invite !== inv.invite || pending.roomId !== inv.roomId)) {
    // A different invite supersedes the old pending claim.
    await Keystore.clearPendingPair();
    pending = null;
  }
  if (!pending) {
    pending = {
      roomId: inv.roomId,
      sharedSecret: inv.sharedSecret,
      deviceToken: randomHex(32),
      deviceId,
      claimOpId: randomUuidV4(),
      invite: inv.invite,
      inviterName: inv.inviterName,
      pairingVersion: inv.pairingVersion,
      createdAt: Date.now(),
      state: 'prepared',
    };
    await Keystore.setPendingPair(pending);
  }

  pending = { ...pending, state: 'claiming' };
  await Keystore.setPendingPair(pending);

  const res = await workerCall(
    'POST',
    '/pair/claim',
    { roomId: pending.roomId, deviceId: pending.deviceId, token: pending.deviceToken },
    { claimOpId: pending.claimOpId, invite: pending.invite }
  );
  const body = expectOk(res);

  pending = { ...pending, state: 'claimed_local_commit_pending' };
  await Keystore.setPendingPair(pending);

  await Keystore.commitActivePairing({
    roomId: pending.roomId,
    sharedSecret: pending.sharedSecret,
    deviceToken: pending.deviceToken,
    deviceId: pending.deviceId,
  });
  await upsertCoupleProfile({
    myName,
    partnerName: pending.inviterName,
    partnerDeviceId: body.creatorDeviceId ?? null,
    pairingVersion: pending.pairingVersion,
    verificationState: 'unverified',
  });
  await Keystore.clearPendingPair();

  return {
    roomId: pending.roomId,
    pairingVersion: pending.pairingVersion,
    partnerDeviceId: body.creatorDeviceId ?? null,
    resumed,
  };
}

// ---------- Solo Demo Mode ----------

/** 100% local, zero Keystore room tokens, zero Worker/Supabase calls (Test AM). */
export async function enterSoloDemoMode(
  myName = 'Me',
  dbOverride?: { upsertCoupleProfile: typeof upsertCoupleProfile }
): Promise<void> {
  if (!isSoloDemoEnabled()) throw new Error('SOLO_DEMO_DISABLED');
  const db = dbOverride ?? { upsertCoupleProfile };
  await db.upsertCoupleProfile({
    myName,
    partnerName: 'Solo Demo',
    partnerDeviceId: null,
    isDemoMode: true,
    pairingVersion: 1,
    verificationState: 'verified',
  });
}

// ---------- Safety-code confirmation (Test H) ----------

export async function submitCodesMatch(): Promise<PairingVerificationState> {
  return markLocalCodesConfirmed();
}

export async function receivePartnerConfirm(): Promise<PairingVerificationState> {
  return applyPartnerSafetyConfirm();
}

export async function submitCodesMismatch(): Promise<void> {
  await markSafetyMismatch();
  await revokeRoom().catch(() => undefined);
}

// ---------- Revoke / Relink helpers ----------

async function activeIdentity(): Promise<Identity> {
  const [roomId, deviceId, token] = await Promise.all([
    Keystore.getRoomId(),
    Keystore.getDeviceId(),
    Keystore.getDeviceToken(),
  ]);
  if (!roomId || !deviceId || !token) throw new Error('NO_ACTIVE_PAIRING');
  return { roomId, deviceId, token };
}

export async function revokeRoom(): Promise<void> {
  const identity = await activeIdentity();
  const res = await workerCall('POST', '/pair/revoke', identity, { opId: randomUuidV4() });
  expectOk(res);
  await Keystore.clearActivePairing();
  await Keystore.clearPendingReg();
  await Keystore.clearPendingPair();
}

export async function fetchTurnCredentials(): Promise<
  Array<{ urls: string | string[]; username?: string; credential?: string }>
> {
  const identity = await activeIdentity();
  const res = await workerCall('POST', '/turn-credentials', identity, {});
  const body = expectOk(res);
  const servers = body.iceServers;
  return Array.isArray(servers) ? servers : [];
}
