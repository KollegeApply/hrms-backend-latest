// Google Sign-In helpers: verifies the ID token the Google button gives the
// frontend, and reads which login methods this environment allows.
//
// Env:
//   GOOGLE_CLIENT_ID        OAuth Web client ID (same value as the frontend's)
//   GOOGLE_ALLOWED_DOMAINS  optional, comma separated, e.g. kollegeapply.com,sportsdunia.com
//   PASSWORD_LOGIN_ENABLED  "false" turns off email/password login (production);
//                           anything else keeps it on (staging, local)
const axios = require('axios');
const jwt = require('jsonwebtoken');
const { default: httpStatus } = require('http-status');
const ApiError = require('./ApiError');

const CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';
const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

// Strips straight and curly quotes that sneak in when values are copy-pasted
const clean = (v) =>
  String(v || '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();

const googleClientId = () => clean(process.env.GOOGLE_CLIENT_ID);

const allowedDomains = () =>
  clean(process.env.GOOGLE_ALLOWED_DOMAINS)
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

const isPasswordLoginEnabled = () =>
  clean(process.env.PASSWORD_LOGIN_ENABLED).toLowerCase() !== 'false';

const isGoogleLoginEnabled = () => Boolean(googleClientId());

const loginOptions = () => ({
  passwordLogin: isPasswordLoginEnabled(),
  googleLogin: isGoogleLoginEnabled(),
});

// Google rotates its signing keys; cache them for as long as Google says.
let certCache = { certs: null, expiresAt: 0 };

const getGoogleCerts = async () => {
  if (certCache.certs && Date.now() < certCache.expiresAt) return certCache.certs;
  const res = await axios.get(CERTS_URL, { timeout: 10000 });
  const maxAge = Number((/max-age=(\d+)/.exec(res.headers?.['cache-control'] || '') || [])[1]) || 3600;
  certCache = { certs: res.data, expiresAt: Date.now() + maxAge * 1000 };
  return res.data;
};

/**
 * Verify a Google ID token and return its verified, lower-cased email.
 * Throws ApiError when the token is invalid, not for this app, or the
 * email is unverified or outside GOOGLE_ALLOWED_DOMAINS.
 */
const verifyGoogleIdToken = async (idToken) => {
  const clientId = googleClientId();
  if (!clientId) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Google sign-in is not set up.');
  }
  if (!idToken || typeof idToken !== 'string') {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Google credential is missing.');
  }

  const decoded = jwt.decode(idToken, { complete: true });
  const kid = decoded?.header?.kid;
  if (!kid) throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid Google credential.');

  let certs = await getGoogleCerts();
  if (!certs[kid]) {
    // Keys may have rotated since we cached them.
    certCache = { certs: null, expiresAt: 0 };
    certs = await getGoogleCerts();
  }
  const cert = certs[kid];
  if (!cert) throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid Google credential.');

  let payload;
  try {
    payload = jwt.verify(idToken, cert, {
      algorithms: ['RS256'],
      audience: clientId,
      issuer: ISSUERS,
    });
  } catch (err) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Google sign-in failed or expired. Please try again.');
  }

  const email = String(payload?.email || '').toLowerCase();
  if (!email || payload.email_verified !== true) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Your Google email is not verified.');
  }

  const domains = allowedDomains();
  if (domains.length && !domains.includes(email.split('@')[1])) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Please sign in with your company Google account.');
  }

  return email;
};

module.exports = {
  verifyGoogleIdToken,
  isPasswordLoginEnabled,
  isGoogleLoginEnabled,
  loginOptions,
};
