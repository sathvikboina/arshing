// Jest shim for expo-image-manipulator (native module is unavailable in Node).
export enum SaveFormat {
  JPEG = 'jpeg',
  PNG = 'png',
  WEBP = 'webp',
}

export const ImageManipulator = {
  manipulate(_uri: string, _options?: unknown) {
    throw new Error('expo-image-manipulator is not available in Jest; inject PhotoCaptureDeps');
  },
};

export function manipulateAsync(): Promise<never> {
  return Promise.reject(new Error('expo-image-manipulator is not available in Jest'));
}
