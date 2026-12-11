import {
  type CandidateClaim,
  type CognitiveExtractionResult,
  CognitiveExtractionResultJsonSchema,
  CognitiveExtractionResultSchema,
  type ModelUsage,
  type PromptVariant,
} from "@whimsync/core";
import {
  buildCognitiveExtractionPrompt,
  type ExtractionPromptContext,
  systemInstructionFor,
} from "../prompts/prompts";
import { getAiClient } from "./aiClient";

export interface ExtractionOptions extends ExtractionPromptContext {
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  promptVariant?: PromptVariant;
  /** Receives the call's token usage. */
  onUsage?: (usage: ModelUsage) => void;
}

export async function executeStructuredExtraction(
  episodeText: string,
  candidateClaims: CandidateClaim[],
  options: ExtractionOptions = {},
): Promise<CognitiveExtractionResult> {
  const ai = getAiClient();
  const model = options.model ?? (process.env.LLM_MODEL as string);
  const promptText = buildCognitiveExtractionPrompt(
    episodeText,
    candidateClaims,
    options,
  );

  const response = await ai.models.generateContent({
    model,
    contents: promptText,
    config: {
      systemInstruction: systemInstructionFor(options.promptVariant),
      responseMimeType: "application/json",
      responseJsonSchema: CognitiveExtractionResultJsonSchema,
      temperature: options.temperature ?? 0.0,
      maxOutputTokens: options.maxOutputTokens ?? 32768,
    },
  });

  options.onUsage?.({
    model,
    calls: 1,
    inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
  });

  const responseText = response.text;
  if (!responseText) {
    throw new Error("Received empty text response from Gemini API.");
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(responseText);
  } catch (err) {
    throw new Error(
      `Failed to parse Gemini structured output as JSON: ${String(err)}`,
    );
  }

  return CognitiveExtractionResultSchema.parse(rawJson);
}
