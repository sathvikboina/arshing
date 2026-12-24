import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { BRAND } from '../branding/brand.config';
import { preferences, type AppPreferences } from '../services/preferences';
import {
  darkGreenPalette,
  fontFamilies,
  getPalette,
  type Palette,
  type PaletteName,
} from './tokens';

export interface ThemeValue {
  paletteName: PaletteName;
  colors: Palette;
  fonts: { heading: string | undefined; body: string | undefined };
  /** True while the user is actively in Sleep Audio with Bedside Dim on. */
  bedsideDim: boolean;
}

const ThemeContext = createContext<ThemeValue>({
  paletteName: 'darkGreen',
  colors: darkGreenPalette,
  fonts: { heading: undefined, body: undefined },
  bedsideDim: false,
});

export function resolveTheme(
  prefs: Pick<AppPreferences, 'themeMode' | 'bedsideDim'>,
  sleepActive: boolean
): ThemeValue {
  const features = BRAND.features;
  const customFonts = features.customFonts;
  if (sleepActive && prefs.bedsideDim) {
    return {
      paletteName: 'bedsideDim',
      colors: getPalette('bedsideDim'),
      fonts: {
        heading: customFonts ? fontFamilies.heading : undefined,
        body: customFonts ? fontFamilies.body : undefined,
      },
      bedsideDim: true,
    };
  }
  const paletteName: PaletteName =
    features.sunlitRoseCreamTheme && prefs.themeMode === 'sunlitRoseCream'
      ? 'sunlitRoseCream'
      : 'darkGreen';
  return {
    paletteName,
    colors: getPalette(paletteName),
    fonts: {
      heading: customFonts ? fontFamilies.heading : undefined,
      body: customFonts ? fontFamilies.body : undefined,
    },
    bedsideDim: false,
  };
}

export function ThemeProvider({
  children,
  sleepActive = false,
}: {
  children: React.ReactNode;
  sleepActive?: boolean;
}) {
  const [prefs, setPrefs] = useState<AppPreferences>(() => preferences.get());

  useEffect(() => {
    const unsubscribe = preferences.subscribe(setPrefs);
    void preferences.load().then(setPrefs);
    return unsubscribe;
  }, []);

  const value = useMemo(() => resolveTheme(prefs, sleepActive), [prefs, sleepActive]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}

/** Optional font overrides applied alongside dynamic palette styles. */
export function fontStyles(theme: ThemeValue, kind: 'heading' | 'body' = 'body') {
  const family = theme.fonts[kind];
  return family ? { fontFamily: family } : {};
}
