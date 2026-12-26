import mongoose from 'mongoose';

const commentarySchema = new mongoose.Schema(
  {
    // Short deterministic hash of the ball details (innings, over, ballInOver, runs, extraType, isLegal, wicket, batter, bowler).
    _id: {
      type: String,
      required: true,
      trim: true,
    },
    text: {
      type: String,
      required: true,
      maxlength: 220,
    },
  },
  {
    versionKey: false,
  }
);

export const Commentary =
  mongoose.models.Commentary || mongoose.model('Commentary', commentarySchema);
