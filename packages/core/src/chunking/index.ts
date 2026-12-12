// Maximum characters per chunk produced by the worker's splitters. The API's
// fast path (FAST_PATH_CHAR_LIMIT) stores text up to this size as one chunk,
// so both sides must read this single value.
export const CHUNK_SIZE = 1200;
