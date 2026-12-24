// Bundled Phase 2 fonts (copied from the archived reference res/font).
declare function require(path: string): number;

export const FONT_ASSETS = {
  Fraunces: require('../../assets/fonts/fraunces.ttf'),
  PlusJakartaSans: require('../../assets/fonts/plus_jakarta_sans.ttf'),
} as const;
