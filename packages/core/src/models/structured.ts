import { createOpenRouter } from "@openrouter/ai-sdk-provider"
import { APICallError, generateText, jsonSchema, NoObjectGeneratedError, Output, streamText, type JSONSchema7, type LanguageModel, type UserContent } from "ai"
import { z } from "zod"
import { config } from "../config"
import { parseJsonReply } from "../text"
import { addUsage, emptyUsage, type CallUsage, type StructuredOptions } from "./port"

/** Only Zero Data Retention endpoints. The provider's types do not list `zdr` yet. */
const PRIVATE = { zdr: true, data_collection: "deny", sort: "latency" } as unknown as { data_collection: "deny" }
/** For structured output, route only to ZDR endpoints that natively support `structured_outputs` / `response_format`. */
const PRIVATE_STRICT = { zdr: true, data_collection: "deny", sort: "latency", require_parameters: true } as unknown as { data_collection: "deny" }
/** OpenRouter's response-healing plugin only runs on non-streaming JSON requests. */
const HEAL = [{ id: "response-healing" as const }]
/** Reasoning models (e.g. Claude Sonnet 5.5 with mandatory reasoning) share `maxOutputTokens` with thinking tokens. */
const MIN_STRUCTURED_TOKENS = 6000
const MIN_FALLBACK_TOKENS = 8192
const JSON_REMINDER = "Return ONLY a single valid JSON object matching the required schema, with no prose before or after it."
const FATAL_HTTP_STATUSES = new Set([401, 402, 403])
const PARAMETER_REJECTION_STATUSES = new Set([400, 404, 422])

const provider = createOpenRouter({ apiKey: config.openRouterKey, headers: { "X-Title": "RAG Max" } })

export type ModelFactory = (modelId: string, settings: { requireParameters: boolean; heal: boolean }) => LanguageModel

export type StructuredDriver = {
  model: ModelFactory
  streamText: typeof streamText
  generateText: typeof generateText
  warn: (message: string) => void
}

const defaultDriver: StructuredDriver = {
  model: (modelId, { requireParameters, heal }) =>
    provider(modelId, {
      usage: { include: true },
      provider: requireParameters ? PRIVATE_STRICT : PRIVATE,
      ...(heal ? { plugins: HEAL } : {}),
    }),
  streamText,
  generateText,
  warn: (message) => console.warn(message),
}

/** One chat-loop call through the AI SDK, with a typed result and the cost OpenRouter reports. */
export async function structured<T>(options: StructuredOptions<T>, driver: StructuredDriver = defaultDriver): Promise<{ value: T; usage: CallUsage }> {
  const started = performance.now()
  const totalUsage = emptyUsage()
  const baseTokens = options.maxTokens ?? 2000
  const structuredTokens = Math.max(baseTokens, MIN_STRUCTURED_TOKENS)
  const fallbackTokens = Math.max(baseTokens * 2, MIN_FALLBACK_TOKENS)
  const output = Output.object({ schema: strictOutputSchema(options.schema) })
  const baseMessages = [{ role: "user" as const, content: options.content }]
  const finish = (value: T): { value: T; usage: CallUsage } => ({ value, usage: { ...totalUsage, ms: performance.now() - started } })

  // 1. Structured output on endpoints that support `json_schema`. Omit `response-healing` on streams (unsupported).
  let skipNonStreamSchema = false
  try {
    if (options.onPartial) {
      const stream = driver.streamText({
        model: driver.model(options.model, { requireParameters: true, heal: false }),
        system: options.system,
        messages: baseMessages,
        temperature: 0,
        maxOutputTokens: structuredTokens,
        output,
      })
      for await (const partial of stream.partialOutputStream) options.onPartial(partial)
      const value = (await stream.output) as T
      addUsage(totalUsage, replyUsage({ usage: await stream.usage, providerMetadata: await stream.providerMetadata }))
      return finish(value)
    }
    const reply = await driver.generateText({
      model: driver.model(options.model, { requireParameters: true, heal: true }),
      system: options.system,
      messages: baseMessages,
      temperature: 0,
      maxOutputTokens: structuredTokens,
      output,
    })
    addUsage(totalUsage, replyUsage(reply))
    return finish(reply.output as T)
  } catch (error) {
    if (isFatalApiError(error)) throw error
    const recovered = recoverFromError(error, options.schema)
    if (recovered) {
      addUsage(totalUsage, recovered.usage)
      return finish(recovered.value)
    }
    addUsage(totalUsage, errorUsage(error))
    skipNonStreamSchema = !options.onPartial || isParameterRejection(error)
    driver.warn(`${options.kind} ${options.model}: structured output failed (${describeError(error)}); retrying`)
  }

  // 2. If streaming failed for a non-parameter reason, retry non-streaming with `json_schema` + `response-healing`.
  if (!skipNonStreamSchema) {
    try {
      const reply = await driver.generateText({
        model: driver.model(options.model, { requireParameters: true, heal: true }),
        system: options.system,
        messages: baseMessages,
        temperature: 0,
        maxOutputTokens: fallbackTokens,
        output,
      })
      addUsage(totalUsage, replyUsage(reply))
      return finish(reply.output as T)
    } catch (error) {
      if (isFatalApiError(error)) throw error
      const recovered = recoverFromError(error, options.schema)
      if (recovered) {
        addUsage(totalUsage, recovered.usage)
        return finish(recovered.value)
      }
      addUsage(totalUsage, errorUsage(error))
      driver.warn(`${options.kind} ${options.model}: non-streaming structured output failed (${describeError(error)}); retrying as json`)
    }
  }

  // 3. Fallback without `require_parameters`: `json_object` + `response-healing` on any ZDR endpoint.
  try {
    const reply = await driver.generateText({
      model: driver.model(options.model, { requireParameters: false, heal: true }),
      system: options.system,
      messages: baseMessages,
      temperature: 0,
      maxOutputTokens: fallbackTokens,
      output: Output.json(),
    })
    addUsage(totalUsage, replyUsage(reply))
    return finish(options.schema.parse(reply.output))
  } catch (error) {
    if (isFatalApiError(error)) throw error
    const recovered = recoverFromError(error, options.schema)
    if (recovered) {
      addUsage(totalUsage, recovered.usage)
      return finish(recovered.value)
    }
    addUsage(totalUsage, errorUsage(error))
    driver.warn(`${options.kind} ${options.model}: json_object fallback failed (${describeError(error)}); retrying as plain text`)
  }

  // 4. Last resort: plain text with an explicit JSON-only reminder.
  const reply = await driver.generateText({
    model: driver.model(options.model, { requireParameters: false, heal: false }),
    system: options.system,
    messages: [{ role: "user", content: appendReminder(options.content, JSON_REMINDER) }],
    temperature: 0,
    maxOutputTokens: fallbackTokens,
  })
  addUsage(totalUsage, replyUsage(reply))
  try {
    return finish(options.schema.parse(parseJsonReply(reply.text)))
  } catch (error) {
    driver.warn(`${options.kind} ${options.model}: plain-text JSON parse failed (finish=${reply.finishReason}, chars=${reply.text.length}, ${describeError(error)})`)
    throw error
  }
}

/** Strict JSON Schema (all properties in `required`, optional fields nullable) so Anthropic/OpenAI/Vertex accept `strict: true`,
 * while validating with the original Zod schema so omitted optional fields on plain-text fallbacks still pass. */
export function strictOutputSchema<T>(schema: z.ZodType<T>) {
  const strict = enforceStrict(z.toJSONSchema(schema, { target: "draft-7" })) as JSONSchema7
  return jsonSchema<T>(strict, {
    validate: (value) => {
      const parsed = schema.safeParse(value)
      return parsed.success ? { success: true, value: parsed.data } : { success: false, error: parsed.error }
    },
  })
}

function enforceStrict(node: unknown): unknown {
  if (!node || typeof node !== "object") return node
  if (Array.isArray(node)) return node.map(enforceStrict)
  const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) }
  if (copy.properties && typeof copy.properties === "object" && !Array.isArray(copy.properties)) {
    const required = new Set(Array.isArray(copy.required) ? copy.required.filter((item): item is string => typeof item === "string") : [])
    const properties: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(copy.properties as Record<string, unknown>)) {
      const prop = enforceStrict(value)
      properties[key] = required.has(key) ? prop : makeNullable(prop)
    }
    copy.properties = properties
    copy.required = Object.keys(properties)
    copy.additionalProperties = false
  }
  if (copy.items) copy.items = enforceStrict(copy.items)
  if (Array.isArray(copy.anyOf)) copy.anyOf = copy.anyOf.map(enforceStrict)
  if (Array.isArray(copy.oneOf)) copy.oneOf = copy.oneOf.map(enforceStrict)
  return copy
}

function makeNullable(prop: unknown): unknown {
  if (!prop || typeof prop !== "object" || Array.isArray(prop)) return prop
  const schema = prop as Record<string, unknown>
  if (typeof schema.type === "string" && schema.type !== "null") return { ...schema, type: [schema.type, "null"] }
  if (Array.isArray(schema.type) && !schema.type.includes("null")) return { ...schema, type: [...schema.type, "null"] }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((item) => typeof item === "object" && item !== null && (item as Record<string, unknown>).type === "null")) {
    return { ...schema, anyOf: [...schema.anyOf, { type: "null" }] }
  }
  return schema
}

function appendReminder(content: UserContent, reminder: string): UserContent {
  if (typeof content === "string") return `${content}\n\n${reminder}`
  return [...content, { type: "text", text: reminder }]
}

/** When AI SDK's strict `JSON.parse` rejects fenced JSON or stray escapes, try loose extraction before paying for a retry. */
function recoverFromError<T>(error: unknown, schema: z.ZodType<T>): { value: T; usage: CallUsage } | null {
  if (!NoObjectGeneratedError.isInstance(error) || typeof error.text !== "string" || !error.text.trim()) return null
  try {
    const value = schema.parse(parseJsonReply(error.text))
    return { value, usage: errorUsage(error) }
  } catch {
    return null
  }
}

function isFatalApiError(error: unknown) {
  return APICallError.isInstance(error) && error.statusCode !== undefined && FATAL_HTTP_STATUSES.has(error.statusCode)
}

function isParameterRejection(error: unknown) {
  return APICallError.isInstance(error) && error.statusCode !== undefined && PARAMETER_REJECTION_STATUSES.has(error.statusCode)
}

function describeError(error: unknown): string {
  if (NoObjectGeneratedError.isInstance(error)) {
    const parts = [error.message]
    if (error.finishReason) parts.push(`finish=${error.finishReason}`)
    if (typeof error.text === "string") parts.push(`chars=${error.text.length}`)
    if (error.usage?.outputTokens !== undefined) parts.push(`outTokens=${error.usage.outputTokens}`)
    return parts.join(", ")
  }
  if (APICallError.isInstance(error)) return `HTTP ${error.statusCode ?? "?"}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

type Reply = { usage: { inputTokens?: number; outputTokens?: number; raw?: unknown }; providerMetadata?: Record<string, unknown> }

function replyUsage(result: Reply): CallUsage {
  return {
    promptTokens: result.usage.inputTokens ?? 0,
    completionTokens: result.usage.outputTokens ?? 0,
    usd: callCost(result),
    ms: 0,
  }
}

function errorUsage(error: unknown): CallUsage {
  if (!NoObjectGeneratedError.isInstance(error) || !error.usage) return emptyUsage()
  return {
    promptTokens: error.usage.inputTokens ?? 0,
    completionTokens: error.usage.outputTokens ?? 0,
    usd: Number((error.usage.raw as { cost?: number } | undefined)?.cost ?? 0),
    ms: 0,
  }
}

function callCost(result: Reply) {
  const metadata = result.providerMetadata?.openrouter as { usage?: { cost?: number } } | undefined
  return Number(metadata?.usage?.cost ?? (result.usage.raw as { cost?: number } | undefined)?.cost ?? 0)
}
