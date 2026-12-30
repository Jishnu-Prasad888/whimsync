# Whimsync Retrieval (`@whimsync/retrieval`)

Hybrid search over memory claims and chunks, and the embedding client. Used by `apps/api` (memory search), `apps/worker` (prior-claim retrieval and indexing) and `whimsync-evals`.

## How search works

`searchMemories()` in [`src/search.ts`](src/search.ts):

1. **Prepare:** `searchQueryText()` turns the query into BM25 terms, and one embedding is requested (5 s timeout).
2. **Search:** four searches run in parallel, vector (HNSW) and BM25 (ParadeDB) over both claims and chunks, 50 rows each.
3. **Fuse:** the two vector lists are joined by cosine distance, then reciprocal rank fusion (k = 60) combines three lists: vector, claim BM25 and chunk BM25.
4. **Load:** rows are loaded and rechecked, outdated chunks are dropped, equal scores are ordered by similarity and then claims before chunks, and the list is cut to `limit`.

If the embedding fails, only BM25 runs and the response has `degraded: true`. With no keywords either, it throws `SearchUnavailableError`.

## Outdated facts

A chunk is looked up through `evidence` to find the claims taken from it. Claims that are `superseded`, `retracted`, `expired` or past `forget_after` are outdated.

| Claims citing the chunk | Result |
|---|---|
| All outdated | Dropped |
| Some outdated | Kept, with `hasOutdatedFacts: true` |
| None outdated, or no claims | Kept |

This covers cited chunks only. Another chunk that repeats an outdated fact is still returned.

## Tests

Tests need the Postgres from `docker-compose.yml`, but no Gemini key.

```bash
bun run test:retrieval   # from the repository root
```
