// Thin wrapper around the language model.
//
// FoodLink only ever asks the model to fill in a fixed JSON form (a "tool"
// with a schema). Callers validate the output before using it. The model has
// no tools that can read or write application data.

import Anthropic from "@anthropic-ai/sdk";

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the form the model must fill in */
  schema: Record<string, unknown>;
}

interface FormRequest {
  system: string;
  user: string;
  tool: ToolSpec;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface LlmClient {
  /** Returns the raw (unvalidated) form the model filled in. Throws on any failure. */
  fillForm(args: FormRequest): Promise<unknown>;
}

export const DEFAULT_MODEL = "claude-haiku-4-5-20251001";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
const TIMEOUT_MS = 2500;

let cached: LlmClient | null | undefined;

function createOpenAiClient(apiKey: string): LlmClient {
  const model = process.env.FOODLINK_AI_MODEL || DEFAULT_OPENAI_MODEL;
  return {
    async fillForm({ system, user, tool, maxTokens = 250, timeoutMs = TIMEOUT_MS }) {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model,
          store: false,
          max_completion_tokens: maxTokens,
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
          tools: [{ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.schema } }],
          tool_choice: { type: "function", function: { name: tool.name } },
          parallel_tool_calls: false,
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const code = body?.error?.code;
        const knownCodes = ["invalid_api_key", "insufficient_quota", "rate_limit_exceeded", "model_not_found"];
        const reason = knownCodes.includes(code) ? code : "OpenAI rejected the request";
        // Provider messages can contain credential fragments. Log only the status and known codes.
        if (process.env.NODE_ENV === "development") {
          console.warn("OpenAI request failed", { status: response.status, reason });
        }
        throw new Error(`OpenAI HTTP ${response.status}`);
      }
      const body = await response.json();
      const call = body.choices?.[0]?.message?.tool_calls?.[0];
      if (call?.type !== "function" || call.function?.name !== tool.name || typeof call.function.arguments !== "string") {
        throw new Error("Model returned no structured output");
      }
      return JSON.parse(call.function.arguments);
    },
  };
}

/** Returns null when no API key is configured, which switches FoodLink to rules-only mode. */
export function getLlmClient(): LlmClient | null {
  if (cached !== undefined) return cached;
  if (process.env.FOODLINK_AI_MODE === "rules") {
    cached = null;
    return cached;
  }
  const openAiKey = process.env.OPENAI_API_KEY;
  if (openAiKey) {
    cached = createOpenAiClient(openAiKey);
    return cached;
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    cached = null;
    return cached;
  }
  const client = new Anthropic({ apiKey, timeout: TIMEOUT_MS, maxRetries: 0 });
  const model = process.env.FOODLINK_AI_MODEL || DEFAULT_MODEL;

  cached = {
    async fillForm({ system, user, tool, maxTokens = 250, timeoutMs = TIMEOUT_MS }) {
      const response = await client.messages.create({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content: user }],
        tools: [
          {
            name: tool.name,
            description: tool.description,
            input_schema: tool.schema as Anthropic.Tool.InputSchema,
          },
        ],
        tool_choice: { type: "tool", name: tool.name },
      }, { timeout: timeoutMs });
      const block = response.content.find((b) => b.type === "tool_use");
      if (!block || block.type !== "tool_use") throw new Error("Model returned no structured output");
      return block.input;
    },
  };
  return cached;
}

/** Test hook: swap in a fake model, or pass undefined to re-read the environment. */
export function setLlmClientForTests(client: LlmClient | null | undefined): void {
  cached = client;
}
