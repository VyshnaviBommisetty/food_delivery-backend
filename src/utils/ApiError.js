class ApiError extends Error {
  constructor(statusCode, message, errors = null, code = null) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.errors = errors;
    this.code = code;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }

  static badRequest(message, errors = null, code = 'BAD_REQUEST') {
    return new ApiError(400, message, errors, code);
  }

  static unauthorized(message = 'Authentication required', code = 'UNAUTHORIZED') {
    return new ApiError(401, message, null, code);
  }

  static forbidden(message = 'Access denied', code = 'FORBIDDEN') {
    return new ApiError(403, message, null, code);
  }

  static notFound(message = 'Resource not found', code = 'NOT_FOUND') {
    return new ApiError(404, message, null, code);
  }

  static conflict(message, code = 'CONFLICT', errors = null) {
    return new ApiError(409, message, errors, code);
  }

  static gone(message, code = 'GONE') {
    return new ApiError(410, message, null, code);
  }

  static unprocessable(message, errors = null, code = 'UNPROCESSABLE_ENTITY') {
    return new ApiError(422, message, errors, code);
  }

  static internal(message = 'Internal server error', code = 'INTERNAL_ERROR') {
    return new ApiError(500, message, null, code);
  }
}

module.exports = { ApiError };
