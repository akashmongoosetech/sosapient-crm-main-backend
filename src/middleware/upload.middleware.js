import path from 'path';
import multer from 'multer';
import fs from 'fs';
import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';

const UPLOAD_DIR = path.resolve('uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const ALLOWED_MIMETYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

// Persistent on-disk storage for profile pictures. Files survive server
// restarts and redeploys as long as the persistent volume persists.
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOAD_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeName = `avatar_${Date.now()}_${Math.random().toString(36).slice(2, 10)}${ext}`;
    cb(null, safeName);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: env.maxUploadBytes,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const mimeOk = ALLOWED_MIMETYPES.has(file.mimetype);
    const extOk = ALLOWED_EXTENSIONS.has(ext);
    if (!mimeOk || !extOk) {
      return cb(new AppError('Only JPG, JPEG, PNG, and WEBP images are allowed.', 400));
    }
    cb(null, true);
  },
});

export const uploadProfilePicture = upload.single('avatar');

export function handleMulterError(err, _req, _res, next) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return next(new AppError(`Profile picture must be smaller than ${Math.round(env.maxUploadBytes / 1024 / 1024)} MB.`, 400));
    }
    return next(new AppError(err.message || 'File upload failed.', 400));
  }
  next(err);
}
