import { createOpenRouter } from "@openrouter/ai-sdk-provider"
import { generateText, Output, streamText } from "ai"
import { config } from "../config"
import { parseJsonReply } from "../text"
import type { CallUsage, StructuredOptions } from "./port"

/** Only Zero Data Retention endpoints. The provider's types do not list `zdr` yet. */
const PRIVATE = { zdr: true, data_collection: "deny", sort: "latency" } as unknown as { data_collection: "deny" }
const provider = createOpenRouter({ apiKey: config.openRouterKey, headers: { "X-Title": "RAG Max" } })

/** One chat-loop call through the AI SDK, with a typed result and the cost OpenRouter reports. */
export async function structured<T>(options: StructuredOptions<T>): Promise<{ value: T; usage: CallUsage }> {
  const plugins = [{ id: "response-healing" as const }]
  const started = performance.now()
  const call = {
    model: provider(options.model, { usage: { include: true }, provider: PRIVATE, plugins }),
    system: options.system,
    messages: [{ role: "user" as const, content: options.content }],
    temperature: 0,
    maxOutputTokens: options.maxTokens ?? 2000,
  }
  let result: Reply
  let value: T
  try {
    const output = Output.object({ schema: options.schema })
    if (options.onPartial) {
      const stream = streamText({ ...call, output })
      for await (const partial of stream.partialOutputStream) options.onPartial(partial)
      value = (await stream.output) as T
      result = { usage: await stream.usage, providerMetadata: await stream.providerMetadata }
    } else {
      const reply = await generateText({ ...call, output })
      value = reply.output
      result = reply
    }
  } catch (error) {
    // Some models ignore structured output or spend the budget reasoning. Ask again for plain JSON text.
    console.warn(`${options.kind} ${options.model}: structured output failed (${error instanceof Error ? error.message : error}); retrying as text`)
    const reply = await generateText({ ...call, maxOutputTokens: call.maxOutputTokens * 2 })
    value = options.schema.parse(parseJsonReply(reply.text))
    result = reply
  }
  const usage: CallUsage = {
    promptTokens: result.usage.inputTokens ?? 0,
    completionTokens: result.usage.outputTokens ?? 0,
    usd: callCost(result),
    ms: performance.now() - started,
  }
  return { value, usage }
}

type Reply = { usage: { inputTokens?: number; outputTokens?: number; raw?: unknown }; providerMetadata?: Record<string, unknown> }

function callCost(result: Reply) {
  const metadata = result.providerMetadata?.openrouter as { usage?: { cost?: number } } | undefined
  return Number(metadata?.usage?.cost ?? (result.usage.raw as { cost?: number } | undefined)?.cost ?? 0)
}
