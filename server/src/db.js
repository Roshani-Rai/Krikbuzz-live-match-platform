import mongoose from 'mongoose';

export async function connectDB(uri) {
  if (!uri || !uri.trim()) {
    throw new Error(
      'MongoDB connection failed: MONGODB_URI is missing. Copy .env.example to .env and set MONGODB_URI.'
    );
  }

  try {
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
    });
    return mongoose.connection;
  } catch (err) {
    throw new Error(
      `MongoDB connection failed: could not connect to the database. Check MONGODB_URI and confirm MongoDB is running. (${err.message})`
    );
  }
}

export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
