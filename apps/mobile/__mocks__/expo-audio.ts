// Jest shim for expo-audio: pure services (audio.ts finalizeRecordedClip) are
// tested without native audio. Playback tests can inspect created players via
// __players and emit playbackStatusUpdate events via __emitStatus.
export const AudioQuality = { LOW: 0, MEDIUM: 1, HIGH: 2 } as const;
export const IOSOutputFormat = { MPEG4AAC: 'aac ' } as const;

export interface MockAudioPlayer {
  play(): void;
  pause(): void;
  remove(): void;
  seekTo(seconds: number): void;
  volume: number;
  addListener(event: string, cb: (status: { didJustFinish?: boolean }) => void): {
    remove: () => void;
  };
  __emitStatus(status: { didJustFinish?: boolean }): void;
  __playCalls: number;
  __pauseCalls: number;
  __removeCalls: number;
}

export const __players: MockAudioPlayer[] = [];

export function __resetAudioMock(): void {
  __players.length = 0;
}

export function createAudioPlayer(_source: unknown): MockAudioPlayer {
  const listeners: Record<string, Set<(status: { didJustFinish?: boolean }) => void>> = {};
  const player: MockAudioPlayer = {
    volume: 1,
    __playCalls: 0,
    __pauseCalls: 0,
    __removeCalls: 0,
    play() {
      player.__playCalls += 1;
    },
    pause() {
      player.__pauseCalls += 1;
    },
    remove() {
      player.__removeCalls += 1;
    },
    seekTo() {
      // no-op
    },
    addListener(event, cb) {
      (listeners[event] ??= new Set()).add(cb);
      return {
        remove: () => {
          listeners[event]?.delete(cb);
        },
      };
    },
    __emitStatus(status) {
      for (const cb of [...(listeners.playbackStatusUpdate ?? [])]) cb(status);
    },
  };
  __players.push(player);
  return player;
}

export async function requestRecordingPermissionsAsync(): Promise<{ granted: boolean }> {
  return { granted: false };
}
export async function setAudioModeAsync(_mode: unknown): Promise<void> {}
export function useAudioRecorder(_options?: unknown): any {
  return {};
}
