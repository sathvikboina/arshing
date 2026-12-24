import React from 'react';
import { StyleSheet, View, type ViewProps } from 'react-native';
import { colors, radii, spacing } from '../theme/tokens';

export function SurfaceCard({ style, children, ...props }: ViewProps) {
  return <View style={[styles.card, style]} {...props}>{children}</View>;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.card,
    padding: spacing.lg,
  },
});
