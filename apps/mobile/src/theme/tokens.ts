// Theme tokens. Phase 2 makes Sunlit Rose Cream the default palette (with a
// dark-green toggle preserved in Settings) and adds Bedside Dim for active
// Sleep Audio sessions; the dark-green tokens below remain the fallback base.
export const colors = {
  bg: '#121114',
  surface: '#1B191F',
  surfaceRaised: '#25222A',
  border: '#2E2A35',
  textPrimary: '#F4EFEA',
  textSecondary: '#A9A2B0',
  textMuted: '#756E7E',
  accent: '#E89F71',
  accentSoft: 'rgba(232, 159, 113, 0.16)',
  presenceOnline: '#6EC49B',
  danger: '#E06C75',
  warning: '#E2B96F',
  onAccent: '#121114',
} as const;

export type Palette = {
  bg: string;
  surface: string;
  surfaceRaised: string;
  border: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  presenceOnline: string;
  danger: string;
  warning: string;
  /** Legible foreground on top of `accent` fills. */
  onAccent: string;
  /** Optional tinted surface containers from the reference palette. */
  blushSurface?: string;
  overlayTint?: string;
};

export const darkGreenPalette: Palette = { ...colors };

/** Sunlit Rose Cream — exact reference palette values (Color.kt). */
export const sunlitRoseCreamPalette: Palette = {
  bg: '#FFF8F5', // VanillaBlush
  surface: '#FFFFFF', // SoftMilkWhite
  surfaceRaised: '#FFF1F0', // StrawberryMilk
  border: '#F4D4DA', // PetalBlushBorder
  textPrimary: '#3B2329', // CocoaEspresso
  textSecondary: '#7D5B63', // MutedRoseTaupe
  textMuted: '#A07F87', // SoftDustyInk
  accent: '#C43D60', // HeartRaspberryRose (WCAG AA 5.02:1 with white text)
  accentSoft: 'rgba(196, 61, 96, 0.12)',
  presenceOnline: '#5E9E7E', // MintSage
  danger: '#B83B3B', // CoralBerry (WCAG AA 5.63:1 with white text)
  warning: '#E5B254', // ButtercupGold
  onAccent: '#FFFFFF', // SoftMilkWhite (reference onPrimary)
  blushSurface: '#FDECE6', // PeachGlow
  overlayTint: '#FAE2E6', // WarmRoseTint
};

/** Optional Bedside Dim mode (strictly for the late-night Sleep Audio player). */
export const bedsideDimPalette: Palette = {
  bg: '#2D1C22', // DuskPlumCanvas
  surface: '#3D272F', // DuskPlumSurface
  surfaceRaised: '#4A2F39',
  border: '#523842',
  textPrimary: '#F9ECE8', // DuskSoftIvory
  textSecondary: '#C9A6AF', // DuskMutedRose
  textMuted: '#B48C96',
  accent: '#F2B880', // DuskCandlePeach
  accentSoft: 'rgba(242, 184, 128, 0.18)',
  presenceOnline: '#7FB89B',
  danger: '#E08A8A',
  warning: '#F2B880',
  onAccent: '#2D1C22',
  blushSurface: '#3D272F',
  overlayTint: '#3D272F',
};

export type PaletteName = 'darkGreen' | 'sunlitRoseCream' | 'bedsideDim';

export function getPalette(name: PaletteName): Palette {
  switch (name) {
    case 'sunlitRoseCream':
      return sunlitRoseCreamPalette;
    case 'bedsideDim':
      return bedsideDimPalette;
    default:
      return darkGreenPalette;
  }
}

export const fontFamilies = {
  heading: 'Fraunces',
  body: 'PlusJakartaSans',
} as const;

export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, xxxl: 32, huge: 48 } as const;
export const radii = { card: 24, button: 20, input: 16, pill: 999 } as const;
export const typeScale = { caption: 12, body: 15, title: 26, hero: 38 } as const;
