import mongoose from 'mongoose';

export const VALID_BUCKETS = ['0-5', '6-10', '11+'];

const predictionSchema = new mongoose.Schema(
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
    cycle: {
      type: Number,
      required: true,
      min: 1,
    },
    innings: {
      type: Number,
      enum: [1, 2],
      required: true,
    },
    over: {
      type: Number,
      required: true,
      min: 0,
    },
    bucket: {
      type: String,
      enum: VALID_BUCKETS,
      required: true,
    },
    scored: {
      type: Boolean,
      default: false,
      required: true,
    },
    actualRuns: {
      type: Number,
      default: null,
    },
    actualBucket: {
      type: String,
      enum: [...VALID_BUCKETS, null],
      default: null,
    },
    pointsAwarded: {
      type: Number,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

// Enforces exactly one prediction per fan per over per innings per cycle at the database level.
predictionSchema.index(
  { matchId: 1, userId: 1, cycle: 1, innings: 1, over: 1 },
  { unique: true }
);

// Supports fast scoring lookup when an over finishes.
predictionSchema.index({ matchId: 1, cycle: 1, innings: 1, over: 1 });

// Supports fast retention cleanup of already-scored predictions older than the window.
predictionSchema.index({ matchId: 1, scored: 1, createdAt: 1 });

export function toPublicPrediction(pred) {
  return {
    id: pred._id.toString(),
    matchId: pred.matchId,
    userId: pred.userId.toString(),
    userName: pred.userName,
    cycle: pred.cycle,
    innings: pred.innings,
    over: pred.over,
    bucket: pred.bucket,
    scored: pred.scored,
    actualRuns: pred.actualRuns,
    actualBucket: pred.actualBucket,
    pointsAwarded: pred.pointsAwarded,
    createdAt: pred.createdAt,
  };
}

export const Prediction =
  mongoose.models.Prediction || mongoose.model('Prediction', predictionSchema);
