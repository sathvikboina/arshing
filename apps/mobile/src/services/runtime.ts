// App runtime wiring: TransferEngine + ManifestSyncService + SyncSession +
// SignalingClient + AppState lifecycle. Owned by App.tsx and consumed by the
// four screens through a tiny observable snapshot.
import { AppState, type AppStateStatus } from 'react-native';
import { ICE_SERVERS_FALLBACK, isSoloDemoEnabled } from '../config';
import { createArshbak } from '../backup/arshbak';
import { Keystore } from '../storage/keystore';
import {
  applyPartnerSafetyConfirm,
  getDbApi,
  markSafetyMismatch,
  type ArshDbApi,
  type CreateMixPresetInput,
  type MediaItemRow,
  type MixPresetRow,
  type UpdateMediaItemMetadataInput,
} from '../storage/db';
import {
  createExpoFileStore,
  ensureAppDirectories,
  type FileStore,
} from '../storage/fs';
import {
  type ClipRow,
  type ControlFrame,
  type ManifestAbortFrame,
  type ManifestBeginFrame,
  type ManifestEndFrame,
  type ManifestPageFrame,
  type ManifestWantFrame,
  type MoodTag,
  type ProfileSyncFrame,
  type SyncDataChannel,
  type TimeOfDayTag,
} from '../types/models';
import { deriveSafetyCodeKey, deriveSignalingKey } from '../utils/crypto';
import { isSafeUuidV4 } from '../utils/protocol';
import { finalizeRecordedClip } from './audio';
import {
  deleteMediaItem as deleteMediaVaultItem,
  exportMediaParcel,
  importLocalMediaBytes,
  importMediaParcel,
  updateMediaMetadata,
  type ExportMediaParcelResult,
  type ImportLocalMediaOptions,
  type ImportMediaParcelResult,
} from './mediaVault';
import { recoverRestoreJournal, restoreFromArshbak } from './restore';
import { startOrResumeRelink, type RelinkResult } from './relink';
import {
  handleAppBackgrounded,
  relinkQuarantinedMatches,
  runColdStartRecovery,
  type LifecycleDeps,
} from './lifecycle';
import { ManifestSyncService, createManifestDb } from './manifestSync';
import { fetchTurnCredentials } from './pairing';
import { sendPushNudge } from './push';
import { SignalingClient } from './signaling';
import { TransferEngine, createTransferDb } from './transfer';
import { MomentSendQueue, MOMENT_UNDO_WINDOW_MS } from './momentSendQueue';
import { ArrivalHapticBatcher } from './arrivalFeedback';
import { hapticNotificationSuccess } from '../utils/haptics';
import { SyncSession, type IceServerConfig, type SignalBody } from './webrtc';

export type ChannelState = 'connecting' | 'open' | 'closed' | 'failed';

export interface RuntimeSnapshot {
  ready: boolean;
  demoMode: boolean;
  verified: boolean;
  channelState: ChannelState;
  partnerOnline: boolean;
  partnerName: string;
  myName: string;
  syncAllowed: boolean;
  storageAlert: boolean;
  clipsVersion: number;
  /** Local media vault revision; never triggers audio manifest sync. */
  mediaVersion: number;
  /** Moments received since the user last opened the Moments section. */
  unseenMediaCount: number;
  /** Kisses (audio clips) received since the user last opened Kisses. */
  unseenKissesCount: number;
  manifestGen: number;
  lastError: string | null;
}

type Listener = (snapshot: RuntimeSnapshot) => void;

export class ArshRuntime {
  fs!: FileStore;
  db!: ArshDbApi;
  transfer!: TransferEngine;
  manifest!: ManifestSyncService;

  private signaling: SignalingClient | null = null;
  private session: SyncSession | null = null;
  private lifecycleDeps: LifecycleDeps | null = null;
  private appStateSub: { remove: () => void } | null = null;
  private initialized = false;
  private connecting = false;
  private manifestTimer: ReturnType<typeof setTimeout> | null = null;
  private momentQueue: MomentSendQueue | null = null;
  private readonly arrivalHaptics = new ArrivalHapticBatcher({
    isForeground: () => AppState.currentState === 'active',
    notify: () => hapticNotificationSuccess(),
  });
  private listeners = new Set<Listener>();
  private state: RuntimeSnapshot = {
    ready: false,
    demoMode: false,
    verified: false,
    channelState: 'closed',
    partnerOnline: false,
    partnerName: 'Partner',
    myName: 'Me',
    syncAllowed: false,
    storageAlert: false,
    clipsVersion: 0,
    mediaVersion: 0,
    unseenMediaCount: 0,
    unseenKissesCount: 0,
    manifestGen: 1,
    lastError: null,
  };

  getSnapshot(): RuntimeSnapshot {
    return { ...this.state };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(patch: Partial<RuntimeSnapshot>): void {
    this.state = { ...this.state, ...patch };
    const snap = this.getSnapshot();
    for (const l of this.listeners) l(snap);
  }

  /** Cold-start recovery runs strictly before sync or Vault rendering. */
  async initialize(): Promise<RuntimeSnapshot> {
    if (this.initialized) return this.getSnapshot();
    ensureAppDirectories();
    this.fs = createExpoFileStore();
    this.db = await getDbApi();

    const transferDb = createTransferDb(this.db);
    const manifestDb = createManifestDb(this.db);

    this.transfer = new TransferEngine(transferDb, this.fs, {
      onStorageFullAlert: () => this.emit({ storageAlert: true }),
      onCloseChannel: () => {
        this.teardownTransport();
      },
      onClipCommitted: (_id, direction) => {
        this.bumpClips();
        this.scheduleManifestSync();
        if (direction === 'received') {
          this.emit({ unseenKissesCount: this.state.unseenKissesCount + 1 });
          this.arrivalHaptics.notifyArrival();
        }
      },
      onPhotoDelivered: () => {
        // Moments stay out of clips/manifest_gen; refresh media UI only.
        this.bumpMedia();
      },
      onPhotoReceived: () => {
        this.bumpMedia();
        this.emit({ unseenMediaCount: this.state.unseenMediaCount + 1 });
        this.arrivalHaptics.notifyArrival();
      },
      onClipDeleted: () => {
        this.bumpClips();
        this.scheduleManifestSync();
      },
      onMediaDeleted: () => {
        this.bumpMedia();
      },
    });

    this.manifest = new ManifestSyncService(
      manifestDb,
      (json) => this.sendJsonRaw(json),
      (ids) => this.transfer.enqueueResyncIds(ids),
      {
        onQuarantineRelinkAttempt: (entries) => relinkQuarantinedMatches(this.fs, entries),
      }
    );

    const transfer = this.transfer;
    const manifest = this.manifest;
    const db = this.db;
    this.lifecycleDeps = {
      fs: this.fs,
      transfer,
      manifest,
      closeTransport: () => this.closeTransportOnly(),
      releaseWakeLock: () => undefined,
      runRestoreJournalRecoveryHook: async () => {
        await recoverRestoreJournal(this.fs, db);
      },
      getAllClipIdsAndPresentState: () => db.getAllClipIdsAndPresentState(),
      isTombstoned: (id) => db.isTombstoned(id),
      markClipAudioMissing: (id) => db.markClipAudioMissing(id),
      pruneSeenNoncesAndResumeSagas: async () => {
        await db.pruneSeenNonces(Date.now() - 10 * 60_000);
      },
      resumePendingRelinkSaga: async () => {
        const pending = await Keystore.getPendingRelink();
        if (!pending) return;
        try {
          await startOrResumeRelink({ db });
        } catch {
          // Keep pending saga persisted; next cold start or Settings retries.
        }
      },
      resetSendingToQueued: () => db.resetSendingToQueued(),
    };

    await runColdStartRecovery(this.lifecycleDeps);

    this.momentQueue = new MomentSendQueue({
      dispatch: () => this.transfer.pumpOutbound().catch(() => undefined),
      deleteMoment: async (id) => {
        this.transfer.cancelPhotoOutbound(id);
        return deleteMediaVaultItem(this.fs, this.db, id);
      },
    });

    const profile = await this.db.getCoupleProfile();
    const rawDemo = profile?.is_demo_mode === 1;
    const demoMode = rawDemo && isSoloDemoEnabled();
    const verified = !rawDemo && profile?.pairing_verification_state === 'verified';
    this.state = {
      ...this.state,
      ready: true,
      demoMode,
      verified,
      partnerName: profile?.partner_name ?? 'Partner',
      myName: profile?.my_name ?? 'Me',
      manifestGen: profile?.manifest_gen ?? 1,
    };

    if (!this.appStateSub) {
      this.appStateSub = AppState.addEventListener('change', (next) => {
        void this.onAppStateChange(next);
      });
    }

    this.initialized = true;
    this.emit({});

    if (profile && !demoMode && verified && profile.partner_device_id) {
      void this.connect().catch((err) => {
        this.emit({ lastError: err instanceof Error ? err.message : 'CONNECT_FAILED' });
      });
    }
    return this.getSnapshot();
  }

  /** Called after PairingScreen finishes (verified or Solo Demo). */
  async enterApp(): Promise<RuntimeSnapshot> {
    if (!this.initialized) await this.initialize();
    const profile = await this.db.getCoupleProfile();
    const rawDemo = profile?.is_demo_mode === 1;
    const demoMode = rawDemo && isSoloDemoEnabled();
    const verified = !rawDemo && profile?.pairing_verification_state === 'verified';
    this.emit({
      demoMode,
      verified,
      partnerName: profile?.partner_name ?? 'Partner',
      myName: profile?.my_name ?? 'Me',
      manifestGen: profile?.manifest_gen ?? this.state.manifestGen,
    });
    if (profile && !demoMode && verified && profile.partner_device_id && !this.session) {
      void this.connect().catch((err) => {
        this.emit({ lastError: err instanceof Error ? err.message : 'CONNECT_FAILED' });
      });
    }
    return this.getSnapshot();
  }

  private bumpClips(): void {
    void this.db.getManifestGen().then((gen) => {
      this.emit({ clipsVersion: this.state.clipsVersion + 1, manifestGen: gen });
    });
  }

  private bumpMedia(): void {
    // Media is local-only: bump a UI revision without touching manifest_gen or
    // scheduling any manifest sync.
    this.emit({ mediaVersion: this.state.mediaVersion + 1 });
  }

  private scheduleManifestSync(): void {
    if (this.manifestTimer) clearTimeout(this.manifestTimer);
    this.manifestTimer = setTimeout(() => {
      this.manifestTimer = null;
      if (this.state.channelState === 'open' && this.transfer.isSyncAllowed()) {
        void this.manifest.sendSnapshot().catch(() => undefined);
      }
    }, 100);
  }

  private sendJsonRaw(json: string): void {
    const session = this.session;
    if (!session) return;
    try {
      session.sendSerializedJson(json);
    } catch {
      // Channel closed mid-send; reconnect will resend a fresh snapshot.
    }
  }

  // -------------------- connection --------------------

  private async connect(): Promise<void> {
    if (this.connecting || this.session) return;
    this.connecting = true;
    try {
      const [roomId, sharedSecret, deviceId, profile] = await Promise.all([
        Keystore.getRoomId(),
        Keystore.getSharedSecret(),
        Keystore.getDeviceId(),
        this.db.getCoupleProfile(),
      ]);
      if (!roomId || !sharedSecret || !deviceId || !profile) return;
      if (profile.is_demo_mode === 1 || !profile.partner_device_id) return;

      const safetyCodeKey = deriveSafetyCodeKey(sharedSecret, roomId);
      const signalingKey = deriveSignalingKey(sharedSecret, roomId);

      const signaling = new SignalingClient({
        roomId,
        myDeviceId: deviceId,
        signalingKey,
        onSignal: async (body) => {
          await this.session?.handleSignal(body);
        },
        onStatus: (status) => {
          if (status === 'error') this.emit({ lastError: 'SIGNALING_ERROR' });
        },
        onPresence: (partnerOnline) => {
          this.emit({ partnerOnline });
          if (partnerOnline) {
            void this.session?.reofferIfIdle();
          }
        },
      });
      this.signaling = signaling;

      const session = new SyncSession({
        roomId,
        myDeviceId: deviceId,
        peerDeviceId: profile.partner_device_id,
        safetyCodeKey,
        pairingVersion: profile.pairing_version,
        myDisplayName: profile.my_name,
        manifestGen: profile.manifest_gen,
        pushToken: profile.my_push_token,
        getLocalVerificationState: () => this.db.getVerificationState(),
        onRemoteConfirmed: async () => {
          const next = await applyPartnerSafetyConfirm();
          this.emit({ verified: next === 'verified' });
          return next;
        },
        onMismatch: async () => {
          await markSafetyMismatch();
          this.emit({ verified: false, lastError: 'PAIRING_MISMATCH' });
          this.teardownTransport();
        },
        sendSignal: (body: SignalBody) => signaling.send(body),
        getIceServers: async () => {
          let iceServers: IceServerConfig[] = [];
          try {
            iceServers = await fetchTurnCredentials();
          } catch {
            iceServers = [];
          }
          return [...ICE_SERVERS_FALLBACK, ...iceServers];
        },
        onPeerProfile: (frame: ProfileSyncFrame) => {
          void this.onPeerProfile(frame);
        },
        onControl: (frame: ControlFrame) => {
          void this.routeControlFrame(frame);
        },
        onBinaryFrame: (frame) => {
          void this.transfer.handleDecodedBinaryFrame(frame.id, frame.chunk);
        },
        onChannelState: (state) => {
          this.onChannelState(state);
        },
      });
      this.session = session;

      await signaling.connect();
      await session.start();
    } finally {
      this.connecting = false;
    }
  }

  private async onPeerProfile(frame: ProfileSyncFrame): Promise<void> {
    if (typeof frame.displayName === 'string' && frame.displayName !== this.state.partnerName) {
      this.emit({ partnerName: frame.displayName });
    }
    // PROFILE_SYNC is the only exchange that delivers the peer's push token.
    // Keep it locally so clip and presence nudges can reach the other device.
    const locallyVerified = (await this.db.getVerificationState()) === 'verified';
    const partnerPushToken =
      locallyVerified &&
      typeof frame.pushToken === 'string' &&
      /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/.test(frame.pushToken)
        ? frame.pushToken
        : null;
    await this.db.setPartnerPushToken(partnerPushToken);
    const localGen = await this.db.getManifestGen();
    if (frame.manifestGen !== localGen) {
      this.scheduleManifestSync();
    }
  }

  private onChannelState(state: 'connecting' | 'open' | 'closed' | 'failed'): void {
    if (state === 'open') {
      const dc = this.session?.getDataChannel() as SyncDataChannel | null | undefined;
      if (dc) this.transfer.attachChannel(dc);
      void this.db
        .getVerificationState()
        .then((verification) => {
          if (this.state.channelState !== 'open') return;
          const isVerified = verification === 'verified';
          this.transfer.setSyncAllowed(isVerified);
          this.emit({
            syncAllowed: isVerified,
            verified: isVerified,
            lastError: null,
          });
          if (isVerified) {
            void this.manifest.sendSnapshot().catch(() => undefined);
          }
        })
        .catch(() => undefined);
      this.emit({ channelState: 'open', lastError: null });
      return;
    }
    if (state === 'closed' || state === 'failed') {
      this.transfer.detachChannel();
      this.transfer.setSyncAllowed(false);
      this.manifest.cancelAll();
      this.emit({
        channelState: state,
        syncAllowed: false,
        partnerOnline: false,
      });
      return;
    }
    this.emit({ channelState: 'connecting' });
  }

  private async routeControlFrame(frame: ControlFrame): Promise<void> {
    switch (frame.type) {
      case 'CLIP_META':
      case 'CLIP_END':
      case 'ACK':
      case 'NACK':
      case 'CLIP_ABORT':
      case 'DELETE_CLIP':
      case 'DELETE_MOMENT':
        await this.transfer.handleControlFrame(frame);
        return;
      case 'MANIFEST_BEGIN':
      case 'MANIFEST_PAGE':
      case 'MANIFEST_END':
      case 'MANIFEST_WANT':
      case 'MANIFEST_ABORT':
        await this.manifest.handleFrame(
          frame as
            | ManifestBeginFrame
            | ManifestPageFrame
            | ManifestEndFrame
            | ManifestWantFrame
            | ManifestAbortFrame
        );
        if (frame.type === 'MANIFEST_END' || frame.type === 'MANIFEST_WANT') {
          this.bumpClips();
        }
        return;
      default:
        return;
    }
  }

  private closeTransportOnly(): void {
    this.transfer.detachChannel();
    this.transfer.setSyncAllowed(false);
    this.manifest.cancelAll();
    try {
      this.session?.teardown();
    } catch {
      // ignore
    }
    this.session = null;
    const signaling = this.signaling;
    this.signaling = null;
    if (signaling) void signaling.close().catch(() => undefined);
  }

  private teardownTransport(): void {
    this.closeTransportOnly();
    this.emit({ channelState: 'closed', syncAllowed: false, partnerOnline: false });
  }

  private async onAppStateChange(next: AppStateStatus): Promise<void> {
    if (next !== 'active') {
      if (this.lifecycleDeps) {
        try {
          await handleAppBackgrounded(this.lifecycleDeps);
        } catch {
          // Teardown is best-effort.
        }
      }
      this.emit({ channelState: 'closed', syncAllowed: false, partnerOnline: false });
      return;
    }
    // Returning to foreground: reconnect if we have a verified pairing.
    const profile = await this.db.getCoupleProfile().catch(() => null);
    if (
      profile &&
      profile.is_demo_mode !== 1 &&
      profile.pairing_verification_state === 'verified' &&
      profile.partner_device_id &&
      !this.session
    ) {
      void this.connect().catch(() => undefined);
    }
  }

  // -------------------- app actions --------------------

  async refresh(): Promise<void> {
    if (!this.initialized) return;
    this.bumpClips();
  }

  async getClips(): Promise<ClipRow[]> {
    if (!this.initialized) return [];
    return this.db.getAllClips();
  }

  async recordClip(
    bytes: Uint8Array,
    durationMs: number,
    memoryNote: string | null,
    moodTag?: MoodTag
  ): Promise<ClipRow | null> {
    if (!this.initialized) return null;
    const row = await finalizeRecordedClip(
      {
        fs: this.fs,
        db: this.db,
        transfer: this.transfer,
        pushNudge: this.state.demoMode
          ? undefined
          : () => sendPushNudge('clip_waiting'),
      },
      { bytes, durationMs, memoryNote, moodTag }
    );
    if (row) {
      this.bumpClips();
      this.scheduleManifestSync();
    }
    return row;
  }

  async deleteClip(id: string): Promise<void> {
    if (!this.initialized || !isSafeUuidV4(id)) return;
    await this.transfer.deleteClipLocally(id);
    this.bumpClips();
    this.scheduleManifestSync();
  }

  async toggleFavorite(id: string, favorite: boolean): Promise<void> {
    if (!this.initialized) return;
    await this.db.setFavorite(id, favorite);
    // Personal metadata never bumps manifest_gen.
    this.emit({ clipsVersion: this.state.clipsVersion + 1 });
  }

  async markPlayed(id: string): Promise<void> {
    if (!this.initialized) return;
    await this.db.recordPlayed(id, Date.now());
    this.emit({ clipsVersion: this.state.clipsVersion + 1 });
  }

  async setMoodTag(id: string, moodTag: MoodTag): Promise<void> {
    if (!this.initialized || !isSafeUuidV4(id)) return;
    await this.db.setMoodTag(id, moodTag);
    this.emit({ clipsVersion: this.state.clipsVersion + 1 });
  }

  async setTimeOfDayTag(id: string, timeOfDayTag: TimeOfDayTag): Promise<void> {
    if (!this.initialized || !isSafeUuidV4(id)) return;
    await this.db.setTimeOfDayTag(id, timeOfDayTag);
    this.bumpClips();
    this.scheduleManifestSync();
  }

  async setClipLocked(id: string, locked: boolean): Promise<void> {
    if (!this.initialized || !isSafeUuidV4(id)) return;
    await this.db.setClipLocked(id, locked);
    this.emit({ clipsVersion: this.state.clipsVersion + 1 });
  }

  async getMixPresets(): Promise<MixPresetRow[]> {
    if (!this.initialized) return [];
    return this.db.getMixPresets();
  }

  async createMixPreset(input: CreateMixPresetInput): Promise<MixPresetRow> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    return this.db.createMixPreset(input);
  }

  async deleteMixPreset(id: number): Promise<void> {
    if (!this.initialized) return;
    await this.db.deleteMixPreset(id);
  }

  async retryClip(id: string): Promise<void> {
    if (!this.initialized) return;
    await this.db.retryClipManually(id);
    void this.transfer.pumpOutbound().catch(() => undefined);
    this.bumpClips();
  }

  async sendImHere(): Promise<boolean> {
    if (!this.initialized || this.state.demoMode) return false;
    return sendPushNudge('partner_here');
  }

  // -------------------- Phase 3 Settings actions --------------------

  async exportBackup(password: string): Promise<{ fileName: string; bytes: Uint8Array }> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    const profile = await this.db.getCoupleProfile();
    const payload = await this.db.exportBackupPayload(
      profile?.my_name ?? this.state.myName,
      profile?.partner_name ?? this.state.partnerName,
      profile?.pairing_version ?? 1,
      this.fs
    );
    const bytes = createArshbak(payload, password);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return { fileName: `arsh-backup-${stamp}.arshbak`, bytes };
  }

  async restoreBackup(
    bytes: Uint8Array,
    password: string
  ): Promise<{ restoredClips: number; tombstones: number }> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    const { payload } = await restoreFromArshbak(this.fs, this.db, bytes, password);
    this.bumpClips();
    this.scheduleManifestSync();
    return { restoredClips: payload.clips.length, tombstones: payload.tombstones.length };
  }

  async reclaimOldClips(days = 90): Promise<number> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const count = await this.db.reclaimClipsOlderThan(cutoff, this.fs);
    if (count > 0) {
      this.bumpClips();
      this.scheduleManifestSync();
    }
    return count;
  }

  async clearLocalJar(): Promise<void> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    await this.db.clearLocalJar(this.fs);
    this.bumpMedia();
    this.bumpClips();
    this.scheduleManifestSync();
  }

  // -------------------- Phase 3 local media vault actions --------------------

  async getMediaItems(): Promise<MediaItemRow[]> {
    if (!this.initialized) return [];
    return this.db.getAllMediaItems();
  }

  async importLocalMedia(
    bytes: Uint8Array,
    opts: ImportLocalMediaOptions = {}
  ): Promise<MediaItemRow> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    const row = await importLocalMediaBytes(this.fs, this.db, bytes, opts);
    this.bumpMedia();
    return row;
  }

  /**
   * Phase 3.1 Moments: persist a photo/video capture as a queued Moment and
   * dispatch it after the 3-second Undo grace window. Solo demo keeps it local.
   */
  async sendMoment(
    bytes: Uint8Array,
    opts: {
      mediaType: 'photo' | 'video';
      durationMs?: number;
      isMuted?: boolean;
      note?: string;
      moodTag?: MoodTag;
      timeOfDayTag?: TimeOfDayTag;
    }
  ): Promise<MediaItemRow> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    const queueForSend = !this.state.demoMode;
    const isVideo = opts.mediaType === 'video';
    const queuedAtMs = Date.now();
    const sendAfterMs = queuedAtMs + MOMENT_UNDO_WINDOW_MS;
    const row = await importLocalMediaBytes(this.fs, this.db, bytes, {
      declaredFileName: isVideo ? 'moment.mp4' : 'moment.jpg',
      declaredMimeType: isVideo ? 'video/mp4' : 'image/jpeg',
      durationMs: isVideo ? opts.durationMs ?? 0 : 0,
      isMuted: isVideo ? opts.isMuted === true : false,
      note: opts.note,
      moodTag: opts.moodTag,
      timeOfDayTag: opts.timeOfDayTag,
      createdAtMs: queuedAtMs,
      queueForSend,
      instantKind: isVideo ? 'video' : 'photo',
      // Persist the grace window so any incidental pumpOutbound/channel-open
      // before Undo expires cannot dispatch the Moment early; a process
      // restart also respects the remaining window.
      nextRetryAt: queueForSend ? sendAfterMs : null,
    });
    this.bumpMedia();
    if (!this.momentQueue) {
      this.momentQueue = new MomentSendQueue({
        dispatch: () => this.transfer.pumpOutbound().catch(() => undefined),
        deleteMoment: async (id) => {
          this.transfer.cancelPhotoOutbound(id);
          return deleteMediaVaultItem(this.fs, this.db, id);
        },
      });
    }
    this.momentQueue.schedule(row.id, MOMENT_UNDO_WINDOW_MS);
    return row;
  }

  /** Backwards-compatible photo helper. */
  async sendPhotoInstant(
    bytes: Uint8Array,
    opts: {
      note?: string;
      moodTag?: MoodTag;
      timeOfDayTag?: TimeOfDayTag;
    } = {}
  ): Promise<MediaItemRow> {
    return this.sendMoment(bytes, { ...opts, mediaType: 'photo' });
  }

  /** Backwards-compatible video helper. */
  async sendVideoInstant(
    bytes: Uint8Array,
    opts: {
      durationMs: number;
      isMuted?: boolean;
      note?: string;
      moodTag?: MoodTag;
      timeOfDayTag?: TimeOfDayTag;
    }
  ): Promise<MediaItemRow> {
    return this.sendMoment(bytes, { ...opts, mediaType: 'video' });
  }

  /** Undo within the 3-second grace window: remove local row/file, no send. */
  async undoSendMoment(id: string): Promise<boolean> {
    if (!this.initialized || !isSafeUuidV4(id) || !this.momentQueue) return false;
    const undone = await this.momentQueue.undo(id);
    if (undone) this.bumpMedia();
    return undone;
  }

  async retryMediaItem(id: string): Promise<boolean> {
    if (!this.initialized || !isSafeUuidV4(id)) return false;
    await this.db.retryMediaItemManually(id);
    void this.transfer.pumpOutbound().catch(() => undefined);
    this.bumpMedia();
    return true;
  }

  markMediaSeen(): void {
    if (this.state.unseenMediaCount > 0) this.emit({ unseenMediaCount: 0 });
  }

  markKissesSeen(): void {
    if (this.state.unseenKissesCount > 0) this.emit({ unseenKissesCount: 0 });
  }

  async updateMediaItem(
    id: string,
    patch: UpdateMediaItemMetadataInput
  ): Promise<MediaItemRow | null> {
    if (!this.initialized || !isSafeUuidV4(id)) return null;
    const row = await updateMediaMetadata(this.db, id, patch);
    if (row) this.bumpMedia();
    return row;
  }

  async deleteMediaItem(id: string): Promise<boolean> {
    if (!this.initialized || !isSafeUuidV4(id)) return false;
    this.momentQueue?.cancel(id);
    const deleted = await this.transfer.deleteMediaItem(id);
    // Bump even if the row vanished concurrently: the tombstone still queues
    // delete-for-both and any local file is cleaned.
    this.bumpMedia();
    return deleted;
  }

  async getMediaStorageBytes(): Promise<number> {
    if (!this.initialized) return 0;
    return this.db.getMediaStorageBytes();
  }

  async exportMediaParcel(
    kind: 'FULL_VAULT' | 'SINGLE_KISS',
    password: string,
    ids?: string[]
  ): Promise<ExportMediaParcelResult> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    const profile = await this.db.getCoupleProfile();
    return exportMediaParcel(this.fs, this.db, {
      kind,
      ids,
      password,
      myName: profile?.my_name ?? this.state.myName,
      partnerName: profile?.partner_name ?? this.state.partnerName,
    });
  }

  async importMediaParcel(
    bytes: Uint8Array,
    password: string
  ): Promise<ImportMediaParcelResult> {
    if (!this.initialized) throw new Error('RUNTIME_NOT_READY');
    const result = await importMediaParcel(this.fs, this.db, bytes, password);
    if (result.importedCount > 0 || result.importedPresets > 0) this.bumpMedia();
    return result;
  }

  async relink(): Promise<RelinkResult> {
    if (!this.initialized) await this.initialize();
    this.teardownTransport();
    const result = await startOrResumeRelink({ db: this.db });
    const profile = await this.db.getCoupleProfile();
    this.emit({
      verified: profile?.pairing_verification_state === 'verified',
      partnerName: profile?.partner_name ?? this.state.partnerName,
      manifestGen: profile?.manifest_gen ?? this.state.manifestGen,
      channelState: 'closed',
      partnerOnline: false,
      syncAllowed: false,
    });
    return result;
  }

  dismissStorageAlert(): void {
    this.emit({ storageAlert: false });
  }

  async dispose(): Promise<void> {
    this.appStateSub?.remove();
    this.appStateSub = null;
    if (this.manifestTimer) {
      clearTimeout(this.manifestTimer);
      this.manifestTimer = null;
    }
    this.momentQueue?.dispose();
    this.momentQueue = null;
    this.arrivalHaptics.dispose();
    this.teardownTransport();
    this.listeners.clear();
    if (this.initialized) await this.db.close().catch(() => undefined);
    this.initialized = false;
  }
}

export const runtime = new ArshRuntime();
