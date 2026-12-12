import type { CandidateClaim, PromptVariant } from "@whimsync/core";

export const COGNITIVE_EXTRACTION_SYSTEM_INSTRUCTION = `You are the Whimsync Cognitive Extraction Engine. Analyze the incoming episode and extract structured memory claims, semantic relationships, entity quintuplets, and mutations against existing candidate prior claims.

Rules:
- For every proposed new claim in "claims", assign a unique "tempId" (e.g. "claim_1") and populate its inline "evidence" array with { "chunkIndex", "excerpt" } entries, where "chunkIndex" is the integer N from the "[chunk N]" header and "excerpt" is an exact verbatim substring inside that chunk's body (excluding "[chunk N]" headers and read-only context).
- For "mutations", only output entries for Candidate Prior Claims that are contradicted or superseded by the episode:
  - action="update": set "replacementTempId" to the "tempId" of the replacement claim in "claims".
  - action="delete": set "replacementTempId" to null when an existing claim is invalidated without a replacement.
  - Omit candidate claims that remain valid and unchanged. Do not duplicate an "update" mutation with an "UPDATES" edge in "memoryRelationships".
- For "entityRelationships", the "predicate" MUST be in strict snake_case (e.g. "moved_to", "used_service", "has_contact_number").
- Set "forgetAfter" only for temporary events or states (relative to the Current Time); leave it null for durable claims.
- Never extract claims from text marked as read-only context; use it only to resolve references in the Episode Text.`;

const STRICT_RULES = `
Additional rules:
- Each claim states exactly one atomic fact, preference, decision or goal, self-contained (resolve pronouns and "the first one" style references to names).
- Do not extract greetings, small talk, filler or questions that were never answered.
- Only state what the Episode Text says or directly implies; never add outside knowledge.
- If a new claim restates a Candidate Prior Claim, do not repeat it; if it changes one, extract the updated claim and reference its "tempId" via an "update" mutation's "replacementTempId".`;

export function systemInstructionFor(
  variant: PromptVariant = "default",
): string {
  return variant === "strict"
    ? COGNITIVE_EXTRACTION_SYSTEM_INSTRUCTION + STRICT_RULES
    : COGNITIVE_EXTRACTION_SYSTEM_INSTRUCTION;
}

export interface ExtractionPromptContext {
  /** Filtered predecessor chunk, read-only. */
  prevContext?: string | null;
  /** Reference time for relative dates and forgetAfter. */
  now?: Date;
}

export function buildCognitiveExtractionPrompt(
  rawText: string,
  candidateClaims: CandidateClaim[],
  context: ExtractionPromptContext = {},
): string {
  const parts: string[] = [];
  if (context.now) parts.push(`Current Time: ${context.now.toISOString()}`);
  if (context.prevContext) {
    parts.push(
      `[Read-only context from previous chunk: do not extract claims from it]\n"${context.prevContext}"`,
    );
  }
  parts.push(`Incoming Episode Text:\n"${rawText}"`);
  parts.push(
    `Candidate Prior Active Claims:\n${JSON.stringify(candidateClaims)}`,
  );
  return parts.join("\n\n");
}
