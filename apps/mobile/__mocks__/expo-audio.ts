// Jest shim for expo-audio: pure services (audio.ts finalizeRecordedClip) are
// tested without native audio; playback/recording controllers are never invoked.
export const AudioQuality = { LOW: 0, MEDIUM: 1, HIGH: 2 } as const;
export const IOSOutputFormat = { MPEG4AAC: 'aac ' } as const;
export function createAudioPlayer(_source: unknown): any {
  return {
    play: () => undefined,
    pause: () => undefined,
    remove: () => undefined,
    seekTo: () => undefined,
    volume: 1,
    addListener: () => ({ remove: () => undefined }),
  };
}
export async function requestRecordingPermissionsAsync(): Promise<{ granted: boolean }> {
  return { granted: false };
}
export async function setAudioModeAsync(_mode: unknown): Promise<void> {}
export function useAudioRecorder(_options?: unknown): any {
  return {};
}
