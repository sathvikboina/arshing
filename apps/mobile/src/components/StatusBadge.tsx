import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { radii, spacing } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

export type ClipStatus = 'Queued' | 'Sending' | 'Delivered' | 'Missing' | 'Reclaimed' | 'Failed';

export function StatusBadge({ status }: { status: ClipStatus }) {
  const { colors, fonts } = useTheme();
  const tone =
    status === 'Delivered'
      ? colors.presenceOnline
      : status === 'Failed' || status === 'Missing'
        ? colors.danger
        : status === 'Reclaimed'
          ? colors.warning
          : colors.textSecondary;
  return (
    <View style={[styles.wrap, { backgroundColor: colors.accentSoft }]}>
      <Text style={[styles.label, { color: tone, ...(fonts.body ? { fontFamily: fonts.body } : {}) }]}>
        {status}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignSelf: 'flex-start', borderRadius: radii.pill, paddingHorizontal: spacing.md, paddingVertical: spacing.xs },
  label: { fontSize: 12, fontWeight: '600' },
});
