import { buildApp } from "./app.js";
import { config } from "./config.js";
import { openDb } from "./db.js";
import { prepareStorage } from "./storage.js";

const { db, close } = await openDb(config.databaseUrl, config.dataDir);
await prepareStorage();
const app = await buildApp(db, { logger: config.production });

await app.listen({ port: config.port, host: "0.0.0.0" });
console.log(`Sajj backend on http://localhost:${config.port}`);
console.log(`  data:  ${config.databaseUrl ? "Postgres" : `${config.dataDir} (this computer only)`}`);
console.log(`  audio: ${!config.keepAudio ? "not kept" : config.supabaseUrl && config.supabaseKey ? "Supabase storage" : `${config.dataDir}/audio (this computer only)`}`);
if (!config.adminPassword) console.warn("  ADMIN_PASSWORD is empty, so nobody can sign in to admin. Run `npm run setup`.");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(close).then(() => process.exit(0));
  });
}
