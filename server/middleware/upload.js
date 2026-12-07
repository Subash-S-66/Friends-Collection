const multer = require('multer');
const path = require('path');
const sharp = require('sharp');

const storage = multer.memoryStorage();

const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_SHARP_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif']);

/**
 * Checks raw buffer magic bytes so disguised scripts/SVGs/executables cannot bypass MIME checks.
 */
const hasValidImageMagicBytes = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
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
    return true;
  }
  // GIF87a / GIF89a
  const header6 = buffer.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') return true;
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  return false;
};

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mimetype = String(file.mimetype || '').toLowerCase();

  // Explicitly block SVG and non-raster types to prevent stored XSS
  if (!ALLOWED_EXTENSIONS.has(ext) || !ALLOWED_MIME_TYPES.has(mimetype)) {
    return cb(new Error('Only raster image files (JPG, PNG, WebP, GIF) are allowed.'));
  }
  cb(null, true);
};

const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB max per file
    files: 10
  }
});

/**
 * Post-multer verification middleware that inspects actual buffer bytes and sharp metadata,
 * protecting against spoofed Content-Type headers, extension spoofing, and image pixel bombs.
 */
const validateUploadedImages = async (req, res, next) => {
  const files = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) {
    files.push(...req.files);
  } else if (req.files && typeof req.files === 'object') {
    for (const arr of Object.values(req.files)) {
      if (Array.isArray(arr)) files.push(...arr);
    }
  }

  if (files.length === 0) return next();

  try {
    for (const file of files) {
      if (!hasValidImageMagicBytes(file.buffer)) {
        return res.status(400).json({
          message: 'Invalid image file signature. Only authentic JPG, PNG, WebP, or GIF images are allowed.'
        });
      }
      const meta = await sharp(file.buffer, { limitInputPixels: 100_000_000 }).metadata();
      if (!meta?.format || !ALLOWED_SHARP_FORMATS.has(meta.format)) {
        return res.status(400).json({ message: 'Unsupported or corrupted image format.' });
      }
      if ((meta.width || 0) > 10000 || (meta.height || 0) > 10000) {
        return res.status(400).json({ message: 'Image dimensions exceed maximum allowed resolution (10000px).' });
      }
    }
    return next();
  } catch (err) {
    return res.status(400).json({
      message: 'Uploaded file could not be verified as a valid image.'
    });
  }
};

module.exports = upload;
module.exports.validateUploadedImages = validateUploadedImages;
module.exports.hasValidImageMagicBytes = hasValidImageMagicBytes;
