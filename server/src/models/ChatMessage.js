import mongoose from 'mongoose';

const chatMessageSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      ref: 'Match',
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'User',
    },
    userName: {
      type: String,
      required: true,
      trim: true,
    },
    text: {
      type: String,
      required: true,
      maxlength: 1200, // Allows room for HTML-escaped entities from a 200-char input.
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

// Supports fast retrieval of the latest 50 messages for a match.
chatMessageSchema.index({ matchId: 1, createdAt: -1 });

// TTL index automatically deletes chat messages after CHAT_RETENTION_HOURS (default 24h).
const chatRetentionHours = Number.parseFloat((process.env.CHAT_RETENTION_HOURS || '24').trim());
const chatExpireSeconds = Math.max(
  60,
  Math.round((Number.isFinite(chatRetentionHours) && chatRetentionHours > 0 ? chatRetentionHours : 24) * 3600)
);
chatMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: chatExpireSeconds });

export function toPublicChatMessage(doc) {
  return {
    id: doc._id.toString(),
    matchId: doc.matchId,
    userId: doc.userId.toString(),
    userName: doc.userName,
    text: doc.text,
    createdAt: doc.createdAt,
  };
}

export const ChatMessage =
  mongoose.models.ChatMessage || mongoose.model('ChatMessage', chatMessageSchema);
