import mongoose from 'mongoose';

const ballSchema = new mongoose.Schema(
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
    ballInOver: {
      type: Number,
      required: true,
      min: 1,
    },
    runs: {
      type: Number,
      required: true,
      min: 0,
    },
    extraType: {
      type: String,
      enum: ['none', 'wide', 'no-ball', 'bye'],
      default: 'none',
      required: true,
    },
    isLegal: {
      type: Boolean,
      required: true,
    },
    wicket: {
      type: Boolean,
      default: false,
      required: true,
    },
    batter: {
      type: String,
      required: true,
      trim: true,
    },
    bowler: {
      type: String,
      required: true,
      trim: true,
    },
    commentary: {
      type: String,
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

// Guarantees duplicate seq numbers within a match are impossible at the database level.
ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });

// Supports fast per-cycle / per-innings scorecard lookups.
ballSchema.index({ matchId: 1, cycle: 1, innings: 1, seq: 1 });

// Supports fast retention queries filtering by matchId + cycle.
ballSchema.index({ matchId: 1, cycle: 1 });

// Supports fast time-based retention cleanup without scanning the collection.
ballSchema.index({ createdAt: 1 });

export function toPublicBall(ball) {
  return {
    matchId: ball.matchId,
    seq: ball.seq,
    cycle: ball.cycle,
    innings: ball.innings,
    over: ball.over,
    ballInOver: ball.ballInOver,
    runs: ball.runs,
    extraType: ball.extraType,
    isLegal: ball.isLegal,
    wicket: ball.wicket,
    batter: ball.batter,
    bowler: ball.bowler,
    commentary: ball.commentary || null,
    createdAt: ball.createdAt,
  };
}

export const Ball = mongoose.models.Ball || mongoose.model('Ball', ballSchema);
