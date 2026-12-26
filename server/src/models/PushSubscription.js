import mongoose from 'mongoose';

const pushSubscriptionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'User',
    },
    matchId: {
      type: String,
      required: true,
      ref: 'Match',
    },
    endpoint: {
      type: String,
      required: true,
      trim: true,
    },
    keys: {
      p256dh: {
        type: String,
        required: true,
      },
      auth: {
        type: String,
        required: true,
      },
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

// Enforces unique subscription per user and endpoint at the database level.
pushSubscriptionSchema.index({ userId: 1, endpoint: 1 }, { unique: true });

// Supports fast subscriber lookup when a wicket falls in a match.
pushSubscriptionSchema.index({ matchId: 1 });

// Supports fast cleanup of subscriptions inactive for more than 7 days.
pushSubscriptionSchema.index({ updatedAt: 1 });

export const PushSubscription =
  mongoose.models.PushSubscription ||
  mongoose.model('PushSubscription', pushSubscriptionSchema);
