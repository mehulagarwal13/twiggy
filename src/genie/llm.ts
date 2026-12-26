import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { config } from "../config.ts";
import { AppError } from "../domain/errors.ts";

export type Message = ChatCompletionMessageParam;
export type Tool = ChatCompletionTool;
export interface ToolCall {
  id: string; type: "function"; function: { name: string; arguments: string };
  extra_content?: unknown; // Gemini thought signatures must be sent back unchanged
}
export interface Completion { content: string; toolCalls: ToolCall[]; tokensIn: number; tokensOut: number }
export type Llm = (messages: Message[], tools: Tool[], onText: (delta: string) => void) => Promise<Completion>;

export const openAiCompatible: Llm = async (messages, tools, onText) => {
  const { apiKey, baseURL, model } = config.llm;
  if (!apiKey || !model) throw new AppError("LLM_NOT_CONFIGURED", "Set LLM_API_KEY and LLM_MODEL to use Genie.", 503);
  const client = new OpenAI({ apiKey, baseURL, maxRetries: 5 });
  const stream = await client.chat.completions
    .create({ model, messages, tools, temperature: 0.2, stream: true, stream_options: { include_usage: true } })
    .catch((e) => {
      if (e?.status === 413) throw new AppError("LLM_TOO_LARGE", "That request is too long for the AI model. Start a new chat.", 413);
      if (e?.status !== 429) throw e;
      const daily = /per day/i.test(e.message);
      throw new AppError(daily ? "LLM_DAILY_LIMIT" : "LLM_RATE_LIMIT",
        daily ? "The AI provider's daily limit is used up. Try again later."
              : "The AI provider is rate limiting us. Try again in a minute.", 429);
    });
  const out: Completion = { content: "", toolCalls: [], tokensIn: 0, tokensOut: 0 };
  const byIndex = new Map<number, ToolCall>();
  for await (const chunk of stream) {
    if (chunk.usage) {
      out.tokensIn = chunk.usage.prompt_tokens;
      out.tokensOut = chunk.usage.completion_tokens;
    }
    const delta = chunk.choices[0]?.delta;
    if (delta?.content) {
      out.content += delta.content;
      onText(delta.content);
    }
    for (const part of (delta?.tool_calls ?? []) as any[]) {
      // Some providers omit `index`; a new id then marks a new call.
      const index = part.index ?? (part.id ? byIndex.size : byIndex.size - 1);
      let call = byIndex.get(index);
      if (!call) byIndex.set(index, (call = { id: part.id || `call_${index}_${Date.now()}`, type: "function", function: { name: "", arguments: "" } }));
      if (part.function?.name) call.function.name = part.function.name;
      if (part.function?.arguments) call.function.arguments += part.function.arguments;
      if (part.extra_content) call.extra_content = part.extra_content;
    }
  }
  out.toolCalls = [...byIndex.values()];
  return out;
};
