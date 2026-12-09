import type { JevProvider } from "@whimsync/core";

/**
 * Minimal client for the Jev decision model (`noul` = calibrated yes-probability).
 *
 * Providers:
 * - cloudflare: POST /client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/run
 *   (`CLOUDFLARE_API_TOKEN`), body `{ model, input: { state, questions } }`.
 * - aiml: POST https://api.aimlapi.com/v1/decisions (`AIML_API_KEY`),
 *   body `{ model, state, questions }`; model ids drop the patch version.
 * - typesafe: TypeSafe's own API, POST {TYPESAFE_BASE_URL}/v1/systemone
 *   (`TYPESAFE_API_KEY`, default base https://api.typesafe.ai), body
 *   `{ model, state, questions }`; model ids drop the `typesafe/` prefix.
 */

export interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: { true: string; false: string };
}

export interface JevRequest {
  provider: JevProvider;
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

/** AIML names pinned builds without the patch (`jev-1.14.0` -> `jev-1.14`). */
export function jevModelFor(provider: JevProvider, model: string): string {
  if (provider === "aiml") return model.replace(/(\d+\.\d+)\.\d+$/, "$1");
  if (provider === "typesafe") return model.replace(/^typesafe\//, "");
  return model;
}

function endpoint(
  provider: JevProvider,
  env: Record<string, string | undefined>,
) {
  if (provider === "typesafe") {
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
  if (provider === "aiml") {
    const key = env.AIML_API_KEY;
    if (!key) throw new Error("AIML_API_KEY environment variable is missing.");
    return { url: "https://api.aimlapi.com/v1/decisions", token: key };
  }
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) {
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN environment variables are required for Jev.",
    );
  }
  return {
    url: `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run`,
    token,
  };
}

interface RawJevBody {
  model?: string;
  answers?: Record<string, { noul?: number }>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Parses either provider's body (Cloudflare may wrap it in `result`). */
export function parseJevBody(body: unknown): Omit<JevResponse, "model"> & {
  model?: string;
} {
  const raw = ((body as { result?: RawJevBody })?.result ?? body) as RawJevBody;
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
    const { url, token } = endpoint(request.provider, env);
    const model = jevModelFor(request.provider, request.model);
    const payload =
      request.provider !== "cloudflare"
        ? { model, state: request.state, questions: request.questions }
        : {
            model,
            input: { state: request.state, questions: request.questions },
          };
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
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
