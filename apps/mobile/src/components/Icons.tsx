import React from 'react';
import Svg, {
  Circle,
  Defs,
  LinearGradient,
  Path,
  Rect,
  Stop,
} from 'react-native-svg';

type IconProps = {
  size?: number;
  color?: string;
  strokeWidth?: number;
  filled?: boolean;
};

/**
 * ArshMark: a refined, understated heart-soundwave mark.
 * Designed to feel warm and intimate without looking cheesy.
 */
export function ArshMark({
  size = 40,
  primaryColor = '#C43D60',
  secondaryColor = '#F2B880',
  coreColor = '#FFFFFF',
}: {
  size?: number;
  primaryColor?: string;
  secondaryColor?: string;
  coreColor?: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      <Defs>
        <LinearGradient id="arshHeartGrad" x1="10" y1="8" x2="54" y2="56" gradientUnits="userSpaceOnUse">
          <Stop offset="0%" stopColor={primaryColor} />
          <Stop offset="100%" stopColor={secondaryColor} />
        </LinearGradient>
      </Defs>
      <Path
        d="M32 53.5C32 53.5 11 40.2 11 24.4C11 17.5 16.5 12 23.2 12C27.2 12 30.2 14 32 16.8C33.8 14 36.8 12 40.8 12C47.5 12 53 17.5 53 24.4C53 40.2 32 53.5 32 53.5Z"
        fill="url(#arshHeartGrad)"
      />
      {/* Delicate voice-wave bars inside the heart */}
      <Rect x="22.5" y="27.5" width="3" height="7" rx="1.5" fill={coreColor} opacity={0.9} />
      <Rect x="27.8" y="23.5" width="3" height="15" rx="1.5" fill={coreColor} />
      <Rect x="33.2" y="26" width="3" height="10" rx="1.5" fill={coreColor} opacity={0.95} />
      <Rect x="38.5" y="28.5" width="3" height="5" rx="1.5" fill={coreColor} opacity={0.85} />
    </Svg>
  );
}

export function HeartIcon({ size = 16, color = '#C43D60', strokeWidth = 1.8, filled = false }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M12 20.5C12 20.5 3.5 15.2 3.5 9.1C3.5 6.3 5.7 4 8.4 4C10 4 11.3 4.8 12 6C12.7 4.8 14 4 15.6 4C18.3 4 20.5 6.3 20.5 9.1C20.5 15.2 12 20.5 12 20.5Z"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill={filled ? color : 'none'}
      />
    </Svg>
  );
}

export function MicIcon({ size = 28, color = '#FFFFFF', strokeWidth = 1.9 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Rect x="9" y="3" width="6" height="11" rx="3" stroke={color} strokeWidth={strokeWidth} />
      <Path
        d="M5.5 11.5C5.5 15.09 8.41 18 12 18C15.59 18 18.5 15.09 18.5 11.5"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
      />
      <Path d="M12 18V21M9 21H15" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
    </Svg>
  );
}

export function CameraIcon({ size = 22, color = '#3B2329', strokeWidth = 1.75 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M4 8.5C4 7.4 4.9 6.5 6 6.5H8L9.4 4.5H14.6L16 6.5H18C19.1 6.5 20 7.4 20 8.5V17.5C20 18.6 19.1 19.5 18 19.5H6C4.9 19.5 4 18.6 4 17.5V8.5Z"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
      />
      <Circle cx="12" cy="12.8" r="3.2" stroke={color} strokeWidth={strokeWidth} />
    </Svg>
  );
}

export function HomeIcon({ size = 20, color = '#7D5B63', strokeWidth = 1.75 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M4 10.6L12 4L20 10.6V19C20 19.83 19.33 20.5 18.5 20.5H5.5C4.67 20.5 4 19.83 4 19V10.6Z"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M12 16.3C12 16.3 9.2 14.5 9.2 12.6C9.2 11.7 9.9 11 10.7 11C11.3 11 11.8 11.3 12 11.8C12.2 11.3 12.7 11 13.3 11C14.1 11 14.8 11.7 14.8 12.6C14.8 14.5 12 16.3 12 16.3Z"
        fill={color}
        opacity={0.85}
      />
    </Svg>
  );
}

export function VaultIcon({ size = 20, color = '#7D5B63', strokeWidth = 1.75 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Rect x="4" y="5" width="16" height="4" rx="1.5" stroke={color} strokeWidth={strokeWidth} />
      <Path
        d="M5.5 9V18C5.5 19.1 6.4 20 7.5 20H16.5C17.6 20 18.5 19.1 18.5 18V9"
        stroke={color}
        strokeWidth={strokeWidth}
      />
      <Path d="M10 13.5H14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
    </Svg>
  );
}

export function SettingsIcon({ size = 20, color = '#7D5B63', strokeWidth = 1.75 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Circle cx="12" cy="12" r="3" stroke={color} strokeWidth={strokeWidth} />
      <Path
        d="M19.4 15A1.65 1.65 0 0 0 19.73 16.82L19.79 16.88A2 2 0 1 1 16.96 19.71L16.9 19.65A1.65 1.65 0 0 0 15.08 19.32A1.65 1.65 0 0 0 14 20.85V21A2 2 0 1 1 10 21V20.91A1.65 1.65 0 0 0 8.92 19.38A1.65 1.65 0 0 0 7.1 19.71L7.04 19.77A2 2 0 1 1 4.21 16.94L4.27 16.88A1.65 1.65 0 0 0 4.6 15.06A1.65 1.65 0 0 0 3.07 14H3A2 2 0 1 1 3 10H3.09A1.65 1.65 0 0 0 4.62 8.92A1.65 1.65 0 0 0 4.29 7.1L4.23 7.04A2 2 0 1 1 7.06 4.21L7.12 4.27A1.65 1.65 0 0 0 8.94 4.6H9A1.65 1.65 0 0 0 10 3.07V3A2 2 0 1 1 14 3V3.09A1.65 1.65 0 0 0 15.08 4.62A1.65 1.65 0 0 0 16.9 4.29L16.96 4.23A2 2 0 1 1 19.79 7.06L19.73 7.12A1.65 1.65 0 0 0 19.4 8.94V9A1.65 1.65 0 0 0 20.93 10H21A2 2 0 1 1 21 14H20.91A1.65 1.65 0 0 0 19.4 15Z"
        stroke={color}
        strokeWidth={1.55}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function ChevronUpIcon({ size = 20, color = '#7D5B63', strokeWidth = 1.8 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M6.5 14.5L12 9L17.5 14.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

export function ChevronDownIcon({ size = 20, color = '#7D5B63', strokeWidth = 1.8 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M6.5 9.5L12 15L17.5 9.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

export function ChevronRightIcon({ size = 20, color = '#7D5B63', strokeWidth = 1.8 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M9.5 6.5L15 12L9.5 17.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

export function PlayIcon({ size = 16, color = '#C43D60' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M7.5 5.8C7.5 4.9 8.5 4.35 9.25 4.82L18.4 10.6C19.1 11.04 19.1 12.06 18.4 12.5L9.25 18.28C8.5 18.75 7.5 18.2 7.5 17.3V5.8Z" fill={color} />
    </Svg>
  );
}

export function StopIcon({ size = 14, color = '#C43D60' }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Rect x="6" y="6" width="12" height="12" rx="3" fill={color} />
    </Svg>
  );
}

export function StarIcon({ size = 20, color = '#C43D60', strokeWidth = 1.75, filled = false }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M12 3.8L14.55 8.96L20.24 9.79L16.12 13.8L17.09 19.47L12 16.79L6.91 19.47L7.88 13.8L3.76 9.79L9.45 8.96L12 3.8Z"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
        fill={filled ? color : 'none'}
      />
    </Svg>
  );
}

export function MoonIcon({ size = 16, color = '#7D5B63', strokeWidth = 1.75 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M20 14.2A8 8 0 0 1 9.8 4A8.2 8.2 0 1 0 20 14.2Z"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function ShuffleIcon({ size = 16, color = '#FFFFFF', strokeWidth = 1.8 }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M16 4H20V8" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M4 19L20 4" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
      <Path d="M20 16V20H16" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M14.5 14.5L20 20" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
      <Path d="M4 5L9.5 10.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
    </Svg>
  );
}
