/**
 * Request Validation Middleware (Engine 4)
 * 
 * Validates request payload properties against required schema definitions.
 * Returns 400 Bad Request with field-level error messages if validation fails.
 */

/**
 * Validates that all specified required fields are present and non-empty in req.body.
 * 
 * @param {Array<string>} requiredFields - List of required body field names
 */
function validateRequiredFields(requiredFields = []) {
  return (req, res, next) => {
    const missing = [];

    for (const field of requiredFields) {
      const val = req.body[field];
      if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
        missing.push(field);
      }
    }

    if (missing.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Missing or empty required field(s): ${missing.join(', ')}`,
        missingFields: missing
      });
    }

    next();
  };
}

/**
 * Rejects non-numeric route ids (e.g. /api/requests/abc) with 400 instead of
 * letting PostgreSQL throw an "invalid input syntax for integer" 500 error.
 *
 * @param {string} paramName - name of the route parameter, e.g. 'id' or 'requestId'
 */
function validateIdParam(paramName = 'id') {
  return (req, res, next) => {
    const raw = req.params[paramName];
    if (!/^\d{1,9}$/.test(String(raw || ''))) {
      return res.status(400).json({
        success: false,
        message: `Invalid ${paramName}: '${raw}'. A positive numeric id is required.`
      });
    }
    next();
  };
}

module.exports = {
  validateRequiredFields,
  validateIdParam
};
