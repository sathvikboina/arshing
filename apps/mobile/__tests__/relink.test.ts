// Phase 3 Tests AI–AK, AM: crash-recoverable relinking saga, idempotent
// revocation/registration retries, and zero-network Solo Demo Mode.
import { __resetSecureStore } from '../__mocks__/expo-secure-store';
import { createArshbak } from '../src/backup/arshbak';
import { finalizeRecordedClip } from '../src/services/audio';
import { startOrResumeRelink } from '../src/services/relink';
import { restoreFromArshbak } from '../src/services/restore';
import { TransferEngine } from '../src/services/transfer';
import { enterSoloDemoMode } from '../src/services/pairing';
import { Keystore } from '../src/storage/keystore';
import { makeIsolatedFileStore, makePhone, seedSentClip } from './helpers';
import { randomHex, randomUuidV4, sha256Hex } from '../src/utils/crypto';
import { parsePairingLink } from '../src/utils/pairingLink';

const PASSWORD = 'correct-horse-battery';
const NOW = 1_700_000_000_000;

interface Receipt {
  type: 'revoke' | 'register';
  roomId: string;
  deviceId: string;
  token: string;
  body: Record<string, any>;
  response: Record<string, any>;
}

class FakeWorker {
  active: { roomId: string; deviceId: string; token: string } | null = null;
  rooms = new Map<string, { revoked: boolean }>();
  receipts = new Map<string, Receipt>();
  calls: Array<{ path: string; opId?: string; roomId: string; deviceId: string; token: string }> =
    [];
  dropNextRevokeResponse = false;
  dropNextRegisterResponse = false;

  private json(status: number, body: Record<string, any>): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as unknown as Response;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const roomId = headers['X-Arsh-Room-Id'];
    const deviceId = headers['X-Arsh-Device-Id'];
    const token = (headers.Authorization ?? '').replace(/^Bearer /, '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};
    const opId = path === '/pair/revoke' ? body.opId : body.registerOpId;
    this.calls.push({ path, opId, roomId, deviceId, token });

    if (path === '/pair/revoke') {
      const existing = this.receipts.get(String(opId));
      if (existing) {
        if (
          existing.type !== 'revoke' ||
          existing.roomId !== roomId ||
          existing.deviceId !== deviceId ||
          existing.token !== token
        ) {
          return this.json(401, { error: 'UNAUTHORIZED' });
        }
        return this.json(200, {
          ...existing.response,
          idempotentReplay: true,
          state: 'revoked',
        });
      }
      if (
        !this.active ||
        this.active.roomId !== roomId ||
        this.active.deviceId !== deviceId ||
        this.active.token !== token
      ) {
        return this.json(401, { error: 'UNAUTHORIZED' });
      }
      if (this.rooms.get(roomId)?.revoked) {
        return this.json(401, { error: 'UNAUTHORIZED' });
      }
      this.rooms.set(roomId, { revoked: true });
      this.active = null;
      const response = { roomId, state: 'revoked', pairingVersion: 1, revokedAt: NOW };
      this.receipts.set(String(opId), {
        type: 'revoke',
        roomId,
        deviceId,
        token,
        body,
        response,
      });
      if (this.dropNextRevokeResponse) {
        this.dropNextRevokeResponse = false;
        throw new Error('DROP_REVOKE_RESPONSE');
      }
      return this.json(200, response);
    }

    if (path === '/pair/register') {
      const existing = this.receipts.get(String(opId));
      if (existing) {
        if (
          existing.type !== 'register' ||
          existing.roomId !== roomId ||
          existing.deviceId !== deviceId ||
          existing.token !== token ||
          existing.body.inviteHash !== body.inviteHash ||
          existing.body.pairingVersion !== body.pairingVersion
        ) {
          return this.json(409, { error: 'OP_ID_PAYLOAD_MISMATCH' });
        }
        return this.json(200, {
          ...existing.response,
          idempotentReplay: true,
          state: 'awaiting_partner',
        });
      }
      if (this.rooms.has(roomId)) {
        return this.json(409, { error: 'ROOM_EXISTS' });
      }
      this.rooms.set(roomId, { revoked: false });
      this.active = { roomId, deviceId, token };
      const response = {
        roomId,
        state: 'awaiting_partner',
        pairingVersion: body.pairingVersion,
        inviteExpiresAt: NOW + 15 * 60_000,
        creatorDeviceId: deviceId,
      };
      this.receipts.set(String(opId), {
        type: 'register',
        roomId,
        deviceId,
        token,
        body,
        response,
      });
      if (this.dropNextRegisterResponse) {
        this.dropNextRegisterResponse = false;
        throw new Error('DROP_REGISTER_RESPONSE');
      }
      return this.json(201, response);
    }

    return this.json(404, { error: 'NOT_FOUND' });
  };

  async oldTokenStatus(old: { roomId: string; deviceId: string; token: string }): Promise<number> {
    const res = await this.fetch('https://worker.test/pair/revoke', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${old.token}`,
        'X-Arsh-Room-Id': old.roomId,
        'X-Arsh-Device-Id': old.deviceId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ opId: randomUuidV4() }),
    });
    return res.status;
  }
}

async function seedOldPairing(
  phone: Awaited<ReturnType<typeof makePhone>>,
  worker: FakeWorker
): Promise<{ oldRoomId: string; oldDeviceId: string; oldDeviceToken: string }> {
  const oldRoomId = randomUuidV4();
  const oldDeviceId = randomUuidV4();
  const oldDeviceToken = randomHex(32);
  await Keystore.commitActivePairing({
    roomId: oldRoomId,
    sharedSecret: randomHex(32),
    deviceToken: oldDeviceToken,
    deviceId: oldDeviceId,
  });
  await Keystore.setActiveInvite(randomHex(32));
  worker.active = { roomId: oldRoomId, deviceId: oldDeviceId, token: oldDeviceToken };
  worker.rooms.set(oldRoomId, { revoked: false });
  return { oldRoomId, oldDeviceId, oldDeviceToken };
}

async function insertReceivedClip(
  phone: Awaited<ReturnType<typeof makePhone>>,
  fs: ReturnType<typeof makeIsolatedFileStore>['fs'],
  bytes: Uint8Array
): Promise<string> {
  const id = randomUuidV4();
  await fs.writeBytes('vault', `${id}.m4a`, bytes);
  await phone.api.raw.runAsync(
    `INSERT INTO clips (
       id, direction, audio_state, local_uri, file_size_bytes, duration_ms,
       checksum_sha256, context_tag, memory_note, transfer_state,
       attempt_count, next_retry_at, last_error, created_at,
       delivered_at, received_at, is_favorite, played_count, last_played_at
     ) VALUES (?, 'received', 'present', ?, ?, 4000, ?, 'Evening', NULL, 'received', 0, NULL, NULL, ?, NULL, ?, 0, 0, NULL)`,
    id,
    `arsh/vault/${id}.m4a`,
    bytes.byteLength,
    sha256Hex(bytes),
    1_700_000_000_000,
    1_700_000_005_000
  );
  return id;
}

beforeEach(() => {
  __resetSecureStore();
});

describe('AI: lost-phone relinking + restore + MANIFEST_SYNC recovery', () => {
  test('old token 401, surviving vault intact, version++, unverified, directions preserved', async () => {
    const phone = await makePhone('Phone', true);
    const { fs } = makeIsolatedFileStore();
    const worker = new FakeWorker();
    const old = await seedOldPairing(phone, worker);

    const sent = await seedSentClip(phone, fs, { bytes: new Uint8Array([1, 2, 3, 4]) });
    const receivedBytes = new Uint8Array([5, 6, 7, 8, 9]);
    const receivedId = await insertReceivedClip(phone, fs, receivedBytes);
    const sentBytesBefore = Array.from(await fs.readBytes('vault', `${sent.id}.m4a`));
    const receivedBytesBefore = Array.from(await fs.readBytes('vault', `${receivedId}.m4a`));

    // Backup exported before relink (surviving old .arshbak).
    const payloadBefore = await phone.api.exportBackupPayload('Me', 'Partner', 1, fs);
    const backupRaw = createArshbak(payloadBefore, PASSWORD, { iterations: 310_000 });

    const result = await startOrResumeRelink({
      db: phone.api,
      fetchFn: worker.fetch,
      now: () => NOW,
    });

    expect(result.pairingVersion).toBe(2);
    expect(result.inviteExpiresAt).toBe(NOW + 15 * 60_000);
    const parsed = parsePairingLink(result.qrPayload);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.roomId).not.toBe(old.oldRoomId);
      expect(parsed.value.pairingVersion).toBe(2);
      expect(parsed.value.roomId).toBe(await Keystore.getRoomId());
    }

    // Old room credentials now return 401.
    expect(
      await worker.oldTokenStatus({
        roomId: old.oldRoomId,
        deviceId: old.oldDeviceId,
        token: old.oldDeviceToken,
      })
    ).toBe(401);

    // New credentials active; saga cleared; profile bumped and reset to unverified.
    expect(await Keystore.getRoomId()).toBe(result.roomId);
    expect(await Keystore.getDeviceToken()).not.toBe(old.oldDeviceToken);
    expect(await Keystore.getPendingRelink()).toBeNull();
    const profile = await phone.api.getCoupleProfile();
    expect(profile?.pairing_version).toBe(2);
    expect(profile?.pairing_verification_state).toBe('unverified');
    expect(profile?.partner_device_id).toBeNull();

    // Surviving local Vault stays byte-for-byte intact.
    expect(Array.from(await fs.readBytes('vault', `${sent.id}.m4a`))).toEqual(sentBytesBefore);
    expect(Array.from(await fs.readBytes('vault', `${receivedId}.m4a`))).toEqual(
      receivedBytesBefore
    );
    expect((await phone.api.getAllClips()).length).toBe(2);

    // Restoring the old backup recovers both directions with playable audio.
    const newPhone = await makePhone('RestoredPhone', false);
    const { fs: newFs } = makeIsolatedFileStore();
    await restoreFromArshbak(newFs, newPhone.api, backupRaw, PASSWORD);
    const sentRow = await newPhone.api.getClipById(sent.id);
    const receivedRow = await newPhone.api.getClipById(receivedId);
    expect(sentRow?.direction).toBe('sent');
    expect(sentRow?.audio_state).toBe('present');
    expect(receivedRow?.direction).toBe('received');
    expect(receivedRow?.audio_state).toBe('present');
    expect(Array.from(await newFs.readBytes('vault', `${receivedId}.m4a`))).toEqual(
      receivedBytesBefore
    );
  });
});

describe('AJ: interrupted revocation', () => {
  test('dropped /pair/revoke response retries with the same oldRevokeOpId', async () => {
    const phone = await makePhone('Phone', true);
    const worker = new FakeWorker();
    await seedOldPairing(phone, worker);
    worker.dropNextRevokeResponse = true;

    await expect(
      startOrResumeRelink({ db: phone.api, fetchFn: worker.fetch, now: () => NOW })
    ).rejects.toMatchObject({ name: 'RelinkNetworkError' });

    const pendingAfterCrash = await Keystore.getPendingRelink();
    expect(pendingAfterCrash).not.toBeNull();
    expect(pendingAfterCrash?.oldRevoked).toBe(false);
    expect(pendingAfterCrash?.newRegistered).toBe(false);

    const result = await startOrResumeRelink({
      db: phone.api,
      fetchFn: worker.fetch,
      now: () => NOW,
    });
    expect(result.resumed).toBe(true);

    const revokeCalls = worker.calls.filter((c) => c.path === '/pair/revoke');
    expect(revokeCalls).toHaveLength(2);
    expect(revokeCalls[0].opId).toBe(pendingAfterCrash?.oldRevokeOpId);
    expect(revokeCalls[1].opId).toBe(pendingAfterCrash?.oldRevokeOpId);
    // Retry returned idempotent 200 and registration proceeded exactly once.
    const registerCalls = worker.calls.filter((c) => c.path === '/pair/register');
    expect(registerCalls).toHaveLength(1);
    expect(await Keystore.getPendingRelink()).toBeNull();
  });
});

describe('AK: interrupted relink registration', () => {
  test('dropped /pair/register response retries same newRegisterOpId without 409', async () => {
    const phone = await makePhone('Phone', true);
    const worker = new FakeWorker();
    await seedOldPairing(phone, worker);
    worker.dropNextRegisterResponse = true;

    await expect(
      startOrResumeRelink({ db: phone.api, fetchFn: worker.fetch, now: () => NOW })
    ).rejects.toMatchObject({ name: 'RelinkNetworkError' });

    const pendingAfterCrash = await Keystore.getPendingRelink();
    expect(pendingAfterCrash).not.toBeNull();
    expect(pendingAfterCrash?.oldRevoked).toBe(true);
    expect(pendingAfterCrash?.newRegistered).toBe(false);

    const result = await startOrResumeRelink({
      db: phone.api,
      fetchFn: worker.fetch,
      now: () => NOW,
    });
    expect(result.resumed).toBe(true);
    expect(result.roomId).toBe(pendingAfterCrash?.newRoomId);

    const registerCalls = worker.calls.filter((c) => c.path === '/pair/register');
    expect(registerCalls).toHaveLength(2);
    expect(registerCalls[0].opId).toBe(pendingAfterCrash?.newRegisterOpId);
    expect(registerCalls[1].opId).toBe(pendingAfterCrash?.newRegisterOpId);
    // Revocation was already persisted and not repeated.
    expect(worker.calls.filter((c) => c.path === '/pair/revoke')).toHaveLength(1);
    expect(await Keystore.getPendingRelink()).toBeNull();
    expect((await phone.api.getCoupleProfile())?.pairing_version).toBe(2);
  });
});

describe('AM: Solo Demo Mode zero network (explicit build flag)', () => {
  const originalFlag = process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO;
  beforeAll(() => {
    process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO = 'true';
  });
  afterAll(() => {
    if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO;
    else process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO = originalFlag;
  });

  test('record, delete, and local backup work with global fetch forbidden', async () => {
    const phone = await makePhone('DemoPhone', false);
    const { fs } = makeIsolatedFileStore();
    await enterSoloDemoMode('Me', phone.api);
    const profile = await phone.api.getCoupleProfile();
    expect(profile?.is_demo_mode).toBe(1);
    expect(await Keystore.getRoomId()).toBeNull();

    const fetchSpy = jest.fn(() => {
      throw new Error('NETWORK_FORBIDDEN');
    });
    const originalFetch = global.fetch;
    (global as unknown as { fetch: typeof fetch }).fetch = fetchSpy as unknown as typeof fetch;

    try {
      const engine = new TransferEngine(phone.transferDb, fs);
      const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
      const clip = await finalizeRecordedClip(
        { fs, db: phone.api, transfer: engine, now: () => NOW },
        { bytes, durationMs: 4_000, memoryNote: 'offline' }
      );
      expect(clip).not.toBeNull();
      expect(clip?.audio_state).toBe('present');
      expect(await fs.exists('vault', `${clip!.id}.m4a`)).toBe(true);

      const payload = await phone.api.exportBackupPayload('Me', 'Solo Demo', 1, fs);
      expect(payload.audioFiles.size).toBe(1);
      const backup = createArshbak(payload, PASSWORD, { iterations: 310_000 });
      expect(backup.byteLength).toBeGreaterThan(50);

      await engine.deleteClipLocally(clip!.id, NOW + 1000);
      expect(await phone.api.getClipById(clip!.id)).toBeNull();
      expect(await fs.exists('vault', `${clip!.id}.m4a`)).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      (global as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    }
  });
});
