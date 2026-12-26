import mongoose from 'mongoose';

const EXTRA_ENCODE = {
  none: 'n',
  wide: 'w',
  'no-ball': 'nb',
  bye: 'b',
  n: 'n',
  w: 'w',
  nb: 'nb',
  b: 'b',
};

const EXTRA_DECODE = {
  n: 'none',
  w: 'wide',
  nb: 'no-ball',
  b: 'bye',
  none: 'none',
  wide: 'wide',
  'no-ball': 'no-ball',
  bye: 'bye',
};

export function encodeExtraType(value) {
  return EXTRA_ENCODE[value] || 'n';
}

export function decodeExtraType(value) {
  return EXTRA_DECODE[value] || 'none';
}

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
    // Compact enum codes in MongoDB ('n','w','nb','b'); decoded to full contract strings in toPublicBall().
    extraType: {
      type: String,
      enum: ['n', 'w', 'nb', 'b'],
      default: 'n',
      set: encodeExtraType,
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
    // Short key referencing the deduplicated Commentary collection (replaces inline commentary text).
    commentaryKey: {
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

// Keep ONLY the two needed indexes to minimize free-tier storage and write overhead:
// 1. Unique (matchId, seq) for gap-free replay and duplicate prevention.
ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });

// 2. createdAt for fast time-based retention cleanup without collection scans.
ballSchema.index({ createdAt: 1 });

export function toPublicBall(ball, commentaryLookup = null) {
  let commentary = null;
  if (ball.commentary) {
    // Backwards-compatible read for legacy documents that stored inline commentary text.
    commentary = ball.commentary;
  } else if (ball.commentaryKey && commentaryLookup) {
    commentary =
      typeof commentaryLookup.get === 'function'
        ? commentaryLookup.get(ball.commentaryKey) || null
        : commentaryLookup[ball.commentaryKey] || null;
  }

  return {
    matchId: ball.matchId,
    seq: ball.seq,
    cycle: ball.cycle,
    innings: ball.innings,
    over: ball.over,
    ballInOver: ball.ballInOver,
    runs: ball.runs,
    extraType: decodeExtraType(ball.extraType),
    isLegal: ball.isLegal,
    wicket: ball.wicket,
    batter: ball.batter,
    bowler: ball.bowler,
    commentary,
    createdAt: ball.createdAt,
  };
}

export const Ball = mongoose.models.Ball || mongoose.model('Ball', ballSchema);
