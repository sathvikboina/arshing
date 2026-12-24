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
import { ArshMark, HomeIcon, SettingsIcon, VaultIcon } from './src/components/Icons';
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
        <StatusBar style={paletteName === 'sunlitRoseCream' ? 'dark' : 'light'} />
        <View style={styles.loading}>
          <ArshMark size={64} primaryColor={colors.accent} secondaryColor="#F2B880" />
          <Text style={styles.brand}>{BRAND.displayName}</Text>
          <Text style={styles.loadingText}>Opening your private jar…</Text>
          <ActivityIndicator color={colors.accent} style={styles.spinner} />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style={paletteName === 'sunlitRoseCream' ? 'dark' : 'light'} />
      {boot === 'loading' && (
        <View style={styles.loading}>
          <ArshMark size={64} primaryColor={colors.accent} secondaryColor="#F2B880" />
          <Text style={styles.brand}>{BRAND.displayName}</Text>
          <Text style={styles.loadingText}>Opening your private jar…</Text>
          <ActivityIndicator color={colors.accent} style={styles.spinner} />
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
                ['home', STRINGS.navHome, HomeIcon],
                ['vault', STRINGS.navVault, VaultIcon],
                ['settings', STRINGS.navSettings, SettingsIcon],
              ] as Array<[Tab, string, typeof HomeIcon]>
            ).map(([key, label, Icon]) => {
              const active = tab === key;
              return (
                <Pressable
                  key={key}
                  style={[styles.navItem, active && styles.navItemActive]}
                  onPress={() => setTab(key)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={label}
                >
                  <Icon
                    size={19}
                    color={active ? colors.accent : colors.textSecondary}
                    strokeWidth={active ? 2 : 1.65}
                  />
                  <Text style={[styles.navText, active && styles.navTextActive]}>{label}</Text>
                </Pressable>
              );
            })}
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
    loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10 },
    brand: {
      color: colors.textPrimary,
      fontSize: 22,
      letterSpacing: 3,
      textTransform: 'uppercase',
      marginTop: 4,
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
    loadingText: { color: colors.textSecondary, fontSize: 13 },
    spinner: { marginTop: 8 },
    main: { flex: 1 },
    content: { flex: 1 },
    nav: {
      flexDirection: 'row',
      borderTopWidth: 1,
      borderTopColor: colors.border,
      backgroundColor: colors.surface,
      paddingHorizontal: 14,
      paddingTop: 8,
      paddingBottom: 10,
      gap: 8,
      shadowColor: colors.accent,
      shadowOpacity: 0.08,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: -4 },
      elevation: 4,
    },
    navItem: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 3,
      paddingVertical: 8,
      borderRadius: 16,
    },
    navItemActive: { backgroundColor: colors.accentSoft },
    navText: { color: colors.textSecondary, fontSize: 11, fontWeight: '500' },
    navTextActive: {
      color: colors.accent,
      fontWeight: '700',
      ...(headingFont ? { fontFamily: headingFont } : {}),
    },
  });
