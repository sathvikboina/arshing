// Pure permission-state helper for the Moments camera sheet. Camera is required
// for any capture; microphone is optional so a user who denied the mic can
// still take photos and record muted videos instead of losing the whole sheet.
export type PermissionStatus = 'loading' | 'undetermined' | 'denied' | 'granted';
export type PermissionAction = 'none' | 'request' | 'openSettings';

export interface PermissionLike {
  granted?: boolean;
  canAskAgain?: boolean;
  status?: string;
}

export interface MomentPermissionState {
  cameraStatus: PermissionStatus;
  microphoneStatus: PermissionStatus;
  canUseCamera: boolean;
  canRecordVideo: boolean;
  canRecordUnmutedVideo: boolean;
  /** True when mic is unavailable; videos must be recorded muted. */
  forceMutedVideo: boolean;
  cameraAction: PermissionAction;
  microphoneAction: PermissionAction;
  /** Whether to show the non-blocking "videos will be muted" hint. */
  showMicDeniedHint: boolean;
}

function statusOf(permission: PermissionLike | null | undefined): PermissionStatus {
  if (!permission) return 'loading';
  if (permission.granted === true) return 'granted';
  if (permission.status === 'undetermined' || permission.status === 'denied') {
    return permission.status;
  }
  return permission.canAskAgain ? 'undetermined' : 'denied';
}

function actionOf(status: PermissionStatus, permission?: PermissionLike | null): PermissionAction {
  if (status === 'loading' || status === 'granted') return 'none';
  if (status === 'undetermined' || permission?.canAskAgain) return 'request';
  return 'openSettings';
}

export function resolveMomentPermissions(
  camera: PermissionLike | null | undefined,
  microphone: PermissionLike | null | undefined
): MomentPermissionState {
  const cameraStatus = statusOf(camera);
  const microphoneStatus = statusOf(microphone);
  const canUseCamera = cameraStatus === 'granted';
  const canRecordUnmutedVideo = canUseCamera && microphoneStatus === 'granted';
  const forceMutedVideo = canUseCamera && microphoneStatus !== 'granted';
  const canRecordVideo = canUseCamera;
  return {
    cameraStatus,
    microphoneStatus,
    canUseCamera,
    canRecordVideo,
    canRecordUnmutedVideo,
    forceMutedVideo,
    cameraAction: actionOf(cameraStatus, camera),
    microphoneAction: actionOf(microphoneStatus, microphone),
    showMicDeniedHint: forceMutedVideo && microphoneStatus === 'denied',
  };
}
