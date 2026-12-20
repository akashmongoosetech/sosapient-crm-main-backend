import { AppError } from '../utils/AppError.js';

/**
 * Validates req[source] against a Zod schema and replaces req[source]
 * with strictly parsed data (preventing mass assignment).
 */
export function validateRequest(schema, source = 'body') {
  return (req, _res, next) => {
    const parsed = schema.safeParse(req[source]);
    if (!parsed.success) {
      const details = parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      return next(new AppError(details[0]?.message || 'Invalid request payload.', 400, details));
    }
    req[source] = parsed.data;
    return next();
  };
}
