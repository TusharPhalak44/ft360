import * as crypto from 'node:crypto';
import * as path from 'node:path';
import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp, { type Metadata } from 'sharp';
import type { TenantBrandingAssetKind } from '@ft360/shared-types';

export const MAX_LOGO_BYTE_SIZE = 2 * 1024 * 1024; // 2 MB
export const MAX_FAVICON_BYTE_SIZE = 256 * 1024; // 256 KB
export const SHARP_LIMIT_INPUT_PIXELS = 4_194_304; // 4.19M pixels (Decompression bomb guard)

export interface ProcessedBrandingImage {
  sanitizedBuffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  extension: 'png' | 'jpeg' | 'webp';
  widthPx: number;
  heightPx: number;
  byteSize: number;
  sha256Checksum: string;
  originalFilename: string;
}

export function detectMagicBytes(
  buffer: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (!buffer || buffer.length < 12) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP: RIFF....WEBP (52 49 46 46 ... 57 45 42 50)
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

@Injectable()
export class ImageProcessingService {
  /**
   * Sanitizes, validates, and re-encodes an uploaded branding image.
   * Enforces decompression bomb bounds, dimension checks, magic-byte allowlist,
   * EXIF/GPS stripping, and genuine SHA-256 calculation.
   */
  async processAndSanitizeImage(params: {
    buffer: Buffer;
    assetKind: TenantBrandingAssetKind;
    originalFilename: string;
  }): Promise<ProcessedBrandingImage> {
    const { buffer, assetKind, originalFilename } = params;

    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('Uploaded file buffer cannot be empty.');
    }

    // 1. Initial size precheck
    const maxAllowedSize =
      assetKind === 'FAVICON' ? MAX_FAVICON_BYTE_SIZE : MAX_LOGO_BYTE_SIZE;
    if (buffer.length > maxAllowedSize) {
      throw new PayloadTooLargeException(
        assetKind === 'FAVICON'
          ? `Favicon file size must not exceed ${MAX_FAVICON_BYTE_SIZE / 1024} KB.`
          : `Logo file size must not exceed ${MAX_LOGO_BYTE_SIZE / (1024 * 1024)} MB.`,
      );
    }

    // 2. Magic-byte inspection
    const detectedMime = detectMagicBytes(buffer);
    if (!detectedMime) {
      throw new UnsupportedMediaTypeException(
        'Unsupported image format. File header does not match approved raster types (PNG, JPEG, WebP). SVGs, GIFs, and other formats are rejected.',
      );
    }

    // Favicon must be PNG or WebP (Database constraint chk_tba_mime_allowlist)
    if (assetKind === 'FAVICON' && detectedMime === 'image/jpeg') {
      throw new BadRequestException(
        'Favicon format cannot be JPEG. Favicons must be PNG or WebP.',
      );
    }

    // 3. Sharp Decompression Bomb & Decode Guard
    const imageInstance = sharp(buffer, {
      limitInputPixels: SHARP_LIMIT_INPUT_PIXELS,
      failOn: 'error',
    });

    let rawMetadata: Metadata;
    try {
      rawMetadata = await imageInstance.metadata();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Input image exceeds pixel limit')) {
        throw new BadRequestException(
          'Image rejected: exceeds maximum pixel processing limit (4,194,304 pixels).',
        );
      }
      throw new BadRequestException(
        'Corrupted, malformed, or unreadable image file.',
      );
    }

    const { width, height, format } = rawMetadata;
    if (!width || !height || !format) {
      throw new BadRequestException(
        'Unable to decode image dimensions or format.',
      );
    }

    // Format consistency check
    const normalizedFormat = format.toLowerCase();
    if (
      (detectedMime === 'image/png' && normalizedFormat !== 'png') ||
      (detectedMime === 'image/jpeg' &&
        normalizedFormat !== 'jpeg' &&
        normalizedFormat !== 'jpg') ||
      (detectedMime === 'image/webp' && normalizedFormat !== 'webp')
    ) {
      throw new BadRequestException(
        'Image header format does not match decoded stream metadata.',
      );
    }

    // 4. Dimension & Aspect Ratio Verification
    if (assetKind === 'FAVICON') {
      if (width < 16 || width > 512 || height < 16 || height > 512) {
        throw new BadRequestException(
          'Favicon dimensions must be between 16x16 and 512x512 pixels.',
        );
      }
      if (width !== height) {
        throw new BadRequestException(
          `Favicon must be square (width must equal height, received ${width}x${height}).`,
        );
      }
      if (width * height > 262_144) {
        throw new BadRequestException(
          'Favicon pixel area exceeds maximum allowed (262,144 pixels).',
        );
      }
    } else {
      // LOGO_LIGHT or LOGO_DARK
      if (width < 16 || width > 2048 || height < 16 || height > 2048) {
        throw new BadRequestException(
          'Logo dimensions must be between 16x16 and 2048x2048 pixels.',
        );
      }
      if (width * height > SHARP_LIMIT_INPUT_PIXELS) {
        throw new BadRequestException(
          'Logo pixel area exceeds maximum allowed (4,194,304 pixels).',
        );
      }
    }

    // 5. Clean Re-Encoding & EXIF/Metadata Stripping
    // sharp strips all metadata by default when converting or re-encoding.
    let pipeline = sharp(buffer, {
      limitInputPixels: SHARP_LIMIT_INPUT_PIXELS,
      failOn: 'error',
    }).rotate(); // Auto-orient based on EXIF orientation before stripping

    let extension: 'png' | 'jpeg' | 'webp';
    let mimeType: 'image/png' | 'image/jpeg' | 'image/webp';

    if (detectedMime === 'image/png') {
      pipeline = pipeline.png({ compressionLevel: 9, effort: 7 });
      extension = 'png';
      mimeType = 'image/png';
    } else if (detectedMime === 'image/jpeg') {
      pipeline = pipeline.jpeg({ quality: 90, mozjpeg: true });
      extension = 'jpeg';
      mimeType = 'image/jpeg';
    } else {
      pipeline = pipeline.webp({ quality: 90, effort: 4 });
      extension = 'webp';
      mimeType = 'image/webp';
    }

    const sanitizedBuffer = await pipeline.toBuffer();

    // Verify post-sanitization size bounds
    if (sanitizedBuffer.byteLength > maxAllowedSize) {
      throw new PayloadTooLargeException(
        'Sanitized image exceeds allowable size limit after encoding.',
      );
    }

    // 6. Genuine Cryptographic SHA-256 Calculation
    const sha256Checksum = crypto
      .createHash('sha256')
      .update(sanitizedBuffer)
      .digest('hex');

    // Clean original filename (strip directories, null bytes, keep safe chars)
    const baseName = path.basename(originalFilename || 'asset');
    const sanitizedFilename =
      baseName.replace(/[^\w.-]/g, '_').slice(0, 255) || `asset.${extension}`;

    return {
      sanitizedBuffer,
      mimeType,
      extension,
      widthPx: width,
      heightPx: height,
      byteSize: sanitizedBuffer.byteLength,
      sha256Checksum,
      originalFilename: sanitizedFilename,
    };
  }
}
