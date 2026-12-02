import { PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import s3Client from '../config/aws-config.js';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
dotenv.config();

/**
 * Lightweight filename -> mime fallback (covers common audio/video/image that you use)
 */
function mimeFromFilename(filename) {
  if (!filename) return null;
  const ext = (path.extname(filename) || '').replace('.', '').toLowerCase();
  switch (ext) {
    case 'mp3': return 'audio/mpeg';
    case 'm4a': return 'audio/mp4'; // or audio/m4a if you prefer
    case 'aac': return 'audio/aac';
    case 'wav': return 'audio/wav';
    case 'ogg': return 'audio/ogg';
    case 'flac': return 'audio/flac';
    case 'mp4': return 'video/mp4';
    case 'mov': return 'video/quicktime';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'png': return 'image/png';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    default: return null;
  }
}

/**
 * uploadFileToS3(file, contentType = null)
 * - file: multer file object (memoryStorage: buffer OR diskStorage: path)
 * - contentType: optional override string (e.g. 'audio/mp4', 'audio/aac')
 *
 * Returns: { Location, Key, ContentType }
 */
const uploadFileToS3 = async (file, contentType = null) => {
  if (!file) throw new Error('No file provided to uploadFileToS3');

  // Resolve a sensible content type (explicit param wins)
  let resolvedContentType = contentType
    || file.mimetype
    || mimeFromFilename(file.originalname)
    || 'application/octet-stream';

  let rawFileName = file.originalname || 'upload';
  let bodyBuffer = file.buffer;

  // Read disk file if path exists
  if (!bodyBuffer && file.path && fs.existsSync(file.path)) {
    bodyBuffer = await fs.promises.readFile(file.path);
  }

  let finalKey = `${Date.now()}_${rawFileName}`;
  let isImage = resolvedContentType.startsWith('image/');

  // Compress & convert images to WebP
  if (isImage && bodyBuffer) {
    try {
      const parsed = path.parse(rawFileName);
      finalKey = `${Date.now()}_${parsed.name || 'upload'}.webp`;

      bodyBuffer = await sharp(bodyBuffer)
        .rotate() // ✅ EXIF orientation apply karega
        .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();

      resolvedContentType = 'image/webp';
    } catch (err) {
      console.warn("Sharp image compression failed, falling back to raw upload:", err.message);
    }
  }

  const uploadParams = {
    Bucket: process.env.S3_BUCKET_NAME,
    Key: finalKey,
    Body: bodyBuffer || (file.path && fs.existsSync(file.path) ? fs.createReadStream(file.path) : undefined),
    ContentType: resolvedContentType,
    ACL: 'public-read',
    CacheControl: 'public, max-age=31536000, immutable', // Enable 1-year client caching
  };

  if (!uploadParams.Body) {
    throw new Error('File object does not contain valid path or buffer');
  }

  try {
    await s3Client.send(new PutObjectCommand(uploadParams));

    const baseUrl = process.env.CLOUDFRONT_URL
      ? process.env.CLOUDFRONT_URL.replace(/\/$/, '')
      : `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com`;

    return {
      Location: `${baseUrl}/${encodeURIComponent(finalKey)}`,
      Key: finalKey,
      ContentType: resolvedContentType,
    };
  } catch (err) {
    console.error("Error uploading file to S3: ", err);
    throw err;
  }
};

const deleteFileFromS3 = async (fileKey) => {
  const deleteParams = {
    Bucket: process.env.S3_BUCKET_NAME,
    Key: fileKey,
  };

  try {
    await s3Client.send(new DeleteObjectCommand(deleteParams));
  } catch (err) {
    console.error("Error deleting file from S3: ", err);
    throw err;
  }
};

export {
  uploadFileToS3,
  deleteFileFromS3,
};
