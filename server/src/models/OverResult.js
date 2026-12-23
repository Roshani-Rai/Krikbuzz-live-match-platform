import mongoose from 'mongoose';
import { VALID_BUCKETS } from './Prediction.js';

const overResultSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      ref: 'Match',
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
    runs: {
      type: Number,
      required: true,
      min: 0,
    },
    bucket: {
      type: String,
      enum: VALID_BUCKETS,
      required: true,
    },
    // Claimed atomically via findOneAndUpdate({ scored: false }, { $set: { scored: true } })
    // so only a single execution awards points for this over.
    scored: {
      type: Boolean,
      default: false,
      required: true,
    },
    scoredAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

overResultSchema.index({ matchId: 1, cycle: 1, innings: 1, over: 1 }, { unique: true });

export const OverResult =
  mongoose.models.OverResult || mongoose.model('OverResult', overResultSchema);
