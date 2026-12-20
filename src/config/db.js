import mongoose from 'mongoose';
import { env } from './env.js';

mongoose.set('strictQuery', true);

let memoryServer = null;
let connectionMode = 'external';
let connectPromise = null;

function isLocalMongoUri(uri) {
  return /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$|\?)/i.test(String(uri || '').trim());
}

async function resetMongooseState() {
  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  } catch {
    // Ignore disconnect cleanup error
  }
}

async function startEmbeddedMongo() {
  if (!memoryServer) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create({
      instance: {
        dbName: 'vantage_crm',
      },
    });
  }

  const embeddedUri = memoryServer.getUri('vantage_crm');
  connectionMode = 'embedded-mongodb';

  await mongoose.connect(embeddedUri, {
    autoIndex: true,
    serverSelectionTimeoutMS: 10000,
  });

  console.log(
    '[Vantage CRM MongoDB] Connected to embedded MongoDB engine (set MONGODB_URI to connect MongoDB Atlas or an external MongoDB cluster).'
  );
  return mongoose.connection;
}

export async function connectDatabase(uriOverride) {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (connectPromise) {
    return connectPromise;
  }

  connectPromise = (async () => {
    const explicitUri = (uriOverride || env.explicitMongodbUri || '').trim();
    const allowEmbeddedFallback = process.env.DISABLE_EMBEDDED_MONGO !== 'true';

    // 1. Try explicit MONGODB_URI first (e.g. MongoDB Atlas or user-supplied MongoDB)
    if (explicitUri) {
      const local = isLocalMongoUri(explicitUri);
      try {
        connectionMode = local ? 'local' : 'external';
        await mongoose.connect(explicitUri, {
          autoIndex: !env.isProduction,
          serverSelectionTimeoutMS: local ? 1200 : 6000,
        });
        console.log(`[Vantage CRM MongoDB] Connected to ${connectionMode} MongoDB.`);
        return mongoose.connection;
      } catch (err) {
        await resetMongooseState();
        if (!allowEmbeddedFallback) {
          throw err;
        }
        console.warn(
          `[Vantage CRM MongoDB] Could not reach configured MONGODB_URI (${err?.message || err}). Falling back to embedded MongoDB engine.`
        );
        return startEmbeddedMongo();
      }
    }

    // 2. Try local MongoDB (127.0.0.1:27017) quickly in case a local mongod is running
    try {
      connectionMode = 'local';
      await mongoose.connect(env.mongodbUri, {
        autoIndex: !env.isProduction,
        serverSelectionTimeoutMS: 800,
      });
      console.log('[Vantage CRM MongoDB] Connected to local MongoDB (127.0.0.1:27017).');
      return mongoose.connection;
    } catch (localErr) {
      await resetMongooseState();
      if (!allowEmbeddedFallback) {
        throw new Error(
          `Unable to connect to MongoDB. Set MONGODB_URI in your environment. (${localErr.message})`
        );
      }
    }

    // 3. Fallback to real embedded MongoDB engine when no external/local mongod is reachable
    return startEmbeddedMongo();
  })().finally(() => {
    connectPromise = null;
  });

  return connectPromise;
}

export async function disconnectDatabase() {
  await resetMongooseState();
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
}

export function getDatabaseHealth() {
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  const code = mongoose.connection.readyState;
  return {
    engine: 'mongodb',
    mode: connectionMode,
    state: states[code] || 'unknown',
    connected: code === 1,
    name: mongoose.connection.name || null,
  };
}
