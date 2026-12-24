// WebRTC DataChannel session (spec §6, §7, §9). Phase 1 scope: signaling,
// DTLS DataChannel "arsh-sync-v1", PROFILE_SYNC exchange and the SAFETY_CONFIRM
// gate. Audio transfer (CLIP_META / binary chunks / ACK / NACK) is Phase 2 and
// is gated behind verified pairing.
import {
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
} from 'react-native-webrtc';
import {
  DATA_CHANNEL_LABEL,
  MAX_JSON_FRAME_BYTES,
  PRE_VERIFICATION_ALLOWED_TYPES,
  WIRE_PROTOCOL_VERSION,
  type ControlFrame,
  type NackFrame,
  type NackReason,
  type PairingVerificationState,
  type ProfileSyncFrame,
  type SafetyConfirmFrame,
} from '../types/models';
import { computeProofMac, constantTimeEqualHex } from '../utils/crypto';
import { decodeBinaryFrame } from '../utils/protocol';

export type SignalBody =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | {
      kind: 'candidate';
      candidate: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null };
    };

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface SyncSessionOptions {
  roomId: string;
  myDeviceId: string;
  peerDeviceId: string;
  safetyCodeKey: Uint8Array;
  pairingVersion: number;
  myDisplayName: string;
  manifestGen: number;
  pushToken: string | null;
  getLocalVerificationState: () => Promise<PairingVerificationState>;
  /** Marks partner_safety_confirmed = 1 and returns the resulting local state. */
  onRemoteConfirmed: () => Promise<PairingVerificationState>;
  /** Marks local state = mismatch (caller then revokes the room). */
  onMismatch: () => Promise<void>;
  sendSignal: (body: SignalBody) => Promise<void>;
  getIceServers: () => Promise<IceServerConfig[]>;
  onPeerProfile?: (frame: ProfileSyncFrame) => void | Promise<void>;
  onVerified?: () => void;
  onControl?: (frame: ControlFrame) => void;
  onBinaryFrame?: (frame: { id: string; chunk: Uint8Array }) => void;
  onChannelState?: (state: 'connecting' | 'open' | 'closed' | 'failed') => void;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isSignalBody(v: unknown): v is SignalBody {
  if (typeof v !== 'object' || v === null) return false;
  const b = v as Record<string, any>;
  if (b.kind === 'offer' || b.kind === 'answer') return typeof b.sdp === 'string' && b.sdp.length > 0;
  if (b.kind === 'candidate') {
    return typeof b.candidate?.candidate === 'string' && b.candidate.candidate.length > 0;
  }
  return false;
}

export class SyncSession {
  private pc: RTCPeerConnection | null = null;
  private dc: ReturnType<RTCPeerConnection['createDataChannel']> | null = null;
  private pendingCandidates: SignalBody[] = [];
  private closed = false;
  private readonly isOfferer: boolean;

  constructor(private readonly opts: SyncSessionOptions) {
    // Glare tie-breaker: lexicographically lower deviceId creates the offer.
    this.isOfferer = opts.myDeviceId.toLowerCase() < opts.peerDeviceId.toLowerCase();
  }

  /** Creates the peer connection and, if offerer, the ordered DataChannel + offer. */
  async start(): Promise<void> {
    if (this.pc) return;
    let iceServers: IceServerConfig[] = [];
    try {
      iceServers = await this.opts.getIceServers();
    } catch {
      iceServers = [];
    }
    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;
    this.opts.onChannelState?.('connecting');

    pc.addEventListener('icecandidate', (event: any) => {
      const c = event?.candidate;
      if (!c || !c.candidate) return;
      void this.opts
        .sendSignal({
          kind: 'candidate',
          candidate: {
            candidate: c.candidate,
            sdpMid: c.sdpMid ?? null,
            sdpMLineIndex: c.sdpMLineIndex ?? null,
          },
        })
        .catch(() => undefined);
    });
    pc.addEventListener('connectionstatechange', () => {
      const state = (pc as any).connectionState as string | undefined;
      if (state === 'failed' || state === 'closed') this.opts.onChannelState?.('failed');
    });

    if (this.isOfferer) {
      const dc = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      this.attachDataChannel(dc);
      await this.sendOffer(pc);
    } else {
      pc.addEventListener('datachannel', (event: any) => {
        const channel = event?.channel;
        if (channel && channel.label === DATA_CHANNEL_LABEL) {
          this.attachDataChannel(channel);
        }
      });
    }
  }

  private async sendOffer(pc: RTCPeerConnection): Promise<void> {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.opts.sendSignal({ kind: 'offer', sdp: offer.sdp });
  }

  /**
   * Re-emits the current local offer (or creates one) when Supabase Presence
   * reports the peer came online while we are still waiting for an answer.
   * Supabase Broadcast is ephemeral (ack: false), so a late-joining answerer
   * otherwise misses the initial offer.
   */
  async reofferIfIdle(): Promise<void> {
    if (this.closed || !this.isOfferer) return;
    const pc = this.pc;
    if (!pc || this.dc?.readyState === 'open' || pc.remoteDescription) return;
    try {
      const localSdp = pc.localDescription?.sdp;
      if (localSdp) {
        await this.opts.sendSignal({ kind: 'offer', sdp: localSdp });
      } else {
        await this.sendOffer(pc);
      }
    } catch {
      // Best-effort re-offer; next presence sync or foreground retries.
    }
  }

  /** Handles a verified signaling body from the peer. */
  async handleSignal(body: unknown): Promise<void> {
    if (this.closed) return;
    if (!isSignalBody(body)) return;
    const pc = this.pc;
    if (!pc) return;

    if (body.kind === 'offer') {
      if (this.isOfferer) return; // offerer never accepts an offer (glare)
      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: body.sdp }));
      await this.drainPendingCandidates();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.opts.sendSignal({ kind: 'answer', sdp: answer.sdp });
      return;
    }
    if (body.kind === 'answer') {
      if (!this.isOfferer) return;
      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: body.sdp }));
      await this.drainPendingCandidates();
      return;
    }
    if (body.kind === 'candidate') {
      if (!pc.remoteDescription) {
        this.pendingCandidates.push(body);
        return;
      }
      await pc.addIceCandidate(new RTCIceCandidate(body.candidate));
    }
  }

  private async drainPendingCandidates(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    const queued = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const c of queued) {
      if (c.kind === 'candidate') {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(c.candidate));
        } catch {
          // Stale candidate after renegotiation; safe to ignore.
        }
      }
    }
  }

  private attachDataChannel(dc: ReturnType<RTCPeerConnection['createDataChannel']>): void {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 65_536;
    dc.onopen = () => {
      if (this.closed) return;
      this.opts.onChannelState?.('open');
      void this.sendProfileSync().catch(() => undefined);
    };
    dc.onclose = () => {
      if (!this.closed) this.opts.onChannelState?.('closed');
    };
    dc.onerror = () => {
      if (!this.closed) this.opts.onChannelState?.('failed');
    };
    dc.onmessage = (event: any) => {
      void this.handleMessage(event?.data).catch((err) => {
        console.warn('[arsh] datachannel message failed', err instanceof Error ? err.message : 'unknown');
      });
    };
  }

  private async sendProfileSync(): Promise<void> {
    const verificationState = await this.opts.getLocalVerificationState();
    const frame: ProfileSyncFrame = {
      type: 'PROFILE_SYNC',
      v: WIRE_PROTOCOL_VERSION,
      deviceId: this.opts.myDeviceId,
      displayName: this.opts.myDisplayName,
      pairingVersion: this.opts.pairingVersion,
      verificationState,
      manifestGen: this.opts.manifestGen,
      // Push tokens are account routing identifiers. They are disclosed only
      // after both devices have verified the safety code.
      pushToken: verificationState === 'verified' ? this.opts.pushToken : null,
    };
    this.sendJson(frame);
  }

  /** Sends a JSON control frame; enforces the 64 KB JSON frame cap. */
  sendJson(frame: ControlFrame | ProfileSyncFrame | SafetyConfirmFrame): void {
    this.sendSerializedJson(JSON.stringify(frame));
  }

  /** Sends a pre-serialized JSON frame (used by MANIFEST_SYNC). */
  sendSerializedJson(json: string): void {
    const dc = this.dc;
    if (this.closed || !dc || dc.readyState !== 'open') throw new Error('DATACHANNEL_NOT_OPEN');
    if (new TextEncoder().encode(json).byteLength > MAX_JSON_FRAME_BYTES) {
      throw new Error('JSON_FRAME_TOO_LARGE');
    }
    dc.send(json);
  }

  /** Exposes the underlying ordered reliable DataChannel for the transfer engine. */
  getDataChannel(): unknown {
    return this.dc;
  }

  /** Proof MAC over this device's identity (spec §6). */
  myProofMac(): string {
    return computeProofMac(
      this.opts.safetyCodeKey,
      this.opts.roomId,
      this.opts.myDeviceId,
      this.opts.pairingVersion
    );
  }

  sendSafetyConfirm(status: 'confirmed' | 'mismatch', proofMac: string | null): void {
    const frame: SafetyConfirmFrame = {
      type: 'SAFETY_CONFIRM',
      v: WIRE_PROTOCOL_VERSION,
      pairingVersion: this.opts.pairingVersion,
      status,
      proofMac,
    };
    this.sendJson(frame);
  }

  private sendNack(reason: NackReason, id: string | null): void {
    const frame: NackFrame = { type: 'NACK', v: WIRE_PROTOCOL_VERSION, id, reason };
    try {
      this.sendJson(frame);
    } catch {
      // Channel may already be closed; NACK is best-effort.
    }
  }

  private async handleMessage(data: unknown): Promise<void> {
    if (this.closed) return;

    if (typeof data === 'string') {
      if (new TextEncoder().encode(data).byteLength > MAX_JSON_FRAME_BYTES) {
        this.sendNack('INVALID_FRAME', null);
        return;
      }
      let frame: any;
      try {
        frame = JSON.parse(data);
      } catch {
        this.sendNack('INVALID_FRAME', null);
        return;
      }
      if (typeof frame !== 'object' || frame === null || typeof frame.type !== 'string') {
        this.sendNack('INVALID_FRAME', null);
        return;
      }
      if (frame.v !== WIRE_PROTOCOL_VERSION) {
        this.sendNack('INVALID_FRAME', typeof frame.id === 'string' ? frame.id : null);
        return;
      }
      const localState = await this.opts.getLocalVerificationState();
      const isPreVerifiedType = (PRE_VERIFICATION_ALLOWED_TYPES as readonly string[]).includes(frame.type);
      if (localState !== 'verified' && !isPreVerifiedType) {
        this.sendNack('PAIRING_UNVERIFIED', typeof frame.id === 'string' ? frame.id : null);
        return;
      }
      if (localState === 'mismatch') return;

      switch (frame.type) {
        case 'PROFILE_SYNC':
          await this.handleProfileSync(frame);
          return;
        case 'SAFETY_CONFIRM':
          await this.handleSafetyConfirm(frame);
          return;
        default:
          this.opts.onControl?.(frame as ControlFrame);
      }
      return;
    }

    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const decoded = decodeBinaryFrame(bytes);
      if (!decoded.ok) {
        this.sendNack('INVALID_FRAME', decoded.id);
        return;
      }
      const localState = await this.opts.getLocalVerificationState();
      if (localState !== 'verified') {
        this.sendNack('PAIRING_UNVERIFIED', decoded.id);
        return;
      }
      this.opts.onBinaryFrame?.({ id: decoded.id, chunk: decoded.chunk });
    }
  }

  private async handleProfileSync(frame: any): Promise<void> {
    if (
      frame.deviceId !== this.opts.peerDeviceId ||
      frame.pairingVersion !== this.opts.pairingVersion ||
      typeof frame.displayName !== 'string'
    ) {
      return;
    }
    const localState = await this.opts.getLocalVerificationState();
    // Reconnection reconciliation: if we already confirmed locally, re-emit our
    // SAFETY_CONFIRM so both devices converge to verified.
    if (localState === 'local_confirmed' || localState === 'verified') {
      this.sendSafetyConfirm('confirmed', this.myProofMac());
    }
    await this.opts.onPeerProfile?.(frame as ProfileSyncFrame);
  }

  private async handleSafetyConfirm(frame: any): Promise<void> {
    if (frame.pairingVersion !== this.opts.pairingVersion) return;
    if (frame.status === 'mismatch') {
      await this.opts.onMismatch();
      this.teardown();
      return;
    }
    if (frame.status !== 'confirmed' || typeof frame.proofMac !== 'string') {
      this.sendNack('INVALID_FRAME', null);
      return;
    }
    // The partner's proof is computed with the partner's deviceId as the sender.
    const expected = computeProofMac(
      this.opts.safetyCodeKey,
      this.opts.roomId,
      this.opts.peerDeviceId,
      this.opts.pairingVersion
    );
    if (!constantTimeEqualHex(expected, frame.proofMac.toLowerCase())) {
      // A wrong proof means the pairing secrets disagree -> treat as mismatch.
      await this.opts.onMismatch();
      this.teardown();
      return;
    }
    const nextState = await this.opts.onRemoteConfirmed();
    if (nextState === 'verified') {
      this.opts.onVerified?.();
      await this.sendProfileSync();
    }
  }

  /** Best-effort teardown on AppState !== 'active' (spec §9.1). */
  teardown(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingCandidates = [];
    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.dc = null;
    this.pc = null;
    this.opts.onChannelState?.('closed');
  }
}

export { UUID_V4 as SESSION_UUID_V4 };
