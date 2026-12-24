import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors, radii, spacing } from '../theme/tokens';

export type ClipStatus = 'Queued' | 'Sending' | 'Delivered' | 'Missing' | 'Reclaimed' | 'Failed';

export function StatusBadge({ status }: { status: ClipStatus }) {
  const tone = status === 'Delivered' ? colors.presenceOnline : status === 'Failed' || status === 'Missing' ? colors.danger : status === 'Reclaimed' ? colors.warning : colors.textSecondary;
  return <View style={styles.wrap}><Text style={[styles.label, { color: tone }]}>{status}</Text></View>;
}

const styles = StyleSheet.create({ wrap: { alignSelf: 'flex-start', borderRadius: radii.pill, paddingHorizontal: spacing.md, paddingVertical: spacing.xs, backgroundColor: colors.surfaceRaised }, label: { fontSize: 12, fontWeight: '600' } });
