import React from 'react';
import { Pressable, StyleSheet, Text, type PressableProps } from 'react-native';
import { radii, spacing } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type Props = PressableProps & { label: string; variant?: 'primary' | 'secondary' | 'ghost' | 'danger' };

export function PillButton({ label, variant = 'primary', style, accessibilityLabel, ...props }: Props) {
  const { colors, fonts } = useTheme();
  const variantStyle =
    variant === 'primary'
      ? { backgroundColor: colors.accent, borderColor: colors.accent }
      : variant === 'secondary'
        ? { backgroundColor: colors.surfaceRaised, borderColor: colors.border }
        : variant === 'danger'
          ? { backgroundColor: 'transparent', borderColor: colors.danger }
          : { backgroundColor: 'transparent', borderColor: 'transparent' };
  const textStyle = {
    color: variant === 'primary' ? colors.bg : colors.textPrimary,
    ...(fonts.body ? { fontFamily: fonts.body } : {}),
  };
  return (
    <Pressable
      {...props}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      style={(state) => [styles.base, variantStyle, state.pressed && styles.pressed, typeof style === 'function' ? style(state) : style]}
    >
      <Text style={[styles.text, textStyle]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: { minHeight: 48, paddingHorizontal: spacing.xl, alignItems: 'center', justifyContent: 'center', borderRadius: radii.button, borderWidth: 1 },
  text: { fontSize: 15, fontWeight: '600' },
  pressed: { opacity: 0.78, transform: [{ scale: 0.98 }] },
});
