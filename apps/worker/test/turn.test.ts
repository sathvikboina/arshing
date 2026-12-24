import { describe, expect, it, vi } from 'vitest';
import {
  mintTurnCredentials,
  normalizeIceServers,
  TURN_CREDENTIAL_TTL_SECONDS,
} from '../src/turn';

const env = { TURN_KEY_ID: 'key/with space', TURN_API_TOKEN: 'secret-token' };

describe('ephemeral TURN credential minting', () => {
  it('fails closed when TURN secrets are missing', async () => {
    const fetchImpl = vi.fn();
    const res = await mintTurnCredentials({}, fetchImpl as unknown as typeof fetch);
    expect(res).toEqual({ ok: false, status: 503, error: 'TURN_UNCONFIGURED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('mints short-lived Cloudflare Calls credentials and normalizes the object form', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        'https://rtc.live.cloudflare.com/v1/turn/keys/key%2Fwith%20space/credentials/generate'
      );
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
      expect(JSON.parse(String(init?.body))).toEqual({ ttl: TURN_CREDENTIAL_TTL_SECONDS });
      return new Response(
        JSON.stringify({
          iceServers: {
            urls: [
              'stun:stun.cloudflare.com:3478',
              'turn:turn.cloudflare.com:3478?transport=udp',
            ],
            username: 'ephemeral-user',
            credential: 'ephemeral-credential',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const res = await mintTurnCredentials(env, fetchImpl as unknown as typeof fetch);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.ttlSeconds).toBe(300);
    expect(res.iceServers).toEqual([
      {
        urls: [
          'stun:stun.cloudflare.com:3478',
          'turn:turn.cloudflare.com:3478?transport=udp',
        ],
        username: 'ephemeral-user',
        credential: 'ephemeral-credential',
      },
    ]);
  });

  it('accepts an array response and keeps STUN-only entries credential-free', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          iceServers: [
            { urls: 'stun:stun.cloudflare.com:3478' },
            {
              urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
              username: 'u',
              credential: 'c',
            },
          ],
        }),
        { status: 200 }
      )
    );
    const res = await mintTurnCredentials(env, fetchImpl as unknown as typeof fetch);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.iceServers).toHaveLength(2);
    expect(res.iceServers[0]).toEqual({ urls: 'stun:stun.cloudflare.com:3478' });
    expect(res.iceServers[1]).toMatchObject({ username: 'u', credential: 'c' });
  });

  it('fails closed on network errors, non-2xx responses, and malformed payloads', async () => {
    const network = vi.fn(async () => {
      throw new Error('offline');
    });
    await expect(
      mintTurnCredentials(env, network as unknown as typeof fetch)
    ).resolves.toEqual({ ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' });

    const upstream = vi.fn(async () => new Response('nope', { status: 500 }));
    await expect(
      mintTurnCredentials(env, upstream as unknown as typeof fetch)
    ).resolves.toEqual({ ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' });

    const badJson = vi.fn(async () => new Response('not json', { status: 200 }));
    await expect(
      mintTurnCredentials(env, badJson as unknown as typeof fetch)
    ).resolves.toEqual({ ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' });

    const noTurn = vi.fn(async () =>
      new Response(JSON.stringify({ iceServers: { urls: 'stun:stun.cloudflare.com:3478' } }), {
        status: 200,
      })
    );
    await expect(
      mintTurnCredentials(env, noTurn as unknown as typeof fetch)
    ).resolves.toEqual({ ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' });
  });

  it('rejects TURN entries missing credentials', () => {
    expect(
      normalizeIceServers({ urls: ['turn:turn.cloudflare.com:3478'], username: 'u' })
    ).toBeNull();
    expect(normalizeIceServers(null)).toBeNull();
    expect(normalizeIceServers([])).toBeNull();
  });
});
