const { ApiError } = require('../utils/ApiError');

/**
 * Zod request validation middleware.
 *
 * Explicitly checks whether req.body is missing/undefined so clients receive a
 * clear diagnostic (e.g. missing Content-Type: application/json) instead of a
 * confusing "expected object, received undefined" Zod error.
 */
function validate(schema, source = 'body', message = 'Validation failed') {
  return function validateMiddleware(req, _res, next) {
    const target = req[source];

    if (source === 'body' && (target === undefined || target === null)) {
      return next(
        ApiError.badRequest(
          message,
          {
            formErrors: [
              'Request body is missing. Send a valid JSON body with header Content-Type: application/json.',
            ],
            fieldErrors: {},
          },
          'MISSING_BODY'
        )
      );
    }

    const result = schema.safeParse(target);
    if (!result.success) {
      return next(
        ApiError.badRequest(message, result.error.flatten(), 'VALIDATION_ERROR')
      );
    }

    req[source] = result.data;
    return next();
  };
}

module.exports = { validate };
