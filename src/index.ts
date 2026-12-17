import "dotenv/config";
import { createClient, registerConnectionLogging, startBot } from "./bot.js";
import { registerCommands } from "./commands.js";
import { startControlServer } from "./control.js";
import { testConnection } from "./db.js";
import { ensureServerTables } from "./servers.js";
import { captureConsole, ensureTelemetryTables, startTelemetry } from "./telemetry.js";
import { ensureTables, startTracker } from "./tracker.js";
import { startWebhookServer } from "./webhook.js";

async function main(): Promise<void> {
  captureConsole();
  for (const name of ["DISCORD_BOT_TOKEN", "STEAM_API_KEY", "DATABASE_URL"]) {
    if (!process.env[name]) {
      console.error(`${name} environment variable is not set`);
      process.exit(1);
    }
  }

  // Nothing works without the database, so fail and let Docker restart us.
  await testConnection();
  await ensureTables();
  await ensureServerTables();
  await ensureTelemetryTables();
  startTelemetry();

  const client = createClient();
  registerConnectionLogging(client);
  registerCommands(client);
  await startBot(client, process.env.DISCORD_BOT_TOKEN!);
  startTracker(client);
  startControlServer(client);
  startWebhookServer(client).catch((err) => {
    console.error(`[webhook] failed to start: ${err instanceof Error ? err.message : err}`);
  });
}

process.on("unhandledRejection", (reason) => {
  console.error("[unhandled rejection]", reason);
});

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
