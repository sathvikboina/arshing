// Phase 3.1 camera capture normalization pipeline.
// Downloads the camera image at <= 1440 px on the decode thread, re-encodes as
// JPEG 0.82 (stripping EXIF/GPS), validates magic bytes + 8 MiB cap, and always
// removes the raw camera cache file. The normalized cache file is returned only
// as a local preview and must be deleted by the caller when the review sheet closes.
import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import {
  PHOTO_INSTANT_JPEG_QUALITY,
  PHOTO_INSTANT_MAX_EDGE,
} from '../types/models';
import { validatePhotoInstantBytes } from '../utils/media';

export interface NormalizedCapture {
  uri: string;
  width: number;
  height: number;
}

export interface PhotoCaptureDeps {
  normalize(uri: string, width: number, height: number): Promise<NormalizedCapture>;
  readBytes(uri: string): Promise<Uint8Array>;
  deleteFile(uri: string): Promise<void>;
}

export interface PreparedPhotoInstant {
  bytes: Uint8Array;
  width: number;
  height: number;
  /** Cache URI for the review sheet only; delete with cleanupPreview(). */
  previewUri: string;
}

export const defaultPhotoCaptureDeps: PhotoCaptureDeps = {
  async normalize(uri) {
    const context = ImageManipulator.manipulate(uri, {
      maxWidth: PHOTO_INSTANT_MAX_EDGE,
      maxHeight: PHOTO_INSTANT_MAX_EDGE,
    });
    const rendered = await context.renderAsync();
    const saved = await rendered.saveAsync({
      compress: PHOTO_INSTANT_JPEG_QUALITY,
      format: SaveFormat.JPEG,
      base64: false,
    });
    return { uri: saved.uri, width: saved.width, height: saved.height };
  },
  async readBytes(uri) {
    return new File(uri).bytes();
  },
  async deleteFile(uri) {
    const file = new File(uri);
    if (file.exists) file.delete();
  },
};

/** Best-effort cleanup for the temporary preview file held by the review sheet. */
export async function cleanupPreview(
  uri: string | null | undefined,
  deps: Pick<PhotoCaptureDeps, 'deleteFile'> = defaultPhotoCaptureDeps
): Promise<void> {
  if (!uri) return;
  try {
    await deps.deleteFile(uri);
  } catch {
    // Cache cleanup is best-effort.
  }
}

export async function buildPhotoInstantFromCapture(
  rawUri: string,
  width: number,
  height: number,
  deps: PhotoCaptureDeps = defaultPhotoCaptureDeps
): Promise<PreparedPhotoInstant> {
  let normalizedUri: string | null = null;
  try {
    const normalized = await deps.normalize(rawUri, width, height);
    normalizedUri = normalized.uri;
    const bytes = await deps.readBytes(normalized.uri);
    validatePhotoInstantBytes(bytes);
    return {
      bytes,
      width: normalized.width,
      height: normalized.height,
      previewUri: normalized.uri,
    };
  } catch (err) {
    // Failure never leaves either cache file behind.
    if (normalizedUri) {
      try {
        await deps.deleteFile(normalizedUri);
      } catch {
        // best effort
      }
    }
    throw err;
  } finally {
    // Raw camera cache is deleted immediately on both success and failure.
    try {
      await deps.deleteFile(rawUri);
    } catch {
      // best effort
    }
  }
}
