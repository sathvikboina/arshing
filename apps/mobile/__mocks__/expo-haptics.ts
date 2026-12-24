// Jest shim for expo-haptics: no-op spies that tests can inspect or override.
export const ImpactFeedbackStyle = {
  Light: 'light',
  Medium: 'medium',
  Heavy: 'heavy',
  Soft: 'soft',
  Rigid: 'rigid',
} as const;

export const NotificationFeedbackType = {
  Success: 'success',
  Warning: 'warning',
  Error: 'error',
} as const;

export const impactAsync = jest.fn(async (_style?: unknown): Promise<void> => undefined);
export const notificationAsync = jest.fn(async (_type?: unknown): Promise<void> => undefined);
export const selectionAsync = jest.fn(async (): Promise<void> => undefined);

export function __resetHapticsMock(): void {
  impactAsync.mockClear();
  notificationAsync.mockClear();
  selectionAsync.mockClear();
}
