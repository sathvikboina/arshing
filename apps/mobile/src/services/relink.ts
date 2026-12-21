// Phase 3 §11: crash-recoverable relinking saga.
// Ordering rule: persist arsh_pending_relink BEFORE any network call; every
// retry reuses the exact immutable oldRevokeOpId / newRegisterOpId so the
// Worker's op_receipts replay path is idempotent.
import { CONFIG } from '../config';
import type { ArshDbApi } from '../storage/db';
import { Keystore } from '../storage/keystore';
import { randomHex, randomUuidV4, sha256Hex } from '../utils/crypto';
import { buildPairingLink } from '../utils/pairingLink';

export class RelinkApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string
  ) {
    super(`Relink API error ${status}: ${code}`);
    this.name = 'RelinkApiError';
  }
}

export class RelinkNetworkError extends Error {
  constructor(message = 'NETWORK_UNAVAILABLE') {
    super(message);
    this.name = 'RelinkNetworkError';
  }
}

export interface RelinkDeps {
  db: Pick<ArshDbApi, 'getCoupleProfile' | 'commitRelinkProfile'>;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export interface RelinkResult {
  qrPayload: string;
  roomId: string;
  pairingVersion: number;
  inviteExpiresAt: number;
  resumed: boolean;
}

interface Identity {
  roomId: string;
  deviceId: string;
  token: string;
}

async function workerCall(
  fetchFn: typeof fetch,
  method: 'GET' | 'POST',
  path: string,
  identity: Identity,
  body?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, any> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);
  let res: Response;
  try {
    res = await fetchFn(`${CONFIG.workerBaseUrl}${path}`, {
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
    throw new RelinkNetworkError();
  } finally {
    clearTimeout(timer);
  }
  let json: Record<string, any> = {};
  try {
    json = (await res.json()) as Record<string, any>;
  } catch {
    if (res.ok) throw new RelinkNetworkError('INVALID_RESPONSE');
  }
  return { status: res.status, body: json };
}

function expectOk(res: { status: number; body: Record<string, any> }): Record<string, any> {
  if (res.status >= 200 && res.status < 300) return res.body;
  const code = typeof res.body.error === 'string' ? res.body.error : `HTTP_${res.status}`;
  if (res.status === 429 || res.status >= 500) throw new RelinkNetworkError(code);
  throw new RelinkApiError(res.status, code);
}

/**
 * Starts or resumes the relink saga. Safe to call repeatedly on cold start or
 * after network failures; credentials/opIds never change once persisted.
 */
export async function startOrResumeRelink(deps: RelinkDeps): Promise<RelinkResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => Date.now());

  let pending = await Keystore.getPendingRelink();
  const resumed = pending !== null;

  if (!pending) {
    const [oldRoomId, oldDeviceId, oldDeviceToken, profile] = await Promise.all([
      Keystore.getRoomId(),
      Keystore.getDeviceId(),
      Keystore.getDeviceToken(),
      deps.db.getCoupleProfile(),
    ]);
    if (!oldRoomId || !oldDeviceId || !oldDeviceToken) {
      throw new Error('NO_ACTIVE_PAIRING');
    }
    const newInvite = randomHex(32);
    pending = {
      oldRoomId,
      oldDeviceId,
      oldDeviceToken,
      oldRevokeOpId: randomUuidV4(),
      oldRevoked: false,
      newRoomId: randomUuidV4(),
      newRegisterOpId: randomUuidV4(),
      newRegistered: false,
      newSharedSecret: randomHex(32),
      newDeviceToken: randomHex(32),
      newInvite,
      newInviteHash: await sha256Hex(newInvite),
      targetPairingVersion: (profile?.pairing_version ?? 1) + 1,
      createdAt: now(),
    };
    // Persist saga state BEFORE any network call.
    await Keystore.setPendingRelink(pending);
  }

  // Step 2: revoke old room (idempotent replay via oldRevokeOpId).
  if (!pending.oldRevoked) {
    const res = await workerCall(
      fetchFn,
      'POST',
      '/pair/revoke',
      {
        roomId: pending.oldRoomId,
        deviceId: pending.oldDeviceId,
        token: pending.oldDeviceToken,
      },
      { opId: pending.oldRevokeOpId }
    );
    if (res.status === 401) {
      // Old room/token is already unusable; continue relinking.
      pending = { ...pending, oldRevoked: true };
    } else {
      expectOk(res);
      pending = { ...pending, oldRevoked: true };
    }
    await Keystore.setPendingRelink(pending);
  }

  // Step 3: register new room with new device credentials (reuse registerOpId).
  let inviteExpiresAt = pending.createdAt + 15 * 60_000;
  if (!pending.newRegistered) {
    const res = await workerCall(
      fetchFn,
      'POST',
      '/pair/register',
      {
        roomId: pending.newRoomId,
        deviceId: pending.oldDeviceId,
        token: pending.newDeviceToken,
      },
      {
        registerOpId: pending.newRegisterOpId,
        inviteHash: pending.newInviteHash,
        pairingVersion: pending.targetPairingVersion,
      }
    );
    const body = expectOk(res);
    inviteExpiresAt = Number(body.inviteExpiresAt ?? inviteExpiresAt);
    pending = { ...pending, newRegistered: true };
    await Keystore.setPendingRelink(pending);
  }

  // Step 4: commit new local credentials + profile, then clear saga state.
  await Keystore.commitActivePairing({
    roomId: pending.newRoomId,
    sharedSecret: pending.newSharedSecret,
    deviceToken: pending.newDeviceToken,
    deviceId: pending.oldDeviceId,
  });
  await Keystore.setActiveInvite(pending.newInvite);
  await deps.db.commitRelinkProfile(pending.targetPairingVersion);
  await Keystore.clearPendingRelink();

  const profile = await deps.db.getCoupleProfile();
  const qrPayload = buildPairingLink({
    roomId: pending.newRoomId,
    sharedSecret: pending.newSharedSecret,
    invite: pending.newInvite,
    inviterName: profile?.my_name || 'Me',
    pairingVersion: pending.targetPairingVersion,
  });

  return {
    qrPayload,
    roomId: pending.newRoomId,
    pairingVersion: pending.targetPairingVersion,
    inviteExpiresAt,
    resumed,
  };
}
