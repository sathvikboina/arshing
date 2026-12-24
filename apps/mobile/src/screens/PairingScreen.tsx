// Screen 1 of the locked 4-screen V1 app: Pairing + SAFETY_CONFIRM gate.
// States: choose -> awaiting (creator QR) -> safety (6-digit code) -> verified
//         choose -> scanning -> safety -> verified
// Also handles arsh://pair deep links and Solo Demo Mode (zero network).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  type AppStateStatus,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as Linking from 'expo-linking';
import { CameraView, useCameraPermissions } from 'expo-camera';
import QRCode from 'react-native-qrcode-svg';
import { BRAND } from '../branding/brand.config';
import { ICE_SERVERS_FALLBACK, isSoloDemoEnabled } from '../config';
import { STRINGS } from '../i18n/en';
import {
  PairingApiError,
  PairingNetworkError,
  cancelPendingRegistration,
  claimFromInvite,
  enterSoloDemoMode,
  fetchTurnCredentials,
  pollPairingStatus,
  receivePartnerConfirm,
  regenerateInvite,
  revokeRoom,
  startOrResumeRegistration,
  submitCodesMatch,
  submitCodesMismatch,
} from '../services/pairing';
import { SignalingClient } from '../services/signaling';
import { SyncSession, type IceServerConfig, type SignalBody } from '../services/webrtc';
import { getCoupleProfile } from '../storage/db';
import { Keystore } from '../storage/keystore';
import type { PairingVerificationState, ProfileSyncFrame } from '../types/models';
import {
  computeSafetyDisplayCode,
  deriveSafetyCodeKey,
  deriveSignalingKey,
} from '../utils/crypto';
import { buildPairingLink, parsePairingLink } from '../utils/pairingLink';
import { SurfaceCard } from '../components/SurfaceCard';
import { useTheme } from '../theme/ThemeProvider';
import type { Palette } from '../theme/tokens';

type Phase = 'choose' | 'awaiting' | 'scanning' | 'safety' | 'verified' | 'mismatch' | 'demo';

interface AwaitingInfo {
  pairingLink: string;
  inviteExpiresAt: number;
}

interface SafetyInfo {
  roomId: string;
  code: string;
  localState: PairingVerificationState;
  partnerConfirmed: boolean;
  partnerName: string;
  channelOpen: boolean;
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function PairingScreen({
  onEnterApp,
  initialRelink,
}: {
  onEnterApp?: () => void;
  initialRelink?: { pairingLink: string; inviteExpiresAt: number } | null;
} = {}) {
  const [phase, setPhase] = useState<Phase>('choose');
  const [myName, setMyName] = useState('Me');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState(false);
  const [awaiting, setAwaiting] = useState<AwaitingInfo | null>(null);
  const [now, setNow] = useState(Date.now());
  const [safety, setSafety] = useState<SafetyInfo | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [scanLocked, setScanLocked] = useState(false);
  const { colors, fonts } = useTheme();
  const styles = useMemo(() => makeStyles(colors, fonts.heading), [colors, fonts.heading]);

  const signalingRef = useRef<SignalingClient | null>(null);
  const sessionRef = useRef<SyncSession | null>(null);
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;
  const enteredAppRef = useRef(false);
  const myNameRef = useRef(myName);
  myNameRef.current = myName;

  useEffect(() => {
    if ((phase === 'verified' || phase === 'demo') && onEnterApp && !enteredAppRef.current) {
      enteredAppRef.current = true;
      onEnterApp();
    }
  }, [phase, onEnterApp]);

  // ---------- session lifecycle ----------

  const teardownSession = useCallback(async () => {
    sessionRef.current?.teardown();
    sessionRef.current = null;
    const signaling = signalingRef.current;
    signalingRef.current = null;
    if (signaling) await signaling.close();
  }, []);

  const enterSafetyPhase = useCallback(async (roomId: string) => {
    const [sharedSecret, deviceId, profile] = await Promise.all([
      Keystore.getSharedSecret(),
      Keystore.getDeviceId(),
      getCoupleProfile(),
    ]);
    if (!sharedSecret || !deviceId || !profile) throw new Error('NO_ACTIVE_PAIRING');
    const safetyCodeKey = deriveSafetyCodeKey(sharedSecret, roomId);
    const code = computeSafetyDisplayCode(safetyCodeKey);
    setSafety({
      roomId,
      code,
      localState: profile.pairing_verification_state,
      partnerConfirmed: profile.partner_safety_confirmed === 1,
      partnerName: profile.partner_name,
      channelOpen: false,
    });
    setPhase('safety');
  }, []);

  const startSession = useCallback(async () => {
    await teardownSession();
    const [roomId, sharedSecret, deviceId, profile] = await Promise.all([
      Keystore.getRoomId(),
      Keystore.getSharedSecret(),
      Keystore.getDeviceId(),
      getCoupleProfile(),
    ]);
    if (!roomId || !sharedSecret || !deviceId || !profile) throw new Error('NO_ACTIVE_PAIRING');
    if (profile.is_demo_mode === 1 || !profile.partner_device_id) return;

    const safetyCodeKey = deriveSafetyCodeKey(sharedSecret, roomId);
    const signalingKey = deriveSignalingKey(sharedSecret, roomId);

    let session: SyncSession | null = null;
    const signaling = new SignalingClient({
      roomId,
      myDeviceId: deviceId,
      signalingKey,
      onSignal: async (body) => {
        await session?.handleSignal(body);
      },
      onPresence: (partnerOnline) => {
        if (partnerOnline) void sessionRef.current?.reofferIfIdle();
      },
    });
    signalingRef.current = signaling;

    session = new SyncSession({
      roomId,
      myDeviceId: deviceId,
      peerDeviceId: profile.partner_device_id,
      safetyCodeKey,
      pairingVersion: profile.pairing_version,
      myDisplayName: profile.my_name,
      manifestGen: profile.manifest_gen,
      pushToken: profile.my_push_token,
      getLocalVerificationState: async () =>
        (await getCoupleProfile())?.pairing_verification_state ?? 'unverified',
      onRemoteConfirmed: async () => {
        const next = await receivePartnerConfirm();
        setSafety((s) => (s ? { ...s, localState: next, partnerConfirmed: true } : s));
        return next;
      },
      onMismatch: async () => {
        await submitCodesMismatch();
        setPhase('mismatch');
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
        setSafety((s) => (s ? { ...s, partnerName: frame.displayName } : s));
      },
      onVerified: () => setPhase('verified'),
      onChannelState: (state) => {
        setSafety((s) => (s ? { ...s, channelOpen: state === 'open' } : s));
      },
    });
    sessionRef.current = session;
    await signaling.connect();
    await session.start();
  }, [teardownSession]);

  // ---------- AppState rule: tear down whenever not active ----------

  useEffect(() => {
    const onChange = (next: AppStateStatus) => {
      if (next !== 'active') {
        void teardownSession();
      } else if (phaseRef.current === 'safety') {
        void startSession().catch(() => undefined);
      }
    };
    const sub = AppState.addEventListener('change', onChange);
    return () => {
      sub.remove();
    };
  }, [startSession, teardownSession]);

  useEffect(() => {
    return () => {
      void teardownSession();
    };
  }, [teardownSession]);

  // ---------- resume on cold start ----------

  useEffect(() => {
    (async () => {
      try {
        if (initialRelink) {
          setAwaiting({
            pairingLink: initialRelink.pairingLink,
            inviteExpiresAt: initialRelink.inviteExpiresAt,
          });
          setPhase('awaiting');
          return;
        }
        const profile = await getCoupleProfile();
        const roomId = await Keystore.getRoomId();
        if (!profile || !roomId) return;
        if (profile.is_demo_mode === 1) {
          if (isSoloDemoEnabled()) setPhase('demo');
          return;
        }
        if (profile.pairing_verification_state === 'verified') {
          setPhase('verified');
          return;
        }
        if (profile.pairing_verification_state === 'mismatch') {
          setPhase('mismatch');
          return;
        }
        const pending = await Keystore.getPendingReg();
        if (pending && !profile.partner_device_id) {
          const res = await startOrResumeRegistration(profile.my_name || myNameRef.current);
          setAwaiting({ pairingLink: res.pairingLink, inviteExpiresAt: res.inviteExpiresAt });
          setPhase('awaiting');
          return;
        }
        // Relinked creator awaiting the partner's scan: rebuild QR from active invite.
        if (!profile.partner_device_id) {
          const [sharedSecret, invite] = await Promise.all([
            Keystore.getSharedSecret(),
            Keystore.getActiveInvite(),
          ]);
          if (sharedSecret && invite) {
            setAwaiting({
              pairingLink: buildPairingLink({
                roomId,
                sharedSecret,
                invite,
                inviterName: profile.my_name || myNameRef.current,
                pairingVersion: profile.pairing_version,
              }),
              inviteExpiresAt: Date.now() + 15 * 60_000,
            });
            setPhase('awaiting');
            return;
          }
        }
        await enterSafetyPhase(roomId);
      } catch {
        // Fall through to the choose screen; user can retry.
      }
    })();
  }, [enterSafetyPhase, initialRelink]);

  // ---------- deep links ----------

  const handleInviteLink = useCallback(
    async (rawLink: string) => {
      setError(null);
      setBusy(true);
      try {
        const res = await claimFromInvite(rawLink, myNameRef.current);
        await enterSafetyPhase(res.roomId);
        await startSession();
      } catch (e) {
        if (e instanceof PairingNetworkError) setError(STRINGS.networkRetry);
        else if (e instanceof PairingApiError) setError(e.code);
        else setError(STRINGS.invalidQr);
      } finally {
        setBusy(false);
      }
    },
    [enterSafetyPhase, startSession]
  );

  useEffect(() => {
    const onUrl = (event: { url: string }) => {
      if (parsePairingLink(event.url).ok && phaseRef.current === 'choose') {
        void handleInviteLink(event.url);
      }
    };
    const sub = Linking.addEventListener('url', onUrl);
    void Linking.getInitialURL().then((url) => {
      if (url && parsePairingLink(url).ok && phaseRef.current === 'choose') {
        void handleInviteLink(url);
      }
    });
    return () => sub.remove();
  }, [handleInviteLink]);

  // ---------- creator: create / resume ----------

  const onCreate = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await startOrResumeRegistration(myNameRef.current || 'Me');
      setAwaiting({ pairingLink: res.pairingLink, inviteExpiresAt: res.inviteExpiresAt });
      setPhase('awaiting');
    } catch (e) {
      if (e instanceof PairingNetworkError) {
        setError(STRINGS.networkRetry);
      } else if (e instanceof PairingApiError) {
        setError(e.code);
        setTerminal(e.status === 401 || e.status === 409);
      } else {
        setError('PAIRING_FAILED');
      }
    } finally {
      setBusy(false);
    }
  }, []);

  const onCancelAndStartFresh = useCallback(async () => {
    await cancelPendingRegistration().catch(() => undefined);
    setTerminal(false);
    setError(null);
    setPhase('choose');
  }, []);

  const onRegenerate = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await regenerateInvite();
      setAwaiting({ pairingLink: res.pairingLink, inviteExpiresAt: res.inviteExpiresAt });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'REGENERATE_FAILED');
    } finally {
      setBusy(false);
    }
  }, []);

  const onCancelAwaiting = useCallback(async () => {
    setBusy(true);
    try {
      await revokeRoom().catch(() => undefined);
    } finally {
      setAwaiting(null);
      setBusy(false);
      setPhase('choose');
    }
  }, []);

  // ---------- creator: poll status + countdown ----------

  useEffect(() => {
    if (phase !== 'awaiting') return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    let stopped = false;
    const poll = async () => {
      try {
        const status = await pollPairingStatus();
        if (stopped) return;
        if (status.state === 'paired') {
          const roomId = await Keystore.getRoomId();
          if (!roomId) {
            stopped = true;
            setAwaiting(null);
            setPhase('choose');
            return;
          }
          stopped = true;
          setAwaiting(null);
          await enterSafetyPhase(roomId);
          await startSession();
        } else if (status.state === 'revoked') {
          stopped = true;
          setPhase('choose');
        }
      } catch (e) {
        if (e instanceof PairingApiError && e.code === 'TOKEN_REVOKED') {
          stopped = true;
          setAwaiting(null);
          setPhase('choose');
        }
      }
    };
    const pollTimer = setInterval(() => {
      if (!stopped && AppState.currentState === 'active') void poll();
    }, 5000);
    return () => {
      stopped = true;
      clearInterval(tick);
      clearInterval(pollTimer);
    };
  }, [phase, enterSafetyPhase, startSession]);

  // ---------- scanning ----------

  const onScanQr = useCallback(async () => {
    setError(null);
    setScanLocked(false);
    setPhase('scanning');
    if (!cameraPermission?.granted) {
      const res = await requestCameraPermission();
      if (!res.granted) {
        setError(BRAND.copy.cameraPermission);
        setPhase('choose');
      }
    }
  }, [cameraPermission?.granted, requestCameraPermission]);

  const onBarcodeScanned = useCallback(
    ({ data }: { data: string }) => {
      if (scanLocked) return;
      setScanLocked(true);
      if (!parsePairingLink(data).ok) {
        setError(STRINGS.invalidQr);
        setScanLocked(false);
        return;
      }
      void handleInviteLink(data);
    },
    [handleInviteLink, scanLocked]
  );

  // ---------- safety code actions ----------

  const onCodesMatch = useCallback(async () => {
    setBusy(true);
    try {
      const next = await submitCodesMatch();
      setSafety((s) => (s ? { ...s, localState: next } : s));
      try {
        sessionRef.current?.sendSafetyConfirm('confirmed', sessionRef.current.myProofMac());
      } catch {
        // Channel not open yet: PROFILE_SYNC reconciliation re-emits on reconnect.
      }
      if (next === 'verified') setPhase('verified');
    } finally {
      setBusy(false);
    }
  }, []);

  const onCodesMismatch = useCallback(async () => {
    setBusy(true);
    try {
      try {
        sessionRef.current?.sendSafetyConfirm('mismatch', null);
      } catch {
        // ignore
      }
      await teardownSession();
      await submitCodesMismatch();
      setPhase('mismatch');
    } finally {
      setBusy(false);
    }
  }, [teardownSession]);

  const onSoloDemo = useCallback(async () => {
    if (!isSoloDemoEnabled()) return;
    await enterSoloDemoMode(myNameRef.current || 'Me');
    setPhase('demo');
  }, []);

  // ---------- derived ----------

  const safetyDisplay = useMemo(() => {
    if (!safety) return '';
    return `${safety.code.slice(0, 3)} ${safety.code.slice(3)}`;
  }, [safety]);

  // ---------- render ----------

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <StatusBar style={colors.bg === '#121114' ? 'light' : 'dark'} />
      <Text style={styles.title}>{BRAND.displayName}</Text>

      {phase === 'choose' && (
        <SurfaceCard style={styles.section}>
          <Text style={styles.heading}>{STRINGS.pairTitle}</Text>
          <Text style={styles.label}>Your name</Text>
          <TextInput
            style={styles.input}
            value={myName}
            onChangeText={setMyName}
            placeholder="Your name"
            placeholderTextColor={colors.textMuted}
            maxLength={64}
          />
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {terminal ? (
            <Pressable style={[styles.button, styles.danger]} onPress={onCancelAndStartFresh}>
              <Text style={styles.buttonText}>{STRINGS.cancelAndStartFresh}</Text>
            </Pressable>
          ) : (
            <>
              <Pressable style={styles.button} onPress={onCreate} disabled={busy}>
                <Text style={styles.buttonText}>{busy ? '…' : STRINGS.createRoom}</Text>
              </Pressable>
              <Pressable style={[styles.button, styles.secondary]} onPress={onScanQr} disabled={busy}>
                <Text style={styles.buttonText}>{STRINGS.scanQr}</Text>
              </Pressable>
              {isSoloDemoEnabled() ? (
                <Pressable style={[styles.button, styles.ghost]} onPress={onSoloDemo} disabled={busy}>
                  <Text style={styles.ghostText}>{STRINGS.soloDemo}</Text>
                </Pressable>
              ) : null}
            </>
          )}
        </SurfaceCard>
      )}

      {phase === 'awaiting' && awaiting && (
        <View style={styles.section}>
          <Text style={styles.heading}>{STRINGS.awaitingPartner}</Text>
          <View style={styles.qrBox}>
            <QRCode value={awaiting.pairingLink} size={240} backgroundColor="#ffffff" color="#000000" />
          </View>
          <Text style={styles.countdown}>
            {awaiting.inviteExpiresAt - now > 0
              ? formatCountdown(awaiting.inviteExpiresAt - now)
              : STRINGS.inviteExpired}
          </Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <Pressable style={styles.button} onPress={onRegenerate} disabled={busy}>
            <Text style={styles.buttonText}>{STRINGS.regenerateInvite}</Text>
          </Pressable>
          <Pressable style={[styles.button, styles.danger]} onPress={onCancelAwaiting} disabled={busy}>
            <Text style={styles.buttonText}>{STRINGS.cancel}</Text>
          </Pressable>
        </View>
      )}

      {phase === 'scanning' && (
        <View style={styles.section}>
          <Text style={styles.heading}>{STRINGS.scanQr}</Text>
          {cameraPermission?.granted ? (
            <View style={styles.cameraBox}>
              <CameraView
                style={StyleSheet.absoluteFill}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onBarcodeScanned={onBarcodeScanned}
              />
            </View>
          ) : (
            <ActivityIndicator color={colors.accent} />
          )}
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {busy ? <ActivityIndicator color={colors.accent} /> : null}
          <Pressable
            style={[styles.button, styles.secondary]}
            onPress={() => {
              setError(null);
              setPhase('choose');
            }}
            disabled={busy}
          >
            <Text style={styles.buttonText}>{STRINGS.cancel}</Text>
          </Pressable>
        </View>
      )}

      {phase === 'safety' && safety && (
        <SurfaceCard style={styles.section}>
          <Text style={styles.heading}>{STRINGS.safetyTitle}</Text>
          <Text style={styles.code}>{safetyDisplay}</Text>
          <Text style={styles.instruction}>Confirm this code with your partner out loud before unlocking voice clips.</Text>
          <Text style={styles.hint}>
            {safety.channelOpen ? 'Channel: open' : 'Channel: connecting…'} ·{' '}
            {safety.localState === 'local_confirmed' || safety.localState === 'verified'
              ? safety.partnerConfirmed
                ? STRINGS.verified
                : STRINGS.waitingForPartnerConfirm
              : 'Compare the code with your partner'}
          </Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <Pressable style={styles.button} onPress={onCodesMatch} disabled={busy}>
            <Text style={styles.buttonText}>{STRINGS.codesMatch}</Text>
          </Pressable>
          <Pressable style={[styles.button, styles.danger]} onPress={onCodesMismatch} disabled={busy}>
            <Text style={styles.buttonText}>{STRINGS.codesMismatch}</Text>
          </Pressable>
        </SurfaceCard>
      )}

      {phase === 'verified' && (
        <View style={styles.section}>
          <Text style={styles.heading}>{STRINGS.verified}</Text>
          <Text style={styles.instruction}>Opening your private jar…</Text>
        </View>
      )}

      {phase === 'mismatch' && (
        <View style={styles.section}>
          <Text style={styles.heading}>{STRINGS.mismatch}</Text>
          <Pressable
            style={styles.button}
            onPress={async () => {
              await cancelPendingRegistration().catch(() => undefined);
              setPhase('choose');
            }}
          >
            <Text style={styles.buttonText}>{STRINGS.createRoom}</Text>
          </Pressable>
        </View>
      )}

      {phase === 'demo' && isSoloDemoEnabled() && (
        <View style={styles.section}>
          <Text style={styles.heading}>Solo Demo Mode</Text>
          <Text style={styles.instruction}>
            100% local. No Worker or Supabase requests are made in this mode.
          </Text>
        </View>
      )}
    </ScrollView>
  );
}

const makeStyles = (colors: Palette, headingFont?: string) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    content: { padding: 24, paddingTop: 64, paddingBottom: 48 },
    title: {
      color: colors.accent,
      fontSize: 15,
      letterSpacing: 2,
      textTransform: 'uppercase',
      marginBottom: 24,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    section: { gap: 14, marginTop: 12 },
    heading: {
      color: colors.textPrimary,
      fontSize: 24,
      fontWeight: '600',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    label: { color: colors.textSecondary, fontSize: 13 },
    input: {
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 10,
      color: colors.textPrimary,
      backgroundColor: colors.surfaceRaised,
      paddingHorizontal: 14,
      paddingVertical: 10,
      fontSize: 16,
    },
    button: {
      backgroundColor: colors.accent,
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: 'center',
    },
    secondary: { backgroundColor: colors.surfaceRaised },
    ghost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: colors.border },
    danger: { backgroundColor: colors.danger },
    buttonText: { color: colors.onAccent, fontWeight: '700', fontSize: 16 },
    ghostText: { color: colors.textSecondary, fontWeight: '600', fontSize: 15 },
    error: { color: colors.danger, fontSize: 14 },
    qrBox: { alignSelf: 'center', padding: 16, backgroundColor: '#ffffff', borderRadius: 12 },
    countdown: {
      color: colors.textPrimary,
      fontSize: 22,
      textAlign: 'center',
      fontVariant: ['tabular-nums'],
    },
    cameraBox: { height: 300, borderRadius: 16, overflow: 'hidden', backgroundColor: '#000' },
    code: {
      color: colors.textPrimary,
      fontSize: 48,
      fontWeight: '700',
      letterSpacing: 6,
      textAlign: 'center',
      fontVariant: ['tabular-nums'],
    },
    instruction: { color: colors.textSecondary, fontSize: 15, lineHeight: 21 },
    hint: { color: colors.accent, fontSize: 13 },
  });
