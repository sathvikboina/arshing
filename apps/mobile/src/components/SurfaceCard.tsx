import React from 'react';
import { StyleSheet, View, type ViewProps } from 'react-native';
import { radii, spacing } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

export function SurfaceCard({ style, children, ...props }: ViewProps) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: colors.surface, borderColor: colors.border },
        style,
      ]}
      {...props}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.card,
    padding: spacing.lg,
  },
});
