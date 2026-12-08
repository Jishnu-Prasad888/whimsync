import { db } from "@whimsync/db";
import { chunkerWorker, closeChunkerWorker } from "./consumers/chunkerConsumer";
import {
  closeExtractionWorker,
  extractionWorker,
} from "./consumers/extractionConsumer";
import {
  closeStorageSweepWorker,
  scheduleStorageSweep,
  storageSweepWorker,
} from "./consumers/storageSweepConsumer";

console.log(
  "Whimsync BullMQ Worker initialized with shared DB client:",
  !!db,
  "| Extraction Worker:",
  extractionWorker.name,
  "| Chunker Worker:",
  chunkerWorker.name,
  "| Storage Sweep Worker:",
  storageSweepWorker.name,
);

scheduleStorageSweep().catch((err) => {
  console.error("[Worker] Failed to schedule the storage sweep:", err);
});

async function gracefulShutdown(signal: string) {
  console.log(`\n[Worker] Received ${signal}. Starting graceful shutdown...`);
  try {
    await closeExtractionWorker();
    await closeChunkerWorker();
    await closeStorageSweepWorker();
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
