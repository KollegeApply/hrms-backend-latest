// src/server.js
const express = require('express');
const path = require('path');
const app = express();
const cors = require('cors');
const multer = require('multer');
const helmet = require('helmet'); // Security middleware
const compression = require('compression'); // Compress responses
const pinoHttp = require('pino-http'); // Optional: structured logging
const { logger } = require('./config/logger'); // Correctly destructure the logger
const { randomUUID } = require('crypto');

// Security Middleware
app.use(helmet());

// Enable CORS - configure origins properly for production
app.use(cors());
app.options('*', cors()); // enable pre-flight requests
app.use(
  pinoHttp({
    logger,
    genReqId: function (req, res) {
      const existingID = req.id ?? req.headers['x-request-id'];
      if (existingID) return existingID;
      const id = randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
  })
);

// Parsing Middleware
// Increase body size limits to safely handle large biometric payloads from eSSL devices
app.use(
  express.json({
    limit: '1mb', // Default ~100kb; eSSL can easily send 300kb+ payloads
  })
); // Parse JSON bodies
app.use(
  express.urlencoded({
    extended: true,
    limit: '1mb',
  })
); // Parse URL-encoded bodies

// File Upload Middleware (if needed, configure storage/limits)
// app.use(multer().any()); // Accepts any file uploads - BE CAREFUL IN PRODUCTION

// Compression Middleware
app.use(compression());

// Dev only: serve locally-stored attachments at /uploads
if (process.env.STORAGE_PROVIDER === 'local') {
  app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));
}

// Optional: Request Logging Middleware (after static files, before routes)
// app.use(pinoHttp({ logger }));

// Export the app instance
module.exports = { app };
