import { z } from "zod";

/** Claim kinds accepted by `memory_claims.kind` (Postgres enum `claim_kind`). */
export const CLAIM_KINDS = ["fact", "preference", "decision", "goal"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

/**
 * Candidate claim passed to the LLM during candidate retrieval (`extractChunkClaims`).
 */
export interface CandidateClaim {
  id: string;
  content: string;
  kind: ClaimKind;
  recordedAt: Date;
}

/**
 * Zod schema for proposed new claims extracted from an episode.
 */
export const ProposedClaimSchema = z.object({
  tempId: z
    .string()
    .describe(
      "A temporary unique ID (e.g., 'claim_1') used inside this extraction result to reference this new claim before insertion.",
    ),
  content: z
    .string()
    .describe(
      "The concise, self-contained factual memory claim extracted from the episode.",
    ),
  kind: z
    .enum(CLAIM_KINDS)
    .describe(
      "The classification of this claim: 'fact', 'preference', 'decision', or 'goal'.",
    ),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe(
      "Confidence score between 0.0 and 1.0 supporting this extraction.",
    ),
  categories: z
    .array(z.string())
    .describe("List of high-level categories/tags relevant to this claim."),
  occurredAt: z
    .string()
    .nullable()
    .describe(
      "ISO-8601 date or timestamp at which the claim became true, only when the episode text states or clearly implies it (e.g. '2024-03-01'). Null otherwise.",
    ),
  forgetAfter: z
    .string()
    .nullable()
    .describe(
      "ISO-8601 timestamp after which this claim stops being useful, only for temporary events or states (e.g. an exam tomorrow, a trip next week). Null for durable claims.",
    ),
});
export type ProposedClaim = z.infer<typeof ProposedClaimSchema>;

/**
 * Zod schema for proposed relationships (`memory_relationships`) linking memory claims.
 */
export const ProposedMemoryRelationshipSchema = z.object({
  sourceTempId: z
    .string()
    .describe("The tempId of the newly proposed claim acting as the source."),
  targetIdOrTempId: z
    .string()
    .describe(
      "The UUID (`targetClaimId`) of an existing candidate claim or the `tempId` of another newly proposed claim acting as the target.",
    ),
  relation: z
    .enum([
      "UPDATES",
      "EXTENDS",
      "SUPPORTS",
      "CONTRADICTS",
      "DERIVES",
      "MENTIONS",
    ])
    .describe("The semantic relationship from source to target."),
  reason: z
    .string()
    .describe("Brief justification explaining why this relationship exists."),
});
export type ProposedMemoryRelationship = z.infer<
  typeof ProposedMemoryRelationshipSchema
>;

/**
 * Zod schema for proposed entity quintuplets (`entity_relationships`).
 */
export const ProposedEntityRelationshipSchema = z.object({
  subject: z
    .string()
    .describe(
      "Canonical name of the subject entity (e.g., 'User', 'Bun', 'San Francisco').",
    ),
  predicate: z
    .string()
    .describe(
      "The action or relationship predicate connecting subject to object (e.g., 'uses', 'moved_to', 'likes').",
    ),
  object: z
    .string()
    .describe(
      "The object entity name or literal string (e.g., 'TypeScript', '2026').",
    ),
  context: z
    .string()
    .describe(
      "The domain or context where this relationship applies (e.g., 'engineering', 'personal').",
    ),
  reason: z
    .string()
    .describe("Why this quintuplet was extracted from the text."),
  sourceTempId: z
    .string()
    .describe(
      "The tempId of the newly proposed claim from which this quintuplet was derived.",
    ),
});
export type ProposedEntityRelationship = z.infer<
  typeof ProposedEntityRelationshipSchema
>;

/**
 * Zod schema for proposed mutations against existing candidate claims (`mutations`).
 */
export const ProposedMutationSchema = z.object({
  targetClaimId: z
    .string()
    .describe(
      "The database UUID of the existing candidate claim from the prompt.",
    ),
  action: z
    .enum(["update", "delete", "noop"])
    .describe("The mutation action to perform against targetClaimId."),
  replacementContent: z
    .string()
    .nullable()
    .optional()
    .describe(
      "If action is 'update', the new updated text content for the replacement claim.",
    ),
  reason: z
    .string()
    .describe(
      "Justification for why this candidate claim should be updated, deleted, or left unchanged.",
    ),
});
export type ProposedMutation = z.infer<typeof ProposedMutationSchema>;

/**
 * Zod schema for evidence character offset ranges into the raw episode text (`evidence`).
 */
export const ProposedEvidenceSchema = z.object({
  claimTempId: z
    .string()
    .describe(
      "The tempId of the newly proposed claim that this excerpt supports.",
    ),
  excerpt: z
    .string()
    .describe(
      "The exact substring verbatim from rawText that supports the claim.",
    ),
});
export type ProposedEvidence = z.infer<typeof ProposedEvidenceSchema>;

/**
 * Evidence resolved against the consolidated chunks: `chunkId` is the chunk
 * containing the excerpt; offsets are null when it is not verbatim there.
 */
export interface EvidenceWithOffsets extends ProposedEvidence {
  chunkId: string;
  startOffset: number | null;
  endOffset: number | null;
}

/**
 * Master Zod schema representing the single structured response from `gemini-2.5-flash`.
 */
export const CognitiveExtractionResultSchema = z.object({
  claims: z
    .array(ProposedClaimSchema)
    .describe("List of newly proposed memory claims."),
  memoryRelationships: z
    .array(ProposedMemoryRelationshipSchema)
    .describe("List of relationship edges between claims."),
  entityRelationships: z
    .array(ProposedEntityRelationshipSchema)
    .describe("List of entity quintuplets extracted from the episode."),
  mutations: z
    .array(ProposedMutationSchema)
    .describe("List of evaluated mutations against existing candidate claims."),
  evidence: z
    .array(ProposedEvidenceSchema)
    .describe("List of character offset evidence citations into rawText."),
});
export type CognitiveExtractionResult = z.infer<
  typeof CognitiveExtractionResultSchema
>;

/**
 * JSON Schema for `CognitiveExtractionResultSchema`, generated with Zod v4's native
 * converter and sent to Gemini as `responseJsonSchema` to enforce structured output.
 * (`zod-to-json-schema` does not support Zod v4 and silently emits an empty schema.)
 */
export const CognitiveExtractionResultJsonSchema = z.toJSONSchema(
  CognitiveExtractionResultSchema,
);

/**
 * Represents a newly extracted claim that has been durably inserted into `memory_claims`
 * (`status = 'pending_review'`) along with its inline embedding and database UUID.
 */
export interface ExtractedClaimWithEmbedding {
  id: string; // Database UUID assigned upon insertion into `memory_claims` (pending_review)
  tempId: string; // Temporary ID proposed by the LLM (`claim_1`)
  content: string;
  kind: ClaimKind;
  confidence: number;
  categories: string[];
  contentHash: string;
  occurredAt: Date | null;
  forgetAfter: Date | null;
  embedding: number[]; // 768-dim vector embedding (`text-embedding-004`)
}

/**
 * Typed handoff for one consolidation unit (one LLM call over one or more
 * chunks of a source), produced by the consolidation consumer and committed
 * atomically by `evaluateAndApplyMutations` in `apps/worker`.
 */
export interface CognitiveExtractionPayload {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  // Chunks of this unit, marked `consolidated` in the commit transaction
  chunkIds: string[];
  // Source-level metadata merged onto every claim written for this unit
  sourceMetadata: Record<string, unknown>;
  candidateClaims: CandidateClaim[];
  extractedClaims: ExtractedClaimWithEmbedding[];
  memoryRelationships: ProposedMemoryRelationship[];
  entityRelationships: ProposedEntityRelationship[];
  mutations: ProposedMutation[];
  evidence: EvidenceWithOffsets[];
}
