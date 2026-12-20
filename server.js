import http from 'http';
import { createApp } from './src/app.js';
import { connectDatabase, disconnectDatabase } from './src/config/db.js';
import { env } from './src/config/env.js';
import { closeSocketServer, initSocketServer } from './src/realtime/socket.js';
import { bootstrapInitialAdmin } from './src/services/adminBootstrap.service.js';

async function startServer() {
  try {
    await connectDatabase();
    await bootstrapInitialAdmin();
    const app = createApp();
    const httpServer = http.createServer(app);
    initSocketServer(httpServer);

    const server = httpServer.listen(env.port, () => {
      console.log(
        `[Sosapient CRM Backend] API & Socket.IO listening on http://localhost:${env.port}/api/v1 (${env.nodeEnv})`
      );
    });

    const gracefulShutdown = async (signal) => {
      console.log(`[Sosapient CRM Backend] Received ${signal}. Closing HTTP, Socket.IO, and MongoDB...`);
      await closeSocketServer().catch(() => {});
      server.close(async () => {
        await disconnectDatabase();
        process.exit(0);
      });
    };

    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  } catch (err) {
    console.error('[Sosapient CRM Backend] Failed to start server:', err.message);
    process.exit(1);
  }
}

startServer();
