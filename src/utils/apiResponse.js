export function sendSuccess(res, data = null, { statusCode = 200, message = 'Success', pagination } = {}) {
  const payload = {
    success: true,
    message,
    data,
  };
  if (pagination) {
    payload.pagination = pagination;
  }
  return res.status(statusCode).json(payload);
}

export function sendError(res, error = 'Internal server error', statusCode = 500, details = undefined) {
  const payload = {
    success: false,
    error,
  };
  if (
    details &&
    (Array.isArray(details)
      ? details.length > 0
      : typeof details === 'object' && Object.keys(details).length > 0)
  ) {
    payload.details = details;
  }
  return res.status(statusCode).json(payload);
}
