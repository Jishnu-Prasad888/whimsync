# Whimsync Retrieval — Agent Coding Rules (`packages/retrieval`)

See [README.md](./README.md) for how search works.

- **Dependencies:** May import `@whimsync/core` and `@whimsync/db`, never `@whimsync/ai`, `@google/genai`, or `apps/*`. Callers inject `embedQuery` into `searchMemories`.
- **Workspace Isolation:** Every query filters by `workspace_id`, including the ones that load rows by id.
- **Index Use:** Vector queries repeat the partial index predicate, order by the bare `embedding <=> $query`, and run in `withIterativeScan`. BM25 queries order by `pdb.score(id)` with a limit. Check changes with `EXPLAIN ANALYZE` on realistic data.
- **Dreaming Shares This Code:** `vectorCandidateIds`, `bm25CandidateIds` and `reciprocalRankFusion` also pick the prior claims for consolidation. Changing their results changes what dreaming sees.
- **Old Paths:** `apps/worker/src/cognitive/retrieval.ts` re-exports `./ranking` from this package (`aiClient` and `embeddingService` moved to `@whimsync/ai`). `whimsync-evals` imports them and worker tests mock them, so keep them.
- **Embedding Format:** Queries and stored rows must be embedded in the same model and matching text format. Changing either means re-embedding all claims and chunks.
