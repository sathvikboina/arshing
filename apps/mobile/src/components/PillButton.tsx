import React from 'react';
import { Pressable, StyleSheet, Text, type PressableProps } from 'react-native';
import { colors, radii, spacing } from '../theme/tokens';

type Props = PressableProps & { label: string; variant?: 'primary' | 'secondary' | 'ghost' | 'danger' };

export function PillButton({ label, variant = 'primary', style, accessibilityLabel, ...props }: Props) {
  return (
    <Pressable
      {...props}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      style={(state) => [styles.base, styles[variant], state.pressed && styles.pressed, typeof style === 'function' ? style(state) : style]}
    >
      <Text style={[styles.text, variant === 'primary' && styles.primaryText]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: { minHeight: 48, paddingHorizontal: spacing.xl, alignItems: 'center', justifyContent: 'center', borderRadius: radii.button, borderWidth: 1 },
  primary: { backgroundColor: colors.accent, borderColor: colors.accent },
  secondary: { backgroundColor: colors.surfaceRaised, borderColor: colors.border },
  ghost: { backgroundColor: 'transparent', borderColor: 'transparent' },
  danger: { backgroundColor: 'transparent', borderColor: colors.danger },
  text: { color: colors.textPrimary, fontSize: 15, fontWeight: '600' },
  primaryText: { color: colors.bg },
  pressed: { opacity: 0.78, transform: [{ scale: 0.98 }] },
});
