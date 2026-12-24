import { DurableObject } from 'cloudflare:workers';
import { constantTimeEqualHex, jsonResponse } from './helpers';
import { mintTurnCredentials } from './turn';

export interface Env {
  ROOM_DO: DurableObjectNamespace<ArshRoomDO>;
  REGISTER_LIMITER?: { limit: (opts: { key: string }) => Promise<{ success: boolean }> };
  CLAIM_LIMITER?: { limit: (opts: { key: string }) => Promise<{ success: boolean }> };
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
  EXPO_ACCESS_TOKEN?: string;
  PUSH_TITLE: string;
  PUSH_BODY_CLIP_WAITING: string;
  PUSH_BODY_PARTNER_HERE: string;
}

const MS_MIN = 60_000;
const MS_HR = 3_600_000;
const MS_DAY = 86_400_000;
const INVITE_TTL_MS = 15 * MS_MIN;
const MAX_FAILED_CLAIMS = 5;

export interface InternalDOInput {
  action:
    | 'register'
    | 'claim'
    | 'status'
    | 'regenerate-invite'
    | 'revoke'
    | 'turn-credentials'
    | 'push-nudge';
  roomId: string;
  deviceId: string;
  derivedTokenHash: string;
  payload: Record<string, unknown>;
  precomputed: {
    inviteHash?: string;
    payloadHash?: string;
  };
}

interface RoomRow {
  room_id: string;
  state: 'awaiting_partner' | 'paired' | 'revoked';
  pairing_version: number;
  invite_hash: string | null;
  invite_expires_at: number | null;
  failed_claims: number;
  alarm_phase: 'abandon_24h' | 'revoke_wipe_24h' | 'purge_30d' | null;
  created_at: number;
  updated_at: number;
}

interface ReceiptRow {
  op_id: string;
  op_type: string;
  device_id: string;
  token_hash: string;
  payload_hash: string;
  response_json: string;
  created_at: number;
  expires_at: number | null;
}

interface DeviceRow {
  device_id: string;
  token_hash: string;
  role: 'creator' | 'partner';
  created_at: number;
}

type TxResult =
  | {
      kind: 'ok';
      status: number;
      body: Record<string, unknown>;
      alarm?: { setAt: number } | 'delete';
      external?: { type: 'turn' | 'push'; payload: Record<string, unknown> };
    }
  | { kind: 'err'; status: number; code: string; message?: string };

export class ArshRoomDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS rooms (
          room_id TEXT PRIMARY KEY,
          state TEXT NOT NULL CHECK (state IN ('awaiting_partner', 'paired', 'revoked')),
          pairing_version INTEGER NOT NULL,
          invite_hash TEXT,
          invite_expires_at INTEGER,
          failed_claims INTEGER NOT NULL DEFAULT 0,
          alarm_phase TEXT CHECK (alarm_phase IN ('abandon_24h', 'revoke_wipe_24h', 'purge_30d')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS devices (
          device_id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL CHECK (role IN ('creator', 'partner')),
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS op_receipts (
          op_id TEXT PRIMARY KEY,
          op_type TEXT NOT NULL CHECK (op_type IN ('register', 'claim', 'revoke')),
          device_id TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS quotas (
          bucket_key TEXT PRIMARY KEY,
          window_start INTEGER NOT NULL,
          count INTEGER NOT NULL
        );
      `);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const input = (await request.json()) as InternalDOInput;
    const now = Date.now();
    let result: TxResult;

    switch (input.action) {
      case 'register':
        result = this.handleRegister(input, now);
        break;
      case 'claim':
        result = this.handleClaim(input, now);
        break;
      case 'status':
        result = this.handleStatus(input, now);
        break;
      case 'regenerate-invite':
        result = this.handleRegenerateInvite(input, now);
        break;
      case 'revoke':
        result = this.handleRevoke(input, now);
        break;
      case 'turn-credentials':
        result = this.handleTurnReserve(input, now);
        break;
      case 'push-nudge':
        result = this.handlePushReserve(input, now);
        break;
      default:
        return jsonResponse(404, { error: 'UNKNOWN_ACTION' });
    }

    if (result.kind === 'err') {
      return jsonResponse(result.status, { error: result.code, message: result.message });
    }

    // Alarm updates strictly OUTSIDE transactionSync()
    if (result.alarm === 'delete') {
      await this.ctx.storage.deleteAlarm();
    } else if (result.alarm && 'setAt' in result.alarm) {
      await this.ctx.storage.setAlarm(result.alarm.setAt);
    }

    // External fetch() calls strictly OUTSIDE transactionSync(); fail-closed quota (never refunded)
    if (result.external?.type === 'turn') {
      return this.executeTurnFetch();
    }
    if (result.external?.type === 'push') {
      return this.executePushFetch(result.external.payload);
    }

    return jsonResponse(result.status, result.body);
  }

  private getRoom(): RoomRow | null {
    const rows = this.ctx.storage.sql
      .exec('SELECT * FROM rooms LIMIT 1')
      .toArray() as unknown as RoomRow[];
    return rows[0] ?? null;
  }

  private getDevice(deviceId: string): DeviceRow | null {
    const rows = this.ctx.storage.sql
      .exec('SELECT * FROM devices WHERE device_id = ?', deviceId)
      .toArray() as unknown as DeviceRow[];
    return rows[0] ?? null;
  }

  private checkReceipt(
    opId: string,
    expectedType: 'register' | 'claim' | 'revoke',
    deviceId: string,
    derivedTokenHash: string,
    payloadHash: string,
    now: number
  ): TxResult | 'miss' {
    const rows = this.ctx.storage.sql
      .exec('SELECT * FROM op_receipts WHERE op_id = ?', opId)
      .toArray() as unknown as ReceiptRow[];
    const receipt = rows[0];
    if (!receipt) return 'miss';
    if (receipt.expires_at !== null && now > receipt.expires_at) return 'miss';

    if (
      receipt.device_id !== deviceId ||
      !constantTimeEqualHex(receipt.token_hash, derivedTokenHash)
    ) {
      return { kind: 'err', status: 401, code: 'UNAUTHORIZED' };
    }
    if (receipt.op_type !== expectedType || !constantTimeEqualHex(receipt.payload_hash, payloadHash)) {
      return { kind: 'err', status: 409, code: 'OP_ID_PAYLOAD_MISMATCH' };
    }
    const room = this.getRoom();
    const original = JSON.parse(receipt.response_json) as Record<string, unknown>;
    return {
      kind: 'ok',
      status: 200,
      body: {
        ...original,
        idempotentReplay: true,
        state: room?.state ?? original.state,
        pairingVersion: room?.pairing_version ?? original.pairingVersion,
      },
    };
  }

  private consumeQuota(bucketKey: string, maxCount: number, windowMs: number, now: number): boolean {
    const rows = this.ctx.storage.sql
      .exec('SELECT window_start, count FROM quotas WHERE bucket_key = ?', bucketKey)
      .toArray() as unknown as Array<{ window_start: number; count: number }>;
    const cur = rows[0];
    if (!cur || now - cur.window_start >= windowMs) {
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO quotas (bucket_key, window_start, count) VALUES (?, ?, 1)',
        bucketKey,
        now
      );
      return true;
    }
    if (cur.count >= maxCount) return false;
    this.ctx.storage.sql.exec(
      'UPDATE quotas SET count = count + 1 WHERE bucket_key = ?',
      bucketKey
    );
    return true;
  }

  private verifyThreeWay(room: RoomRow | null, deviceId: string, tokenHash: string): DeviceRow | TxResult {
    if (!room) return { kind: 'err', status: 404, code: 'ROOM_NOT_FOUND' };
    if (room.state === 'revoked') return { kind: 'err', status: 401, code: 'TOKEN_REVOKED' };
    const dev = this.getDevice(deviceId);
    if (!dev || !constantTimeEqualHex(dev.token_hash, tokenHash)) {
      return { kind: 'err', status: 401, code: 'UNAUTHORIZED' };
    }
    return dev;
  }

  private handleRegister(input: InternalDOInput, now: number): TxResult {
    const opId = String(input.payload.registerOpId ?? '');
    const inviteHash = input.precomputed.inviteHash ?? '';
    const payloadHash = input.precomputed.payloadHash ?? '';
    const pairingVersion = Number(input.payload.pairingVersion ?? 1);

    return this.ctx.storage.transactionSync((): TxResult => {
      // Check immutable receipt FIRST (survives awaiting_partner -> paired)
      const replay = this.checkReceipt(opId, 'register', input.deviceId, input.derivedTokenHash, payloadHash, now);
      if (replay !== 'miss') return replay;

      const existing = this.getRoom();
      if (existing) {
        if (existing.state === 'revoked') return { kind: 'err', status: 409, code: 'ROOM_REVOKED' };
        return { kind: 'err', status: 409, code: 'ROOM_EXISTS' };
      }

      const inviteExpiresAt = now + INVITE_TTL_MS;
      const abandonAt = now + MS_DAY;

      this.ctx.storage.sql.exec(
        `INSERT INTO rooms (room_id, state, pairing_version, invite_hash, invite_expires_at, failed_claims, alarm_phase, created_at, updated_at)
         VALUES (?, 'awaiting_partner', ?, ?, ?, 0, 'abandon_24h', ?, ?)`,
        input.roomId,
        pairingVersion,
        inviteHash,
        inviteExpiresAt,
        now,
        now
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO devices (device_id, token_hash, role, created_at)
         VALUES (?, ?, 'creator', ?)`,
        input.deviceId,
        input.derivedTokenHash,
        now
      );

      const responseBody = {
        roomId: input.roomId,
        state: 'awaiting_partner',
        pairingVersion,
        inviteExpiresAt,
        creatorDeviceId: input.deviceId,
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO op_receipts (op_id, op_type, device_id, token_hash, payload_hash, response_json, created_at, expires_at)
         VALUES (?, 'register', ?, ?, ?, ?, ?, NULL)`,
        opId,
        input.deviceId,
        input.derivedTokenHash,
        payloadHash,
        JSON.stringify(responseBody),
        now
      );

      return { kind: 'ok', status: 201, body: responseBody, alarm: { setAt: abandonAt } };
    });
  }

  private handleClaim(input: InternalDOInput, now: number): TxResult {
    const opId = String(input.payload.claimOpId ?? '');
    const candidateInviteHash = input.precomputed.inviteHash ?? '';
    const payloadHash = input.precomputed.payloadHash ?? '';

    return this.ctx.storage.transactionSync((): TxResult => {
      // Check immutable receipt FIRST
      const replay = this.checkReceipt(opId, 'claim', input.deviceId, input.derivedTokenHash, payloadHash, now);
      if (replay !== 'miss') return replay;

      const room = this.getRoom();
      if (!room) return { kind: 'err', status: 404, code: 'ROOM_NOT_FOUND' };
      if (room.state === 'revoked') return { kind: 'err', status: 403, code: 'ROOM_REVOKED' };
      if (room.state === 'paired') return { kind: 'err', status: 409, code: 'ALREADY_PAIRED' };
      if (room.failed_claims >= MAX_FAILED_CLAIMS) {
        return { kind: 'err', status: 403, code: 'INVITE_BURNED' };
      }
      if (!room.invite_hash || !room.invite_expires_at || now > room.invite_expires_at) {
        return { kind: 'err', status: 410, code: 'INVITE_EXPIRED' };
      }

      const devices = this.ctx.storage.sql.exec('SELECT * FROM devices').toArray() as unknown as DeviceRow[];
      if (devices.length >= 2) return { kind: 'err', status: 409, code: 'ROOM_FULL' };
      const creator = devices.find((d) => d.role === 'creator');
      if (!creator) return { kind: 'err', status: 500, code: 'CORRUPT_ROOM' };
      if (creator.device_id === input.deviceId) {
        return { kind: 'err', status: 403, code: 'SELF_CLAIM_FORBIDDEN' };
      }
      if (constantTimeEqualHex(creator.token_hash, input.derivedTokenHash)) {
        return { kind: 'err', status: 401, code: 'TOKEN_REUSED' };
      }

      // Return structured error (DO NOT throw!) so failed_claims increment commits atomically
      if (!constantTimeEqualHex(room.invite_hash, candidateInviteHash)) {
        const nextCount = room.failed_claims + 1;
        this.ctx.storage.sql.exec(
          'UPDATE rooms SET failed_claims = ?, invite_hash = CASE WHEN ? >= ? THEN NULL ELSE invite_hash END, updated_at = ? WHERE room_id = ?',
          nextCount,
          nextCount,
          MAX_FAILED_CLAIMS,
          now,
          room.room_id
        );
        return {
          kind: 'err',
          status: 403,
          code: nextCount >= MAX_FAILED_CLAIMS ? 'INVITE_BURNED' : 'INVALID_INVITE',
        };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO devices (device_id, token_hash, role, created_at)
         VALUES (?, ?, 'partner', ?)`,
        input.deviceId,
        input.derivedTokenHash,
        now
      );
      this.ctx.storage.sql.exec(
        `UPDATE rooms
         SET state = 'paired', invite_hash = NULL, invite_expires_at = NULL, alarm_phase = NULL, updated_at = ?
         WHERE room_id = ?`,
        now,
        room.room_id
      );

      const responseBody = {
        roomId: room.room_id,
        state: 'paired',
        pairingVersion: room.pairing_version,
        partnerDeviceId: input.deviceId,
        creatorDeviceId: creator.device_id,
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO op_receipts (op_id, op_type, device_id, token_hash, payload_hash, response_json, created_at, expires_at)
         VALUES (?, 'claim', ?, ?, ?, ?, ?, NULL)`,
        opId,
        input.deviceId,
        input.derivedTokenHash,
        payloadHash,
        JSON.stringify(responseBody),
        now
      );

      return { kind: 'ok', status: 200, body: responseBody, alarm: 'delete' };
    });
  }

  private handleStatus(input: InternalDOInput, now: number): TxResult {
    return this.ctx.storage.transactionSync((): TxResult => {
      const room = this.getRoom();
      const auth = this.verifyThreeWay(room, input.deviceId, input.derivedTokenHash);
      if ('kind' in auth) return auth;
      if (!this.consumeQuota('status', 30, MS_MIN, now)) {
        return { kind: 'err', status: 429, code: 'RATE_LIMITED' };
      }
      const partner = this.ctx.storage.sql
        .exec('SELECT device_id FROM devices WHERE device_id != ? LIMIT 1', input.deviceId)
        .toArray() as unknown as Array<{ device_id: string }>;
      return {
        kind: 'ok',
        status: 200,
        body: {
          state: room!.state,
          pairingVersion: room!.pairing_version,
          partnerDeviceId: partner[0]?.device_id ?? null,
          inviteExpiresAt: room!.invite_expires_at,
        },
      };
    });
  }

  private handleRegenerateInvite(input: InternalDOInput, now: number): TxResult {
    const newInviteHash = input.precomputed.inviteHash ?? '';
    return this.ctx.storage.transactionSync((): TxResult => {
      const room = this.getRoom();
      const auth = this.verifyThreeWay(room, input.deviceId, input.derivedTokenHash);
      if ('kind' in auth) return auth;
      if (auth.role !== 'creator') return { kind: 'err', status: 403, code: 'CREATOR_ONLY' };
      if (room!.state !== 'awaiting_partner') {
        return { kind: 'err', status: 409, code: 'ALREADY_PAIRED' };
      }
      if (!this.consumeQuota('regen', 10, MS_HR, now)) {
        return { kind: 'err', status: 429, code: 'RATE_LIMITED' };
      }
      const inviteExpiresAt = now + INVITE_TTL_MS;
      const abandonAt = now + MS_DAY;
      this.ctx.storage.sql.exec(
        'UPDATE rooms SET invite_hash = ?, invite_expires_at = ?, failed_claims = 0, updated_at = ? WHERE room_id = ?',
        newInviteHash,
        inviteExpiresAt,
        now,
        room!.room_id
      );
      return {
        kind: 'ok',
        status: 200,
        body: { state: 'awaiting_partner', pairingVersion: room!.pairing_version, inviteExpiresAt },
        alarm: { setAt: abandonAt },
      };
    });
  }

  private handleRevoke(input: InternalDOInput, now: number): TxResult {
    const opId = String(input.payload.opId ?? '');
    const payloadHash = input.precomputed.payloadHash ?? '';

    return this.ctx.storage.transactionSync((): TxResult => {
      // Check immutable revoke receipt FIRST (devices table is empty after revoke!)
      const replay = this.checkReceipt(opId, 'revoke', input.deviceId, input.derivedTokenHash, payloadHash, now);
      if (replay !== 'miss') return replay;

      const room = this.getRoom();
      const auth = this.verifyThreeWay(room, input.deviceId, input.derivedTokenHash);
      if ('kind' in auth) return auth;
      if (!this.consumeQuota('revoke', 5, MS_HR, now)) {
        return { kind: 'err', status: 429, code: 'RATE_LIMITED' };
      }

      const wipeReceiptsAt = now + MS_DAY;
      this.ctx.storage.sql.exec(
        `UPDATE rooms
         SET state = 'revoked', invite_hash = NULL, invite_expires_at = NULL, alarm_phase = 'revoke_wipe_24h', updated_at = ?
         WHERE room_id = ?`,
        now,
        room!.room_id
      );
      this.ctx.storage.sql.exec('DELETE FROM devices');
      // Purge prior register/claim receipts now; retain only 24h revoke receipt
      this.ctx.storage.sql.exec("DELETE FROM op_receipts WHERE op_type != 'revoke'");

      const responseBody = {
        roomId: room!.room_id,
        state: 'revoked',
        pairingVersion: room!.pairing_version,
        revokedAt: now,
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO op_receipts (op_id, op_type, device_id, token_hash, payload_hash, response_json, created_at, expires_at)
         VALUES (?, 'revoke', ?, ?, ?, ?, ?, ?)`,
        opId,
        input.deviceId,
        input.derivedTokenHash,
        payloadHash,
        JSON.stringify(responseBody),
        now,
        wipeReceiptsAt
      );

      return { kind: 'ok', status: 200, body: responseBody, alarm: { setAt: wipeReceiptsAt } };
    });
  }

  private handleTurnReserve(input: InternalDOInput, now: number): TxResult {
    return this.ctx.storage.transactionSync((): TxResult => {
      const room = this.getRoom();
      const auth = this.verifyThreeWay(room, input.deviceId, input.derivedTokenHash);
      if ('kind' in auth) return auth;
      if (room!.state !== 'paired') return { kind: 'err', status: 409, code: 'NOT_PAIRED' };
      if (!this.consumeQuota('turn', 20, MS_HR, now)) {
        return { kind: 'err', status: 429, code: 'RATE_LIMITED' };
      }
      return { kind: 'ok', status: 200, body: {}, external: { type: 'turn', payload: {} } };
    });
  }

  private handlePushReserve(input: InternalDOInput, now: number): TxResult {
    const template = String(input.payload.template ?? '');
    const pushToken = String(input.payload.pushToken ?? '');
    if (template !== 'clip_waiting' && template !== 'partner_here') {
      return { kind: 'err', status: 400, code: 'INVALID_TEMPLATE' };
    }
    // Moments notification copy: "New moment from [Name]". The sender sends
    // only their own display name (sanitized, bounded); it is never logged or
    // stored. Template remains an allowlist so arbitrary text cannot be pushed.
    const rawSenderName =
      template === 'clip_waiting' && typeof input.payload.senderName === 'string'
        ? input.payload.senderName
        : '';
    const senderName = rawSenderName
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 40);
    return this.ctx.storage.transactionSync((): TxResult => {
      const room = this.getRoom();
      const auth = this.verifyThreeWay(room, input.deviceId, input.derivedTokenHash);
      if ('kind' in auth) return auth;
      if (room!.state !== 'paired') return { kind: 'err', status: 409, code: 'NOT_PAIRED' };
      if (!this.consumeQuota('push', 15, MS_HR, now)) {
        return { kind: 'err', status: 429, code: 'RATE_LIMITED' };
      }
      return {
        kind: 'ok',
        status: 200,
        body: {},
        external: { type: 'push', payload: { template, pushToken, senderName } },
      };
    });
  }

  private async executeTurnFetch(): Promise<Response> {
    // Short-lived Cloudflare Calls credentials; static ExpressTURN secrets are
    // no longer accepted or exposed. The quota was already consumed atomically
    // in handleTurnReserve and is never refunded on failure.
    const minted = await mintTurnCredentials(this.env);
    if (!minted.ok) {
      return jsonResponse(minted.status, { error: minted.error });
    }
    return jsonResponse(200, {
      iceServers: minted.iceServers,
      ttlSeconds: minted.ttlSeconds,
    });
  }

  private async executePushFetch(payload: Record<string, unknown>): Promise<Response> {
    const senderName =
      typeof payload.senderName === 'string' ? payload.senderName.trim() : '';
    const body =
      payload.template === 'clip_waiting'
        ? senderName
          ? `New moment from ${senderName}`
          : this.env.PUSH_BODY_CLIP_WAITING
        : this.env.PUSH_BODY_PARTNER_HERE;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${this.env.EXPO_ACCESS_TOKEN}`;

    const resp = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: payload.pushToken, title: this.env.PUSH_TITLE, body }),
    });
    if (!resp.ok) return jsonResponse(502, { error: 'PUSH_UPSTREAM_ERROR' });
    return jsonResponse(200, { sent: true });
  }

  /** Single chained alarm slot: abandon_24h -> deleteAll; revoke_wipe_24h -> purge_30d -> deleteAll. */
  async alarm(): Promise<void> {
    const phase = this.ctx.storage.transactionSync(() => {
      const room = this.getRoom();
      if (!room) return 'delete' as const;
      if (room.alarm_phase === 'abandon_24h' && room.state === 'awaiting_partner') return 'delete' as const;
      if (room.alarm_phase === 'purge_30d') return 'delete' as const;
      if (room.alarm_phase === 'revoke_wipe_24h') {
        this.ctx.storage.sql.exec('DELETE FROM op_receipts');
        this.ctx.storage.sql.exec("UPDATE rooms SET alarm_phase = 'purge_30d' WHERE room_id = ?", room.room_id);
        return 'schedule_purge_30d' as const;
      }
      return 'noop' as const;
    });

    if (phase === 'schedule_purge_30d') {
      await this.ctx.storage.setAlarm(Date.now() + 29 * MS_DAY);
      return;
    }
    if (phase === 'delete') {
      // Atomic deleteAll() deletes active alarms at compatibility_date >= "2026-02-24".
      // NEVER call ctx.abort() after deleteAll().
      await this.ctx.storage.deleteAll();
    }
  }
}
