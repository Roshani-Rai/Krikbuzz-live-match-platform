import mongoose from 'mongoose';

const wicketPushLogSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      ref: 'Match',
    },
    seq: {
      type: Number,
      required: true,
      min: 1,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'User',
    },
    createdAt: {
      type: Date,
      default: Date.now,
      required: true,
    },
  },
  {
    versionKey: false,
  }
);

// Guarantees at most one wicket push per user per wicket across all instances.
wicketPushLogSchema.index({ matchId: 1, seq: 1, userId: 1 }, { unique: true });

// TTL index automatically deletes sent notification dedupe records after NOTIFICATION_RETENTION_HOURS (default 48h).
const notificationRetentionHours = Number.parseFloat(
  (process.env.NOTIFICATION_RETENTION_HOURS || '48').trim()
);
const notificationExpireSeconds = Math.max(
  60,
  Math.round(
    (Number.isFinite(notificationRetentionHours) && notificationRetentionHours > 0
      ? notificationRetentionHours
      : 48) * 3600
  )
);
wicketPushLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: notificationExpireSeconds });

export const WicketPushLog =
  mongoose.models.WicketPushLog || mongoose.model('WicketPushLog', wicketPushLogSchema);
