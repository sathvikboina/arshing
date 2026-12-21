// Pure parser/builder for the pairing QR / deep-link payload:
// arsh://pair?r=<roomId>&s=<sharedSecret>&i=<invite>&n=<encodedName>&v=<pairingVersion>

export interface PairingInvite {
  roomId: string;
  sharedSecret: string;
  invite: string;
  inviterName: string;
  pairingVersion: number;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX_64 = /^[0-9a-f]{64}$/;
const MAX_NAME_LEN = 64;

export type ParseResult = { ok: true; value: PairingInvite } | { ok: false; error: string };

export function buildPairingLink(invite: PairingInvite): string {
  const q = [
    `r=${encodeURIComponent(invite.roomId)}`,
    `s=${encodeURIComponent(invite.sharedSecret)}`,
    `i=${encodeURIComponent(invite.invite)}`,
    `n=${encodeURIComponent(invite.inviterName)}`,
    `v=${encodeURIComponent(String(invite.pairingVersion))}`,
  ].join('&');
  return `arsh://pair?${q}`;
}

export function parsePairingLink(raw: string): ParseResult {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    return { ok: false, error: 'INVALID_LINK' };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'INVALID_LINK' };
  }
  if (url.protocol !== 'arsh:' || url.hostname !== 'pair' || url.pathname !== '') {
    return { ok: false, error: 'INVALID_LINK' };
  }

  const roomId = (url.searchParams.get('r') ?? '').toLowerCase();
  const sharedSecret = (url.searchParams.get('s') ?? '').toLowerCase();
  const invite = (url.searchParams.get('i') ?? '').toLowerCase();
  const inviterName = (url.searchParams.get('n') ?? '').trim();
  const versionRaw = url.searchParams.get('v') ?? '';

  if (!UUID_V4.test(roomId)) return { ok: false, error: 'INVALID_ROOM_ID' };
  if (!HEX_64.test(sharedSecret)) return { ok: false, error: 'INVALID_SHARED_SECRET' };
  if (!HEX_64.test(invite)) return { ok: false, error: 'INVALID_INVITE' };
  if (!/^[1-9][0-9]{0,5}$/.test(versionRaw)) return { ok: false, error: 'INVALID_PAIRING_VERSION' };
  if (inviterName.length === 0 || inviterName.length > MAX_NAME_LEN) {
    return { ok: false, error: 'INVALID_INVITER_NAME' };
  }

  return {
    ok: true,
    value: {
      roomId,
      sharedSecret,
      invite,
      inviterName,
      pairingVersion: Number(versionRaw),
    },
  };
}
