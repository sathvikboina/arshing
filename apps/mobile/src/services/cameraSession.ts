// Lightweight process-wide flag so foreground behaviors (Shake-to-Play,
// playback interruption) can react to the Moments camera sheet lifecycle
// without coupling screen components through props.
let cameraSheetOpen = false;

export function setCameraSheetOpen(open: boolean): void {
  cameraSheetOpen = open;
}

export function isCameraSheetOpen(): boolean {
  return cameraSheetOpen;
}
