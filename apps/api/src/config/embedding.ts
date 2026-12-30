import { assertEmbeddingConfig } from "@whimsync/ai";

// Search embeds queries. Fail at startup rather than answer every search
// degraded. Tests stub the embedding call and need no key.
if (process.env.NODE_ENV !== "test") {
  assertEmbeddingConfig();
}
