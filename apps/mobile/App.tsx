import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import { BRAND } from './src/branding/brand.config';
import { STRINGS } from './src/i18n/en';
import HomeScreen from './src/screens/HomeScreen';
import PairingScreen from './src/screens/PairingScreen';
import SettingsScreen from './src/screens/SettingsScreen';
import VaultScreen from './src/screens/VaultScreen';
import { runtime } from './src/services/runtime';
import { ThemeProvider, useTheme } from './src/theme/ThemeProvider';
import { FONT_ASSETS } from './src/theme/fonts';
import type { Palette } from './src/theme/tokens';

type Tab = 'home' | 'vault' | 'settings';

function AppShell({
  sleepActive,
  onSleepActiveChange,
}: {
  sleepActive: boolean;
  onSleepActiveChange: (active: boolean) => void;
}) {
  const [boot, setBoot] = useState<'loading' | 'pairing' | 'main'>('loading');
  const [tab, setTab] = useState<Tab>('home');
  const [relink, setRelink] = useState<{ pairingLink: string; inviteExpiresAt: number } | null>(
    null
  );
  const [fontsLoaded, fontsError] = useFonts(FONT_ASSETS);
  const { colors, fonts, paletteName } = useTheme();
  const styles = useMemo(() => makeStyles(colors, fonts.heading), [colors, fonts.heading]);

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

  if (!fontsLoaded && !fontsError && BRAND.features.customFonts) {
    return (
      <SafeAreaView style={styles.root}>
        <StatusBar style="light" />
        <View style={styles.loading}>
          <Text style={styles.brand}>{BRAND.displayName}</Text>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>Opening your private jar…</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style={paletteName === 'darkGreen' ? 'light' : 'dark'} />
      {boot === 'loading' && (
        <View style={styles.loading}>
          <Text style={styles.brand}>{BRAND.displayName}</Text>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.loadingText}>Opening your private jar…</Text>
        </View>
      )}

      {boot === 'pairing' && <PairingScreen onEnterApp={enterMain} initialRelink={relink} />}

      {boot === 'main' && (
        <View style={styles.main}>
          <View style={styles.content}>
            {tab === 'home' && <HomeScreen onNavigate={(next) => setTab(next)} />}
            {tab === 'vault' && (
              <VaultScreen
                sleepActive={sleepActive}
                onSleepActiveChange={onSleepActiveChange}
              />
            )}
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
                accessibilityRole="tab"
                accessibilityState={{ selected: tab === key }}
                accessibilityLabel={label}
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

export default function App() {
  const [sleepActive, setSleepActive] = useState(false);
  return (
    <ThemeProvider sleepActive={sleepActive}>
      <AppShell sleepActive={sleepActive} onSleepActiveChange={setSleepActive} />
    </ThemeProvider>
  );
}

const makeStyles = (colors: Palette, headingFont?: string) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14 },
    brand: {
      color: colors.accent,
      fontSize: 15,
      letterSpacing: 2,
      textTransform: 'uppercase',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    loadingText: { color: colors.textSecondary, fontSize: 13 },
    main: { flex: 1 },
    content: { flex: 1 },
    nav: {
      flexDirection: 'row',
      borderTopWidth: 1,
      borderTopColor: colors.border,
      backgroundColor: colors.surface,
      paddingHorizontal: 18,
      paddingTop: 10,
      paddingBottom: 10,
      gap: 8,
    },
    navItem: {
      flex: 1,
      alignItems: 'center',
      paddingVertical: 11,
      borderRadius: 13,
    },
    navItemActive: { backgroundColor: colors.surfaceRaised },
    navText: { color: colors.textSecondary, fontSize: 13, fontWeight: '500' },
    navTextActive: {
      color: colors.accent,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
  });
