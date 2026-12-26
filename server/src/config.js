export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || !secret.trim()) {
    throw new Error('JWT_SECRET environment variable is not set. Add it to your .env file.');
  }
  return secret;
}

export function getJwtExpiresIn() {
  const raw = (process.env.JWT_EXPIRES_IN || '').trim();
  return raw || '24h';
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

export function isSingleInstance() {
  const raw = (process.env.SINGLE_INSTANCE || '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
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

export function getBallRetentionHours() {
  const parsed = Number.parseFloat((process.env.BALL_RETENTION_HOURS || '168').trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 168;
}

export function getAutoReplayMaxBalls() {
  const parsed = Number.parseInt((process.env.AUTO_REPLAY_MAX_BALLS || '600').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 600;
}

export function getReplayMaxBalls() {
  const parsed = Number.parseInt((process.env.REPLAY_MAX_BALLS || '50').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 50;
}

export function getNotificationRetentionHours() {
  const parsed = Number.parseFloat((process.env.NOTIFICATION_RETENTION_HOURS || '48').trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 48;
}

export function getChatRetentionHours() {
  const parsed = Number.parseFloat((process.env.CHAT_RETENTION_HOURS || '24').trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24;
}

export function getDbSizeLimitMb() {
  const parsed = Number.parseFloat((process.env.DB_SIZE_LIMIT_MB || '512').trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 512;
}

export function getAppUrl() {
  const raw = (process.env.APP_URL || '').trim();
  if (raw) {
    return raw.replace(/\/+$/, '');
  }
  return `http://localhost:${getPort()}`;
}

export function getSmtpConfig() {
  const parsedPort = Number.parseInt((process.env.SMTP_PORT || '2525').trim(), 10);
  return {
    host: (process.env.SMTP_HOST || '').trim(),
    port: Number.isNaN(parsedPort) || parsedPort <= 0 ? 2525 : parsedPort,
    user: (process.env.SMTP_USER || '').trim(),
    pass: (process.env.SMTP_PASS || '').trim(),
    from: (process.env.EMAIL_FROM || '').trim(),
  };
}
