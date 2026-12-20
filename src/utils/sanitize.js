/**
 * Recursively strips MongoDB operator keys (starting with "$" or containing ".")
 * and prototype pollution keys ("__proto__", "constructor", "prototype")
 * from untrusted request objects to prevent NoSQL operator injection.
 */
export function sanitizeNoSqlPayload(input) {
  if (input === null || input === undefined) return input;
  if (Array.isArray(input)) {
    return input.map((item) => sanitizeNoSqlPayload(item));
  }
  if (typeof input === 'object' && !(input instanceof Date)) {
    const clean = {};
    for (const [key, value] of Object.entries(input)) {
      if (
        key.startsWith('$') ||
        key.includes('.') ||
        key === '__proto__' ||
        key === 'constructor' ||
        key === 'prototype'
      ) {
        continue;
      }
      clean[key] = sanitizeNoSqlPayload(value);
    }
    return clean;
  }
  return input;
}
