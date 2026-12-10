/**
 * Direct client for TypeSafe's Jev decision API (`noul` = calibrated
 * yes-probability).
 *
 * POST {TYPESAFE_BASE_URL}/v1/systemone (`TYPESAFE_API_KEY`, default base
 * https://api.typesafe.ai) with body `{ model, state, questions }`.
 */

export interface NoulQuestion {
  type: "noul";
  instructions: string | Record<string, string>;
  criteria?: { true: string; false: string };
}

export interface JevRequest {
  model: string;
  state: unknown;
  questions: Record<string, NoulQuestion>;
  timeoutMs: number;
}

export interface JevResponse {
  /** Probability of "yes" per question key. */
  answers: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export type JevCaller = (request: JevRequest) => Promise<JevResponse>;

function typesafeEndpoint(env: Record<string, string | undefined>) {
  const key = env.TYPESAFE_API_KEY;
  if (!key) {
    throw new Error("TYPESAFE_API_KEY environment variable is missing.");
  }
  const base = (env.TYPESAFE_BASE_URL || "https://api.typesafe.ai").replace(
    /\/+$/,
    "",
  );
  return { url: `${base}/v1/systemone`, token: key };
}

interface RawJevBody {
  model?: string;
  answers?: Record<string, { noul?: number }>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Parses TypeSafe's Jev response body. */
export function parseJevBody(body: unknown): Omit<JevResponse, "model"> & {
  model?: string;
} {
  const raw = body as RawJevBody;
  if (!raw?.answers || typeof raw.answers !== "object") {
    throw new Error(
      `Jev response has no answers: ${JSON.stringify(body).slice(0, 200)}`,
    );
  }
  const answers: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw.answers)) {
    if (typeof value?.noul === "number") answers[key] = value.noul;
  }
  return {
    answers,
    inputTokens: raw.usage?.input_tokens ?? 0,
    outputTokens: raw.usage?.output_tokens ?? 0,
    model: raw.model,
  };
}

export function createJevClient(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): JevCaller {
  return async (request) => {
    const { url, token } = typesafeEndpoint(env);
    const model = request.model.replace(/^typesafe\//, "");
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        state: request.state,
        questions: request.questions,
      }),
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Jev ${response.status}: ${text.slice(0, 300)}`);
    }
    const parsed = parseJevBody(JSON.parse(text));
    return { ...parsed, model: parsed.model ?? model };
  };
}
