import mongoose from 'mongoose';

const inningsSummarySchema = new mongoose.Schema(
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
    status: {
      type: String,
      enum: ['pending', 'ready'],
      default: 'pending',
      required: true,
    },
    highlights: {
      type: [String],
      default: [],
    },
    facts: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    source: {
      type: String,
      enum: ['groq', 'mock', 'template', null],
      default: null,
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

// Guarantees at most one summary per match, cycle, and innings even across multiple instances.
inningsSummarySchema.index({ matchId: 1, cycle: 1, innings: 1 }, { unique: true });

// Supports fast lookup of the latest completed summary for an innings.
inningsSummarySchema.index({ matchId: 1, innings: 1, status: 1, cycle: -1, createdAt: -1 });

// Supports retention cleanup queries on older summaries (latest summary per match is always kept).
inningsSummarySchema.index({ matchId: 1, createdAt: -1 });

export function toPublicSummary(doc) {
  return {
    matchId: doc.matchId,
    cycle: doc.cycle,
    innings: doc.innings,
    highlights: doc.highlights || [],
    facts: doc.facts || {},
    source: doc.source || 'template',
    createdAt: doc.createdAt,
  };
}

export const InningsSummary =
  mongoose.models.InningsSummary || mongoose.model('InningsSummary', inningsSummarySchema);
