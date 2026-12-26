import mongoose from 'mongoose';

const matchSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
      trim: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    teamA: {
      type: String,
      required: true,
      trim: true,
    },
    teamB: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ['live', 'completed'],
      default: 'live',
      required: true,
    },
    oversPerInnings: {
      type: Number,
      default: 2,
      min: 1,
      required: true,
    },
    // Atomic counter incremented via findOneAndUpdate + $inc for gap-free unique seq numbers.
    lastSeq: {
      type: Number,
      default: 0,
      min: 0,
      required: true,
    },
    cycle: {
      type: Number,
      default: 1,
      min: 1,
      required: true,
    },
    innings: {
      type: Number,
      enum: [1, 2],
      default: 1,
      required: true,
    },
    runningTotals: {
      runs: { type: Number, default: 0 },
      wickets: { type: Number, default: 0 },
      legalBalls: { type: Number, default: 0 },
    },
  },
  {
    timestamps: true,
  }
);

matchSchema.index({ status: 1 });

export function toPublicMatch(match) {
  return {
    id: match._id,
    _id: match._id,
    title: match.title,
    teamA: match.teamA,
    teamB: match.teamB,
    status: match.status,
    oversPerInnings: match.oversPerInnings,
    lastSeq: match.lastSeq,
    cycle: match.cycle,
    innings: match.innings,
    createdAt: match.createdAt,
    updatedAt: match.updatedAt,
  };
}

export const Match = mongoose.models.Match || mongoose.model('Match', matchSchema);
