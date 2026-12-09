import type { CandidateClaim, PromptVariant } from "@whimsync/core";

export const COGNITIVE_EXTRACTION_SYSTEM_INSTRUCTION = `You are the Whimsync Cognitive Extraction Engine. Analyze the user's incoming episode and extract structured memory claims, relationships, entity quintuplets, and evaluate mutations against existing candidate prior claims.

Rules:
- For every proposed new claim in "claims", assign a unique "tempId" (e.g. "new_claim_1").
- For "evidence", extract the exact verbatim substring from the incoming Episode Text where the claim is supported.
- For "mutations", evaluate whether any Candidate Prior Claims contradict or are superseded by the new text. If so, output action="update" or "delete". If candidate claims remain valid and unchanged, output action="noop".
- For "entityRelationships", the "predicate" MUST be in strict snake_case (e.g. "moved_to", "used_service", "has_contact_number").
- Set "forgetAfter" only for temporary events or states (relative to the Current Time); leave it null for durable claims.
- Never extract claims from text marked as read-only context; use it only to resolve references in the Episode Text.`;

const STRICT_RULES = `
Additional rules:
- Each claim states exactly one atomic fact, preference, decision or goal, self-contained (resolve pronouns and "the first one" style references to names).
- Do not extract greetings, small talk, filler or questions that were never answered.
- Only state what the Episode Text says or directly implies; never add outside knowledge.
- If a new claim restates a Candidate Prior Claim, do not repeat it; if it changes one, emit an "update" mutation instead of a duplicate claim.`;

export function systemInstructionFor(
  variant: PromptVariant = "default",
): string {
  return variant === "strict"
    ? COGNITIVE_EXTRACTION_SYSTEM_INSTRUCTION + STRICT_RULES
    : COGNITIVE_EXTRACTION_SYSTEM_INSTRUCTION;
}

export interface ExtractionPromptContext {
  /** Source title, when the context step includes it. */
  topic?: string | null;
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
  if (context.topic) parts.push(`Topic: ${context.topic}`);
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
