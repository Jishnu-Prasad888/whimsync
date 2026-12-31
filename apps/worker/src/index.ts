import { db } from "@whimsync/db";
import { chunkerWorker, closeChunkerWorker } from "./consumers/chunkerConsumer";
import {
  closeConsolidationWorker,
  consolidationWorker,
} from "./consumers/consolidationConsumer";
import {
  closeStorageSweepWorker,
  scheduleStorageSweep,
  storageSweepWorker,
} from "./consumers/storageSweepConsumer";
import {
  closeWebhookWorker,
  scheduleWebhooks,
  webhookWorker,
} from "./consumers/webhookConsumer";

console.log(
  "Whimsync BullMQ Worker initialized with shared DB client:",
  !!db,
  "| Consolidation Worker:",
  consolidationWorker.name,
  "| Chunker Worker:",
  chunkerWorker.name,
  "| Storage Sweep Worker:",
  storageSweepWorker.name,
  "| Webhook Worker:",
  webhookWorker.name,
);

scheduleStorageSweep().catch((err) => {
  console.error("[Worker] Failed to schedule the storage sweep:", err);
});

scheduleWebhooks().catch((err) => {
  console.error("[Worker] Failed to schedule webhooks:", err);
});

async function gracefulShutdown(signal: string) {
  console.log(`\n[Worker] Received ${signal}. Starting graceful shutdown...`);
  try {
    await closeChunkerWorker();
    await closeConsolidationWorker();
    await closeStorageSweepWorker();
    await closeWebhookWorker();
    await db.$client.end();
    console.log("[Worker] Graceful shutdown completed successfully.");
    process.exit(0);
  } catch (err) {
    console.error("[Worker] Error during graceful shutdown:", err);
    process.exit(1);
  }
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
