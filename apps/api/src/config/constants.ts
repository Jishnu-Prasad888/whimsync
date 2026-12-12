import { CHUNK_SIZE } from "@whimsync/core";

// Plain text at or under one chunk skips the chunking engine.
export const FAST_PATH_CHAR_LIMIT = CHUNK_SIZE;
