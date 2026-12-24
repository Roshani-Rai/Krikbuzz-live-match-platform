import { OAuth2Client } from 'google-auth-library';
import { getGoogleClientId } from '../config.js';

let customVerifier = null;

export function setCustomGoogleVerifier(fn) {
  customVerifier = fn;
}

export function resetCustomGoogleVerifier() {
  customVerifier = null;
}

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Verifies a Google ID token strictly on the server using google-auth-library
 * with GOOGLE_CLIENT_ID as the audience. Never logs the token.
 */
export async function verifyGoogleCredential(credential, { clientId = getGoogleClientId() } = {}) {
  if (!clientId) {
    throw makeHttpError(503, 'Google sign-in is not configured on the server.');
  }

  let payload;
  try {
    if (customVerifier) {
      payload = await customVerifier(credential, clientId);
    } else {
      const client = new OAuth2Client(clientId);
      const ticket = await client.verifyIdToken({
        idToken: credential,
        audience: clientId,
      });
      payload = ticket.getPayload();
    }
  } catch {
    throw makeHttpError(401, 'Invalid Google token.');
  }

  if (!payload || typeof payload.sub !== 'string' || !payload.sub.trim()) {
    throw makeHttpError(401, 'Invalid Google token.');
  }
  if (typeof payload.email !== 'string' || !payload.email.trim()) {
    throw makeHttpError(401, 'Google account email is missing.');
  }
  if (payload.email_verified !== true) {
    throw makeHttpError(401, 'Google email is not verified.');
  }

  const email = payload.email.trim().toLowerCase();
  const fallbackName = email.split('@')[0] || 'Fan';
  const name =
    typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim().slice(0, 100)
      : fallbackName.slice(0, 100);

  return {
    googleId: payload.sub.trim(),
    email,
    name,
    emailVerified: true,
  };
}
