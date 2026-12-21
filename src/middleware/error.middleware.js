import { env } from '../config/env.js';
import { sendError } from '../utils/apiResponse.js';

export function notFoundHandler(req, res) {
  return sendError(res, `API endpoint not found: ${req.method} ${req.originalUrl}`, 404);
}

export function globalErrorHandler(err, _req, res, _next) {
  // Handle malformed JSON bodies
  if (err?.type === 'entity.parse.failed') {
    return sendError(res, 'Malformed JSON request body.', 400);
  }

  // Handle Mongoose invalid ObjectId
  if (err?.name === 'CastError') {
    return sendError(res, `Invalid identifier format for ${err.path || 'resource'}.`, 400);
  }

  // Handle Mongoose duplicate key errors (11000)
  if (err?.code === 11000) {
    const field = Object.keys(err.keyPattern || {})[0] || 'record';
    return sendError(res, `A record with this ${field} already exists.`, 409);
  }

  // Handle Mongoose schema validation errors
  if (err?.name === 'ValidationError') {
    const details = Object.values(err.errors || {}).map((e) => ({
      path: e.path,
      message: e.message,
    }));
    return sendError(res, details[0]?.message || 'Validation failed.', 400, details);
  }

  // Handle Multer upload limits
  if (err?.name === 'MulterError') {
    return sendError(res, err.message || 'File upload failed.', 400);
  }

  const statusCode = err?.statusCode || 500;
  const message =
    err?.isOperational || !env.isProduction
      ? err?.message || 'Internal server error'
      : 'An unexpected internal error occurred.';

  if (!err?.isOperational && env.nodeEnv !== 'test') {
    console.error('[Sosapient API Error]', err);
  }

  return sendError(res, message, statusCode, err?.details);
}
