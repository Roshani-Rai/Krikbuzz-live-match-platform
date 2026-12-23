import mongoose from 'mongoose';

const leaderboardScoreSchema = new mongoose.Schema(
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
    points: {
      type: Number,
      default: 0,
      required: true,
    },
    correctCount: {
      type: Number,
      default: 0,
      required: true,
    },
    adjacentCount: {
      type: Number,
      default: 0,
      required: true,
    },
    predictionsScored: {
      type: Number,
      default: 0,
      required: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

leaderboardScoreSchema.index({ matchId: 1, userId: 1 }, { unique: true });
leaderboardScoreSchema.index({ matchId: 1, points: -1, correctCount: -1, updatedAt: 1 });

export const LeaderboardScore =
  mongoose.models.LeaderboardScore ||
  mongoose.model('LeaderboardScore', leaderboardScoreSchema);
