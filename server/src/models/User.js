import mongoose from 'mongoose';

const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    role: {
      type: String,
      enum: ['fan', 'admin'],
      default: 'fan',
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

// Unique index on lowercase email so duplicate accounts are rejected at the DB level.
userSchema.index({ email: 1 }, { unique: true });

export function toPublicUser(user) {
  return {
    id: user._id.toString(),
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.createdAt,
  };
}

userSchema.set('toJSON', {
  transform(_doc, ret) {
    return {
      id: ret._id.toString(),
      email: ret.email,
      name: ret.name,
      role: ret.role,
      createdAt: ret.createdAt,
    };
  },
});

export const User = mongoose.models.User || mongoose.model('User', userSchema);
