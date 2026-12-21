import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { BRAND } from './src/branding/brand.config';
import { STRINGS } from './src/i18n/en';
import HomeScreen from './src/screens/HomeScreen';
import PairingScreen from './src/screens/PairingScreen';
import SettingsScreen from './src/screens/SettingsScreen';
import VaultScreen from './src/screens/VaultScreen';
import { runtime } from './src/services/runtime';

type Tab = 'home' | 'vault' | 'settings';

export default function App() {
  const [boot, setBoot] = useState<'loading' | 'pairing' | 'main'>('loading');
  const [tab, setTab] = useState<Tab>('home');
  const [relink, setRelink] = useState<{ pairingLink: string; inviteExpiresAt: number } | null>(
    null
  );

  const enterMain = useCallback(() => {
    setRelink(null);
    setBoot('loading');
    runtime
      .enterApp()
      .then((snap) => {
        if (snap.verified || snap.demoMode) setBoot('main');
        else setBoot('pairing');
      })
      .catch(() => setBoot('pairing'));
  }, []);

  useEffect(() => {
    enterMain();
  }, [enterMain]);

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="light" />
      {boot === 'loading' && (
        <View style={styles.loading}>
          <Text style={styles.brand}>{BRAND.displayName}</Text>
          <ActivityIndicator color="#f2b880" />
          <Text style={styles.loadingText}>Opening your private jar…</Text>
        </View>
      )}

      {boot === 'pairing' && <PairingScreen onEnterApp={enterMain} initialRelink={relink} />}

      {boot === 'main' && (
        <View style={styles.main}>
          <View style={styles.content}>
            {tab === 'home' && <HomeScreen />}
            {tab === 'vault' && <VaultScreen />}
            {tab === 'settings' && (
              <SettingsScreen
                onRelinkRequested={(payload) => {
                  setRelink({
                    pairingLink: payload.qrPayload,
                    inviteExpiresAt: payload.inviteExpiresAt,
                  });
                  setBoot('pairing');
                }}
              />
            )}
          </View>
          <View style={styles.nav}>
            {(
              [
                ['home', STRINGS.navHome],
                ['vault', STRINGS.navVault],
                ['settings', STRINGS.navSettings],
              ] as Array<[Tab, string]>
            ).map(([key, label]) => (
              <Pressable
                key={key}
                style={[styles.navItem, tab === key && styles.navItemActive]}
                onPress={() => setTab(key)}
              >
                <Text style={[styles.navText, tab === key && styles.navTextActive]}>{label}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0F1115' },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14 },
  brand: { color: '#f2b880', fontSize: 15, letterSpacing: 2, textTransform: 'uppercase' },
  loadingText: { color: '#a8adb8', fontSize: 13 },
  main: { flex: 1 },
  content: { flex: 1 },
  nav: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: '#222835',
    backgroundColor: '#12151c',
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 12,
    gap: 8,
  },
  navItem: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: 10,
  },
  navItemActive: { backgroundColor: '#222835' },
  navText: { color: '#7b8290', fontSize: 13, fontWeight: '600' },
  navTextActive: { color: '#f2b880' },
});
