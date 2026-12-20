import { connectDatabase, disconnectDatabase } from '../src/config/db.js';
import { seedDatabaseIfEmpty } from '../src/services/seed.service.js';

async function run() {
  console.log('[Vantage Seed] Connecting to MongoDB...');
  await connectDatabase();
  await seedDatabaseIfEmpty();
  console.log('[Vantage Seed] MongoDB seeding complete.');
  await disconnectDatabase();
}

run().catch(async (err) => {
  console.error('[Vantage Seed] Error:', err);
  await disconnectDatabase();
  process.exit(1);
});
