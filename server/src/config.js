export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || !secret.trim()) {
    throw new Error('JWT_SECRET environment variable is not set. Add it to your .env file.');
  }
  return secret;
}

export function getAdminEmail() {
  return (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
}

export function getMongoUri() {
  return (process.env.MONGODB_URI || '').trim();
}

export function getRedisUrl() {
  return (process.env.REDIS_URL || '').trim();
}

export function getInstanceId() {
  return (process.env.INSTANCE_ID || `instance-${process.pid}`).trim();
}

export function getVapidConfig() {
  return {
    publicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
    privateKey: (process.env.VAPID_PRIVATE_KEY || '').trim(),
    subject: (process.env.VAPID_SUBJECT || '').trim(),
  };
}

export function getGoogleClientId() {
  return (process.env.GOOGLE_CLIENT_ID || '').trim();
}

export function getPort() {
  const parsed = Number.parseInt(process.env.PORT || '5000', 10);
  return Number.isNaN(parsed) || parsed <= 0 ? 5000 : parsed;
}
