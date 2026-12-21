import { ArshRoomDO, Env, InternalDOInput } from './ArshRoomDO';
import {
  EXPO_PUSH_TOKEN,
  extractBearer,
  HEX_64,
  jsonResponse,
  sha256Hex,
  UUID_V4,
  verifyOptionalBodyTokenHash,
} from './helpers';

export { ArshRoomDO };

async function checkEdgeIpLimit(
  limiter: Env['REGISTER_LIMITER'],
  req: Request
): Promise<boolean> {
  if (!limiter) return true; // Local test / unconfigured fallback
  const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown';
  const { success } = await limiter.limit({ key: ip });
  return success;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;

    const roomId = request.headers.get('X-Arsh-Room-Id') ?? '';
    const deviceId = request.headers.get('X-Arsh-Device-Id') ?? '';
    const bearer = extractBearer(request);

    if (!UUID_V4.test(roomId)) return jsonResponse(400, { error: 'INVALID_ROOM_ID' });
    if (!UUID_V4.test(deviceId)) return jsonResponse(400, { error: 'INVALID_DEVICE_ID' });
    if (!bearer) return jsonResponse(401, { error: 'MISSING_OR_INVALID_BEARER' });

    // Server-derived token hash ONLY — never trust client body tokenHash
    const derivedTokenHash = await sha256Hex(bearer);

    let payload: Record<string, unknown> = {};
    if (request.method === 'POST') {
      try {
        payload = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonResponse(400, { error: 'INVALID_JSON' });
      }
      if (!(await verifyOptionalBodyTokenHash(payload.tokenHash, derivedTokenHash))) {
        return jsonResponse(400, { error: 'INVALID_TOKEN_HASH' });
      }
    }

    let action: InternalDOInput['action'];
    const precomputed: InternalDOInput['precomputed'] = {};

    switch (route) {
      case 'POST /pair/register': {
        if (!(await checkEdgeIpLimit(env.REGISTER_LIMITER, request))) {
          return jsonResponse(429, { error: 'EDGE_RATE_LIMITED' });
        }
        const registerOpId = String(payload.registerOpId ?? '');
        const inviteHash = String(payload.inviteHash ?? '');
        const pairingVersion = Number(payload.pairingVersion ?? 1);
        if (!UUID_V4.test(registerOpId)) return jsonResponse(400, { error: 'INVALID_OP_ID' });
        if (!HEX_64.test(inviteHash)) return jsonResponse(400, { error: 'INVALID_INVITE_HASH' });
        if (!Number.isInteger(pairingVersion) || pairingVersion < 1) {
          return jsonResponse(400, { error: 'INVALID_PAIRING_VERSION' });
        }
        precomputed.inviteHash = inviteHash;
        precomputed.payloadHash = await sha256Hex(
          JSON.stringify({ op: 'register', inviteHash, pairingVersion })
        );
        action = 'register';
        break;
      }
      case 'POST /pair/claim': {
        if (!(await checkEdgeIpLimit(env.CLAIM_LIMITER, request))) {
          return jsonResponse(429, { error: 'EDGE_RATE_LIMITED' });
        }
        const claimOpId = String(payload.claimOpId ?? '');
        const invite = String(payload.invite ?? '');
        if (!UUID_V4.test(claimOpId)) return jsonResponse(400, { error: 'INVALID_OP_ID' });
        if (!HEX_64.test(invite)) return jsonResponse(400, { error: 'INVALID_INVITE' });
        const inviteHash = await sha256Hex(invite);
        precomputed.inviteHash = inviteHash;
        precomputed.payloadHash = await sha256Hex(JSON.stringify({ op: 'claim', inviteHash }));
        action = 'claim';
        break;
      }
      case 'GET /pair/status':
        action = 'status';
        break;
      case 'POST /pair/regenerate-invite': {
        const inviteHash = String(payload.inviteHash ?? '');
        if (!HEX_64.test(inviteHash)) return jsonResponse(400, { error: 'INVALID_INVITE_HASH' });
        precomputed.inviteHash = inviteHash;
        action = 'regenerate-invite';
        break;
      }
      case 'POST /pair/revoke': {
        const opId = String(payload.opId ?? '');
        if (!UUID_V4.test(opId)) return jsonResponse(400, { error: 'INVALID_OP_ID' });
        precomputed.payloadHash = await sha256Hex(JSON.stringify({ op: 'revoke', roomId }));
        action = 'revoke';
        break;
      }
      case 'POST /turn-credentials':
        action = 'turn-credentials';
        break;
      case 'POST /push-nudge': {
        const pushToken = String(payload.pushToken ?? '');
        if (!EXPO_PUSH_TOKEN.test(pushToken)) {
          return jsonResponse(400, { error: 'INVALID_PUSH_TOKEN' });
        }
        action = 'push-nudge';
        break;
      }
      default:
        return jsonResponse(404, { error: 'NOT_FOUND' });
    }

    const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(roomId));
    return stub.fetch('https://do.internal/dispatch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action,
        roomId,
        deviceId,
        derivedTokenHash,
        payload,
        precomputed,
      } satisfies InternalDOInput),
    });
  },
};
