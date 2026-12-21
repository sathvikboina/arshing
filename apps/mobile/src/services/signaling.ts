// Supabase Realtime Broadcast signaling (untrusted relay, zero DB tables).
// Channel: room:<roomId>. Every envelope is HKDF-HMAC verified before it is
// handed to WebRTC; replay protection lives in SQLite seen_nonces.
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import { CONFIG } from '../config';
import { isNonceSeen, rememberNonce } from '../storage/db';
import {
  createSignalingEnvelope,
  verifySignalingEnvelope,
  type EnvelopeRejection,
} from './signalingEnvelope';

export interface SignalingClientOptions {
  roomId: string;
  myDeviceId: string;
  signalingKey: Uint8Array;
  onSignal: (body: unknown) => void | Promise<void>;
  onRejected?: (reason: EnvelopeRejection) => void;
  onStatus?: (status: 'connected' | 'disconnected' | 'error') => void;
  onPresence?: (partnerOnline: boolean) => void;
}

export class SignalingClient {
  private client: SupabaseClient | null = null;
  private channel: RealtimeChannel | null = null;
  private closed = false;

  constructor(private readonly opts: SignalingClientOptions) {}

  async connect(): Promise<void> {
    if (!CONFIG.supabaseUrl || !CONFIG.supabaseAnonKey) {
      throw new Error('SUPABASE_NOT_CONFIGURED');
    }
    const client = createClient(CONFIG.supabaseUrl, CONFIG.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const channel = client.channel(`room:${this.opts.roomId}`, {
      config: { broadcast: { self: false, ack: false }, presence: { key: this.opts.myDeviceId } },
    });
    channel.on('broadcast', { event: 'signal' }, (message) => {
      void this.handlePayload((message as { payload?: unknown }).payload);
    });
    if (this.opts.onPresence) {
      channel.on('presence', { event: 'sync' }, () => {
        if (this.closed) return;
        const state = channel.presenceState() as Record<string, unknown[]>;
        const partnerOnline = Object.keys(state).some(
          (key) => key !== this.opts.myDeviceId && (state[key]?.length ?? 0) > 0
        );
        this.opts.onPresence?.(partnerOnline);
      });
    }
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('SIGNALING_SUBSCRIBE_TIMEOUT')), 10_000);
      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          clearTimeout(timeout);
          resolve();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          clearTimeout(timeout);
          reject(new Error(`SIGNALING_${status}`));
        }
      });
    });
    if (this.closed) {
      await client.removeChannel(channel);
      return;
    }
    this.client = client;
    this.channel = channel;
    try {
      await channel.track({ deviceId: this.opts.myDeviceId, onlineAt: Date.now() });
    } catch {
      // Presence is best-effort; signaling still works without it.
    }
    this.opts.onStatus?.('connected');
  }

  async send(body: unknown): Promise<void> {
    if (!this.channel) throw new Error('SIGNALING_NOT_CONNECTED');
    const envelope = createSignalingEnvelope(this.opts.signalingKey, body, this.opts.myDeviceId);
    await this.channel.send({ type: 'broadcast', event: 'signal', payload: envelope });
  }

  private async handlePayload(payload: unknown): Promise<void> {
    if (this.closed) return;
    const result = await verifySignalingEnvelope(payload, {
      signalingKey: this.opts.signalingKey,
      myDeviceId: this.opts.myDeviceId,
      isNonceSeen,
      rememberNonce: (nonce) => rememberNonce(nonce),
    });
    if (!result.ok) {
      this.opts.onRejected?.(result.reason);
      return;
    }
    try {
      await this.opts.onSignal(result.body);
    } catch (err) {
      console.warn('[arsh] signaling handler failed', err instanceof Error ? err.message : 'unknown');
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const { channel, client } = this;
    this.channel = null;
    this.client = null;
    if (channel && client) {
      try {
        await client.removeChannel(channel);
      } catch {
        // Best-effort teardown on backgrounding.
      }
    }
    this.opts.onStatus?.('disconnected');
    this.opts.onPresence?.(false);
  }
}
