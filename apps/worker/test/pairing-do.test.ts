import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
// ---------- helpers ----------

const uuid = () => crypto.randomUUID();
const hex64 = () => {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
};

let ipCounter = 0;
const nextIp = () => `10.0.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

interface Identity {
  roomId: string;
  deviceId: string;
  token: string;
}

function makeIdentity(roomId = uuid()): Identity {
  return { roomId, deviceId: uuid(), token: hex64() };
}

interface CallOpts {
  token?: string;
  roomId?: string;
  deviceId?: string;
  body?: Record<string, unknown>;
  ip?: string;
}

async function call(method: 'GET' | 'POST', path: string, id: Partial<Identity>, opts: CallOpts = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token ?? id.token) headers.Authorization = `Bearer ${opts.token ?? id.token}`;
  if (opts.roomId ?? id.roomId) headers['X-Arsh-Room-Id'] = (opts.roomId ?? id.roomId)!;
  if (opts.deviceId ?? id.deviceId) headers['X-Arsh-Device-Id'] = (opts.deviceId ?? id.deviceId)!;
  headers['CF-Connecting-IP'] = opts.ip ?? nextIp();
  const res = await SELF.fetch(`https://arsh.test${path}`, {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(opts.body ?? {}) : undefined,
  });
  const json = (await res.json()) as Record<string, any>;
  return { status: res.status, body: json };
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Registers a creator and returns the ids + the raw invite. */
async function setupAwaitingRoom(roomId = uuid()) {
  const creator = makeIdentity(roomId);
  const invite = hex64();
  const registerOpId = uuid();
  const inviteHash = await sha256Hex(invite);
  const res = await call('POST', '/pair/register', creator, {
    body: { registerOpId, inviteHash, pairingVersion: 1 },
  });
  expect(res.status).toBe(201);
  return { creator, invite, registerOpId, inviteHash };
}

async function setupPairedRoom(roomId = uuid()) {
  const { creator, invite, registerOpId, inviteHash } = await setupAwaitingRoom(roomId);
  const partner = makeIdentity(roomId);
  const claimOpId = uuid();
  const res = await call('POST', '/pair/claim', partner, {
    body: { claimOpId, invite },
  });
  expect(res.status).toBe(200);
  return { creator, partner, invite, claimOpId, registerOpId, inviteHash };
}

function roomStub(roomId: string) {
  const doId = env.ROOM_DO.idFromName(roomId);
  return env.ROOM_DO.get(doId);
}

// ---------- Tests A–G, AJ, AK ----------

describe('Test A — register success + response loss (unpaired)', () => {
  it('returns 201 first, then idempotent 200 replay with identical body', async () => {
    const creator = makeIdentity();
    const invite = hex64();
    const inviteHash = await sha256Hex(invite);
    const registerOpId = uuid();
    const body = { registerOpId, inviteHash, pairingVersion: 1 };

    const first = await call('POST', '/pair/register', creator, { body });
    expect(first.status).toBe(201);
    expect(first.body.state).toBe('awaiting_partner');
    expect(first.body.roomId).toBe(creator.roomId);
    expect(first.body.creatorDeviceId).toBe(creator.deviceId);
    expect(typeof first.body.inviteExpiresAt).toBe('number');

    const second = await call('POST', '/pair/register', creator, { body });
    expect(second.status).toBe(200);
    expect(second.body.idempotentReplay).toBe(true);
    expect(second.body.roomId).toBe(first.body.roomId);
    expect(second.body.state).toBe('awaiting_partner');

    // No second room/device was created
    await runInDurableObject(roomStub(creator.roomId), (_inst, state) => {
      const rooms = state.storage.sql.exec('SELECT COUNT(*) AS c FROM rooms').one() as { c: number };
      const devices = state.storage.sql.exec('SELECT COUNT(*) AS c FROM devices').one() as { c: number };
      expect(rooms.c).toBe(1);
      expect(devices.c).toBe(1);
    });
  });
});

describe('Test B — register retry after room paired', () => {
  it('returns 200 from immutable receipt with state paired (not 409 ROOM_EXISTS)', async () => {
    const { creator, partner, registerOpId, inviteHash } = await setupPairedRoom();

    const retry = await call('POST', '/pair/register', creator, {
      body: { registerOpId, inviteHash, pairingVersion: 1 },
    });
    expect(retry.status).toBe(200);
    expect(retry.body.idempotentReplay).toBe(true);
    expect(retry.body.state).toBe('paired');

    // Room is still paired and only the two devices exist.
    const status = await call('GET', '/pair/status', creator);
    expect(status.status).toBe(200);
    expect(status.body.state).toBe('paired');
    expect(status.body.partnerDeviceId).toBe(partner.deviceId);
  });

  it('rejects a brand-new register op on an existing room with 409 ROOM_EXISTS', async () => {
    const { creator } = await setupPairedRoom();
    const res = await call('POST', '/pair/register', creator, {
      body: { registerOpId: uuid(), inviteHash: hex64(), pairingVersion: 1 },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('ROOM_EXISTS');
  });
});

describe('Test C — duplicate opId with changed creds/payload', () => {
  it('rejects 401 UNAUTHORIZED on different Bearer', async () => {
    const { creator, registerOpId, inviteHash } = await setupPairedRoom();
    const res = await call('POST', '/pair/register', creator, {
      token: hex64(),
      body: { registerOpId, inviteHash, pairingVersion: 1 },
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('UNAUTHORIZED');
  });

  it('rejects 401 on different deviceId', async () => {
    const { creator, registerOpId, inviteHash } = await setupPairedRoom();
    const res = await call('POST', '/pair/register', creator, {
      deviceId: uuid(),
      body: { registerOpId, inviteHash, pairingVersion: 1 },
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('UNAUTHORIZED');
  });

  it('rejects 409 OP_ID_PAYLOAD_MISMATCH on different inviteHash', async () => {
    const { creator, registerOpId } = await setupPairedRoom();
    const res = await call('POST', '/pair/register', creator, {
      body: { registerOpId, inviteHash: hex64(), pairingVersion: 1 },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('OP_ID_PAYLOAD_MISMATCH');
  });

  it('rejects 409 OP_ID_PAYLOAD_MISMATCH on different pairingVersion', async () => {
    const { creator, registerOpId, inviteHash } = await setupPairedRoom();
    const res = await call('POST', '/pair/register', creator, {
      body: { registerOpId, inviteHash, pairingVersion: 2 },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('OP_ID_PAYLOAD_MISMATCH');
  });
});

describe('Test D — claim response loss & retry', () => {
  it('rejects a different device retrying an already-used claimOpId with 401', async () => {
    const { creator, invite, claimOpId } = await setupPairedRoom();
    const partner = makeIdentity(creator.roomId);

    // Different device retrying the same opId is an auth failure, not a replay.
    const hijack = await call('POST', '/pair/claim', partner, {
      body: { claimOpId, invite },
    });
    expect(hijack.status).toBe(401);
  });

  it('replays the original claim for the same partner credentials', async () => {
    const roomId = uuid();
    const { creator, invite } = await setupAwaitingRoom(roomId);
    const partner = makeIdentity(roomId);
    const claimOpId = uuid();

    const first = await call('POST', '/pair/claim', partner, { body: { claimOpId, invite } });
    expect(first.status).toBe(200);
    expect(first.body.state).toBe('paired');
    expect(first.body.partnerDeviceId).toBe(partner.deviceId);

    const retry = await call('POST', '/pair/claim', partner, { body: { claimOpId, invite } });
    expect(retry.status).toBe(200);
    expect(retry.body.idempotentReplay).toBe(true);
    expect(retry.body.state).toBe('paired');

    // Same opId with a different payload must not replay.
    const tampered = await call('POST', '/pair/claim', partner, {
      body: { claimOpId, invite: hex64() },
    });
    expect(tampered.status).toBe(409);
    expect(tampered.body.error).toBe('OP_ID_PAYLOAD_MISMATCH');

    await runInDurableObject(roomStub(roomId), (_inst, state) => {
      const devices = state.storage.sql.exec('SELECT COUNT(*) AS c FROM devices').one() as { c: number };
      expect(devices.c).toBe(2);
    });
  });
});

describe('Test E — third-device rejection', () => {
  it('rejects a third device with 409 ALREADY_PAIRED and keeps device count at 2', async () => {
    const { creator, invite } = await setupPairedRoom();
    const deviceC = makeIdentity(creator.roomId);
    const res = await call('POST', '/pair/claim', deviceC, {
      body: { claimOpId: uuid(), invite },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('ALREADY_PAIRED');

    await runInDurableObject(roomStub(creator.roomId), (_inst, state) => {
      const devices = state.storage.sql.exec('SELECT COUNT(*) AS c FROM devices').one() as { c: number };
      expect(devices.c).toBe(2);
    });
  });
});

describe('Test F — expired & regenerated invites + 5-strike burn', () => {
  it('burns the invite after 5 wrong attempts; valid invite no longer works until regenerated', async () => {
    const { creator, invite } = await setupAwaitingRoom();
    const partner = makeIdentity(creator.roomId);

    for (let i = 0; i < 4; i++) {
      const bad = await call('POST', '/pair/claim', partner, {
        body: { claimOpId: uuid(), invite: hex64() },
      });
      expect(bad.status).toBe(403);
      expect(bad.body.error).toBe('INVALID_INVITE');
    }
    const fifth = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite: hex64() },
    });
    expect(fifth.status).toBe(403);
    expect(fifth.body.error).toBe('INVITE_BURNED');

    // Even the correct invite is dead now.
    const afterBurn = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite },
    });
    expect(afterBurn.status).toBe(403);
    expect(afterBurn.body.error).toBe('INVITE_BURNED');

    // Creator regenerates: old invite fails, new invite succeeds.
    const newInvite = hex64();
    const newInviteHash = await sha256Hex(newInvite);
    const regen = await call('POST', '/pair/regenerate-invite', creator, {
      body: { inviteHash: newInviteHash },
    });
    expect(regen.status).toBe(200);
    expect(regen.body.state).toBe('awaiting_partner');

    const oldInvite = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite },
    });
    expect(oldInvite.status).toBe(403);
    expect(oldInvite.body.error).toBe('INVALID_INVITE');

    const fresh = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite: newInvite },
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.state).toBe('paired');
  });

  it('rejects an expired invite with 410 INVITE_EXPIRED', async () => {
    const { creator, invite } = await setupAwaitingRoom();
    await runInDurableObject(roomStub(creator.roomId), (_inst, state) => {
      state.storage.sql.exec('UPDATE rooms SET invite_expires_at = ?', Date.now() - 1_000);
    });
    const partner = makeIdentity(creator.roomId);
    const res = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite },
    });
    expect(res.status).toBe(410);
    expect(res.body.error).toBe('INVITE_EXPIRED');
  });

  it('allows only the creator to regenerate and refuses once paired', async () => {
    const roomId = uuid();
    const { creator, invite } = await setupAwaitingRoom(roomId);
    const partner = makeIdentity(roomId);

    const nonCreator = await call('POST', '/pair/regenerate-invite', partner, {
      body: { inviteHash: hex64() },
    });
    expect(nonCreator.status).toBe(401); // not a device of the room yet

    const claimed = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite },
    });
    expect(claimed.status).toBe(200);

    const afterPaired = await call('POST', '/pair/regenerate-invite', creator, {
      body: { inviteHash: hex64() },
    });
    expect(afterPaired.status).toBe(409);
    expect(afterPaired.body.error).toBe('ALREADY_PAIRED');

    const partnerRegen = await call('POST', '/pair/regenerate-invite', partner, {
      body: { inviteHash: hex64() },
    });
    expect(partnerRegen.status).toBe(403);
    expect(partnerRegen.body.error).toBe('CREATOR_ONLY');
  });
});

describe('Test G — auth swap & spoofed body tokenHash', () => {
  it('rejects swapped deviceId/token with 401 UNAUTHORIZED', async () => {
    const { creator, partner } = await setupPairedRoom();

    // Creator's deviceId with partner's token
    const swapped = await call('GET', '/pair/status', {
      roomId: creator.roomId,
      deviceId: creator.deviceId,
      token: partner.token,
    });
    expect(swapped.status).toBe(401);
    expect(swapped.body.error).toBe('UNAUTHORIZED');

    // Partner's deviceId with creator's token
    const swapped2 = await call('GET', '/pair/status', {
      roomId: creator.roomId,
      deviceId: partner.deviceId,
      token: creator.token,
    });
    expect(swapped2.status).toBe(401);

    // Partner's token with a different roomId (same DO name differs → room not found)
    const otherRoom = await call('GET', '/pair/status', {
      roomId: uuid(),
      deviceId: partner.deviceId,
      token: partner.token,
    });
    expect(otherRoom.status).toBe(404);
    expect(otherRoom.body.error).toBe('ROOM_NOT_FOUND');
  });

  it('rejects a mismatched optional body tokenHash with 400 INVALID_TOKEN_HASH', async () => {
    const creator = makeIdentity();
    const body = { registerOpId: uuid(), inviteHash: hex64(), pairingVersion: 1, tokenHash: hex64() };
    const res = await call('POST', '/pair/register', creator, { body });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_TOKEN_HASH');

    // Matching body tokenHash is accepted.
    const goodHash = await sha256Hex(creator.token);
    const ok = await call('POST', '/pair/register', creator, {
      body: { ...body, tokenHash: goodHash },
    });
    expect(ok.status).toBe(201);

    // No state was mutated by the rejected request.
    await runInDurableObject(roomStub(creator.roomId), (_inst, state) => {
      const receipts = state.storage.sql.exec('SELECT COUNT(*) AS c FROM op_receipts').one() as { c: number };
      expect(receipts.c).toBe(1);
    });
  });

  it('rejects missing/invalid headers', async () => {
    const creator = makeIdentity();
    const noBearer = await call('POST', '/pair/register', creator, {
      token: 'not-hex',
      body: { registerOpId: uuid(), inviteHash: hex64(), pairingVersion: 1 },
    });
    expect(noBearer.status).toBe(401);
    expect(noBearer.body.error).toBe('MISSING_OR_INVALID_BEARER');

    const badRoom = await call('POST', '/pair/register', creator, {
      roomId: 'not-a-uuid',
      body: { registerOpId: uuid(), inviteHash: hex64(), pairingVersion: 1 },
    });
    expect(badRoom.status).toBe(400);
    expect(badRoom.body.error).toBe('INVALID_ROOM_ID');
  });
});

describe('Test AJ — interrupted revocation', () => {
  it('replays revoke idempotently, invalidates old tokens, and rejects new opIds after revoke', async () => {
    const { creator, partner } = await setupPairedRoom();
    const opId = uuid();

    const first = await call('POST', '/pair/revoke', creator, { body: { opId } });
    expect(first.status).toBe(200);
    expect(first.body.state).toBe('revoked');
    expect(typeof first.body.revokedAt).toBe('number');

    // Retry with the exact same opId + old credentials → idempotent 200.
    const replay = await call('POST', '/pair/revoke', creator, { body: { opId } });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.state).toBe('revoked');

    // Status with either old credential → 401 TOKEN_REVOKED.
    for (const who of [creator, partner]) {
      const st = await call('GET', '/pair/status', who);
      expect(st.status).toBe(401);
      expect(st.body.error).toBe('TOKEN_REVOKED');
    }

    // A different opId cannot revoke again.
    const newOp = await call('POST', '/pair/revoke', creator, { body: { opId: uuid() } });
    expect(newOp.status).toBe(401);
    expect(newOp.body.error).toBe('TOKEN_REVOKED');

    // Devices are cleared, only the revoke receipt remains.
    await runInDurableObject(roomStub(creator.roomId), (_inst, state) => {
      const devices = state.storage.sql.exec('SELECT COUNT(*) AS c FROM devices').one() as { c: number };
      const receipts = state.storage.sql.exec('SELECT op_type FROM op_receipts').toArray() as Array<{ op_type: string }>;
      expect(devices.c).toBe(0);
      expect(receipts.map((r) => r.op_type)).toEqual(['revoke']);
    });
  });

  it('lets the creator revoke an awaiting_partner room too', async () => {
    const { creator, invite } = await setupAwaitingRoom();
    const res = await call('POST', '/pair/revoke', creator, { body: { opId: uuid() } });
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('revoked');

    const partner = makeIdentity(creator.roomId);
    const claim = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite },
    });
    expect(claim.status).toBe(403);
    expect(claim.body.error).toBe('ROOM_REVOKED');
  });
});

describe('Test AK — interrupted relink registration', () => {
  it('resumes new-room registration with the same newRegisterOpId after partner already claimed', async () => {
    const old = await setupPairedRoom();
    const revokeOpId = uuid();
    const revoked = await call('POST', '/pair/revoke', old.creator, { body: { opId: revokeOpId } });
    expect(revoked.status).toBe(200);

    // Step 3 of the relink saga: register a brand-new room with a fresh opId.
    const newRoomId = uuid();
    const newCreator = makeIdentity(newRoomId);
    const newInvite = hex64();
    const newInviteHash = await sha256Hex(newInvite);
    const newRegisterOpId = uuid();
    const registerBody = { registerOpId: newRegisterOpId, inviteHash: newInviteHash, pairingVersion: 2 };

    const reg = await call('POST', '/pair/register', newCreator, { body: registerBody });
    expect(reg.status).toBe(201);
    expect(reg.body.pairingVersion).toBe(2);

    // Partner B (returning device, new identity) claims the new invite.
    const returning = makeIdentity(newRoomId);
    const claim = await call('POST', '/pair/claim', returning, {
      body: { claimOpId: uuid(), invite: newInvite },
    });
    expect(claim.status).toBe(200);

    // Response to /pair/register was lost → retry with the exact same newRegisterOpId.
    const retry = await call('POST', '/pair/register', newCreator, { body: registerBody });
    expect(retry.status).toBe(200);
    expect(retry.body.idempotentReplay).toBe(true);
    expect(retry.body.state).toBe('paired');
    expect(retry.body.pairingVersion).toBe(2);

    // Old room stays revoked; new room is healthy.
    const oldStatus = await call('GET', '/pair/status', old.creator);
    expect(oldStatus.status).toBe(401);
    expect(oldStatus.body.error).toBe('TOKEN_REVOKED');

    const newStatus = await call('GET', '/pair/status', returning);
    expect(newStatus.status).toBe(200);
    expect(newStatus.body.state).toBe('paired');
    expect(newStatus.body.partnerDeviceId).toBe(newCreator.deviceId);
  });
});

// ---------- Quotas, alarms & misc ----------

describe('Quotas', () => {
  it('enforces 30 status calls/min/room', async () => {
    const { creator } = await setupPairedRoom();
    for (let i = 0; i < 30; i++) {
      const r = await call('GET', '/pair/status', creator);
      expect(r.status).toBe(200);
    }
    const limited = await call('GET', '/pair/status', creator);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('RATE_LIMITED');
  });

  it('enforces 10 regenerations/hr/room', async () => {
    const { creator } = await setupAwaitingRoom();
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', '/pair/regenerate-invite', creator, {
        body: { inviteHash: hex64() },
      });
      expect(r.status).toBe(200);
    }
    const limited = await call('POST', '/pair/regenerate-invite', creator, {
      body: { inviteHash: hex64() },
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('RATE_LIMITED');
  });

  it('reserves TURN quota atomically (20/hr/room) and fails closed when TURN is unconfigured', async () => {
    const { creator } = await setupPairedRoom();
    for (let i = 0; i < 20; i++) {
      const r = await call('POST', '/turn-credentials', creator, { body: {} });
      expect(r.status).toBe(503);
      expect(r.body.error).toBe('TURN_UNCONFIGURED');
    }
    const limited = await call('POST', '/turn-credentials', creator, { body: {} });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('RATE_LIMITED');
  });

  it('rejects push-nudge with invalid token/template and non-paired rooms', async () => {
    const { creator } = await setupAwaitingRoom();
    const notPaired = await call('POST', '/push-nudge', creator, {
      body: { template: 'clip_waiting', pushToken: 'ExpoPushToken[abc123]' },
    });
    expect(notPaired.status).toBe(409);
    expect(notPaired.body.error).toBe('NOT_PAIRED');

    const badToken = await call('POST', '/push-nudge', creator, {
      body: { template: 'clip_waiting', pushToken: 'garbage' },
    });
    expect(badToken.status).toBe(400);
    expect(badToken.body.error).toBe('INVALID_PUSH_TOKEN');

    const paired = await setupPairedRoom();
    const badTemplate = await call('POST', '/push-nudge', paired.creator, {
      body: { template: 'custom user text', pushToken: 'ExpoPushToken[abc123]' },
    });
    expect(badTemplate.status).toBe(400);
    expect(badTemplate.body.error).toBe('INVALID_TEMPLATE');
  });
});

describe('Chained alarms', () => {
  it('abandon_24h: unclaimed room is deleted by the alarm', async () => {
    const { creator } = await setupAwaitingRoom();
    const stub = roomStub(creator.roomId);
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    await runInDurableObject(stub, (_inst, state) => {
      const tables = state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray() as Array<{ name: string }>;
      expect(tables).toEqual([]);
    });
  });

  it('revoke_wipe_24h → purge_30d → deleteAll', async () => {
    const { creator } = await setupPairedRoom();
    const stub = roomStub(creator.roomId);
    const revoke = await call('POST', '/pair/revoke', creator, { body: { opId: uuid() } });
    expect(revoke.status).toBe(200);

    // First alarm: wipes op_receipts, advances to purge_30d, schedules next alarm.
    const first = await runDurableObjectAlarm(stub);
    expect(first).toBe(true);
    await runInDurableObject(stub, async (_inst, state) => {
      const receipts = state.storage.sql.exec('SELECT COUNT(*) AS c FROM op_receipts').one() as { c: number };
      const room = state.storage.sql.exec('SELECT alarm_phase FROM rooms').one() as { alarm_phase: string };
      expect(receipts.c).toBe(0);
      expect(room.alarm_phase).toBe('purge_30d');
      const alarmAt = await state.storage.getAlarm();
      expect(alarmAt).not.toBeNull();
      expect(alarmAt! - Date.now()).toBeGreaterThan(28 * 86_400_000);
    });

    // Second alarm (30-day purge): wipe everything.
    const second = await runDurableObjectAlarm(stub);
    expect(second).toBe(true);
    await runInDurableObject(stub, (_inst, state) => {
      const tables = state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray() as Array<{ name: string }>;
      expect(tables).toEqual([]);
      // All tables (including quotas) are gone after deleteAll().
      expect(() => state.storage.sql.exec('SELECT COUNT(*) AS c FROM quotas')).toThrow();
    });
  });

  it('claim cancels the abandon alarm', async () => {
    const { creator, invite } = await setupAwaitingRoom();
    const partner = makeIdentity(creator.roomId);
    const stub = roomStub(creator.roomId);
    await runInDurableObject(stub, async (_inst, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    const claim = await call('POST', '/pair/claim', partner, {
      body: { claimOpId: uuid(), invite },
    });
    expect(claim.status).toBe(200);
    await runInDurableObject(stub, async (_inst, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('regenerate-invite extends the abandon_24h alarm', async () => {
    const { creator } = await setupAwaitingRoom();
    const stub = roomStub(creator.roomId);
    const before = await runInDurableObject(stub, async (_inst, state) => {
      const soon = Date.now() + 60_000;
      await state.storage.setAlarm(soon);
      return soon;
    });
    const res = await call('POST', '/pair/regenerate-invite', creator, {
      body: { inviteHash: hex64() },
    });
    expect(res.status).toBe(200);
    await runInDurableObject(stub, async (_inst, state) => {
      const after = await state.storage.getAlarm();
      expect(after).not.toBeNull();
      expect(after!).toBeGreaterThan(before + 23 * 3_600_000);
    });
  });
});
