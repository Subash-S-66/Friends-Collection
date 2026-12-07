/**
 * Centralized Express error handler.
 * Sanitizes internal database, validation, and runtime errors so stack traces,
 * DB connection strings, or collection schemas are never exposed to clients.
 */
const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  const isProd = process.env.NODE_ENV === 'production';

  // Log safe summary server-side (never dump req.body / headers / secrets)
  if (isProd) {
    console.error(`[API Error] ${req.method} ${req.originalUrl} -> ${err.name || 'Error'}: ${err.message}`);
  } else {
    console.error('[Error]', err.name, err.message);
  }

  // Malformed JSON payload from body-parser
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ message: 'Invalid JSON request payload.' });
  }

  // Mongoose Validation Error
  if (err.name === 'ValidationError') {
    const messages = Object.values(err.errors || {}).map((val) => val.message);
    return res.status(400).json({
      message: messages[0] || 'Validation failed.',
      errors: messages
    });
  }

  // Mongoose Bad ObjectId (CastError)
  if (err.name === 'CastError') {
    return res.status(400).json({ message: 'Invalid identifier format.' });
  }

  // Mongoose Duplicate Key Error
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0];
    const safeField = field && /^[a-zA-Z0-9_.]+$/.test(field) ? field.split('.').pop() : 'record';
    return res.status(409).json({
      message: `A ${safeField} with this value already exists.`
    });
  }

  // Multer File Upload Errors
  if (err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ message: 'File size too large. Maximum allowed size is 5MB.' });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ message: 'Too many files uploaded at once.' });
    }
    return res.status(400).json({ message: 'File upload validation failed.' });
  }

  // Custom upload filter / explicit client errors
  if (err.message && err.message.startsWith('Only raster image files')) {
    return res.status(400).json({ message: err.message });
  }

  // JWT Errors
  if (err.name === 'JsonWebTokenError') {
    return res.status(401).json({ message: 'Invalid authentication token.' });
  }
  if (err.name === 'TokenExpiredError') {
    return res.status(401).json({ message: 'Session token has expired.' });
  }

  const statusCode = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  const safeMessage =
    statusCode >= 500 && isProd
      ? 'An internal server error occurred. Please try again shortly.'
      : err.message || 'Internal Server Error';

  return res.status(statusCode).json({ message: safeMessage });
};

module.exports = errorHandler;
