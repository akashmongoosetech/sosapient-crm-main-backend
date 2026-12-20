import multer from 'multer';
import { env } from './env.js';
import { AppError } from '../utils/AppError.js';

const ALLOWED_MIME_TYPES = new Set([
  'text/csv',
  'application/vnd.ms-excel',
  'text/plain',
]);

export const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: env.maxUploadBytes,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const isCsvName = /\.csv$/i.test(file.originalname || '');
    if (ALLOWED_MIME_TYPES.has(file.mimetype) || isCsvName) {
      cb(null, true);
    } else {
      cb(new AppError('Only CSV files are accepted for lead imports.', 400));
    }
  },
});
