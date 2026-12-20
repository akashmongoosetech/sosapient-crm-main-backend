import { sanitizeNoSqlPayload } from '../utils/sanitize.js';

export function noSqlSanitizeMiddleware(req, _res, next) {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizeNoSqlPayload(req.body);
  }
  if (req.params && typeof req.params === 'object') {
    req.params = sanitizeNoSqlPayload(req.params);
  }
  if (req.query && typeof req.query === 'object') {
    const sanitizedQuery = sanitizeNoSqlPayload(req.query);
    for (const key of Object.keys(req.query)) {
      if (!(key in sanitizedQuery)) {
        delete req.query[key];
      } else {
        req.query[key] = sanitizedQuery[key];
      }
    }
  }
  next();
}
