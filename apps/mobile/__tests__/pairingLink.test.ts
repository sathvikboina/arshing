import { buildPairingLink, parsePairingLink } from '../src/utils/pairingLink';

const roomId = '3f1c2a4e-5b6d-4c7e-8f90-123456789abc';
const sharedSecret = 'a'.repeat(64);
const invite = 'b'.repeat(64);
const valid = { roomId, sharedSecret, invite, inviterName: 'Sathvik', pairingVersion: 1 };

describe('pairing link', () => {
  it('round-trips build -> parse', () => {
    const link = buildPairingLink(valid);
    expect(link.startsWith('arsh://pair?')).toBe(true);
    const parsed = parsePairingLink(link);
    expect(parsed).toEqual({ ok: true, value: valid });
  });

  it('encodes and decodes names with spaces / unicode', () => {
    const withName = { ...valid, inviterName: 'Ana María ☃' };
    const parsed = parsePairingLink(buildPairingLink(withName));
    expect(parsed).toEqual({ ok: true, value: withName });
  });

  it('normalizes uppercase hex to lowercase', () => {
    const link = `arsh://pair?r=${roomId.toUpperCase()}&s=${'A'.repeat(64)}&i=${'B'.repeat(64)}&n=Sam&v=2`;
    const parsed = parsePairingLink(link);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.sharedSecret).toBe('a'.repeat(64));
      expect(parsed.value.invite).toBe('b'.repeat(64));
      expect(parsed.value.pairingVersion).toBe(2);
    }
  });

  it.each([
    ['empty', ''],
    ['not a url', 'hello world'],
    ['wrong scheme', 'https://pair?r=x'],
    ['wrong host', `arsh://other?r=${roomId}&s=${sharedSecret}&i=${invite}&n=A&v=1`],
    ['extra path', `arsh://pair/x?r=${roomId}&s=${sharedSecret}&i=${invite}&n=A&v=1`],
    ['bad room id', `arsh://pair?r=nope&s=${sharedSecret}&i=${invite}&n=A&v=1`],
    ['room id not v4', `arsh://pair?r=3f1c2a4e-5b6d-1c7e-8f90-123456789abc&s=${sharedSecret}&i=${invite}&n=A&v=1`],
    ['short secret', `arsh://pair?r=${roomId}&s=abcd&i=${invite}&n=A&v=1`],
    ['short invite', `arsh://pair?r=${roomId}&s=${sharedSecret}&i=abcd&n=A&v=1`],
    ['version 0', `arsh://pair?r=${roomId}&s=${sharedSecret}&i=${invite}&n=A&v=0`],
    ['version non-numeric', `arsh://pair?r=${roomId}&s=${sharedSecret}&i=${invite}&n=A&v=1.5`],
    ['missing name', `arsh://pair?r=${roomId}&s=${sharedSecret}&i=${invite}&v=1`],
    ['name too long', `arsh://pair?r=${roomId}&s=${sharedSecret}&i=${invite}&n=${'x'.repeat(65)}&v=1`],
    ['oversized link', `arsh://pair?r=${roomId}&s=${sharedSecret}&i=${invite}&n=${'x'.repeat(64)}&v=1&pad=${'y'.repeat(2100)}`],
  ])('rejects %s', (_label, link) => {
    expect(parsePairingLink(link).ok).toBe(false);
  });
});
