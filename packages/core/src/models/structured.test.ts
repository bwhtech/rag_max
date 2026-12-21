import { describe, expect, test } from "bun:test"
import { APICallError, NoObjectGeneratedError, type FinishReason, type LanguageModel, type LanguageModelUsage } from "ai"
import { z } from "zod"
import { strictOutputSchema, structured, type StructuredDriver } from "./structured"

const TestSchema = z.object({
  working: z.string().nullish(),
  abstain: z.boolean(),
  answer: z.string(),
  needs: z.array(z.string()).nullish(),
})

const fakeModel = (tag: string) => ({ tag }) as unknown as LanguageModel

const fakeUsage = (inputTokens: number, outputTokens: number, cost = 0.01): LanguageModelUsage => ({
  inputTokens,
  outputTokens,
  totalTokens: inputTokens + outputTokens,
  inputTokenDetails: { noCacheTokens: inputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
  outputTokenDetails: { textTokens: outputTokens, reasoningTokens: 0 },
  raw: { cost },
})

const fakeReply = (overrides: { output?: unknown; text?: string; finishReason?: FinishReason; inputTokens?: number; outputTokens?: number; cost?: number }) =>
  ({
    output: overrides.output,
    text: overrides.text ?? "",
    finishReason: overrides.finishReason ?? "stop",
    usage: fakeUsage(overrides.inputTokens ?? 100, overrides.outputTokens ?? 50, overrides.cost ?? 0.01),
    providerMetadata: { openrouter: { usage: { cost: overrides.cost ?? 0.01 } } },
  }) as unknown as Awaited<ReturnType<StructuredDriver["generateText"]>>

const noObjectError = (text: string, finishReason: FinishReason = "length") =>
  new NoObjectGeneratedError({
    message: "No object generated: could not parse the response.",
    text,
    response: { id: "r1", timestamp: new Date(), modelId: "anthropic/claude-sonnet-5.5" },
    usage: fakeUsage(100, 40, 0.005),
    finishReason,
  })

describe("strictOutputSchema", () => {
  test("marks every property required and nullable when optional, while still accepting omitted fields", async () => {
    const wrapped = strictOutputSchema(TestSchema)
    const schema = (await wrapped.jsonSchema) as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }
    expect(schema.required).toEqual(["working", "abstain", "answer", "needs"])
    expect(schema.additionalProperties).toBe(false)
    expect(wrapped.validate?.({ abstain: false, answer: "Yes." })).toEqual({ success: true, value: { abstain: false, answer: "Yes." } })
    expect(wrapped.validate?.({ working: null, abstain: false, answer: "Yes.", needs: null })).toEqual({
      success: true,
      value: { working: null, abstain: false, answer: "Yes.", needs: null },
    })
  })
})

describe("structured", () => {
  test("streams with requireParameters, without response-healing, and raises low maxOutputTokens", async () => {
    const modelCalls: { modelId: string; requireParameters: boolean; heal: boolean }[] = []
    let seenMaxTokens = 0
    const partials: unknown[] = []
    const driver: StructuredDriver = {
      model: (modelId, settings) => {
        modelCalls.push({ modelId, ...settings })
        return fakeModel("stream")
      },
      streamText: ((args: { maxOutputTokens?: number }) => {
        seenMaxTokens = args.maxOutputTokens ?? 0
        return {
          partialOutputStream: (async function* () {
            yield { abstain: false, answer: "Par" }
            yield { abstain: false, answer: "Partial" }
          })(),
          output: Promise.resolve({ abstain: false, answer: "Partial" }),
          usage: Promise.resolve(fakeUsage(200, 80, 0.02)),
          providerMetadata: Promise.resolve({ openrouter: { usage: { cost: 0.02 } } }),
        }
      }) as unknown as StructuredDriver["streamText"],
      generateText: (() => {
        throw new Error("should not call generateText")
      }) as unknown as StructuredDriver["generateText"],
      warn: () => {},
    }

    const out = await structured({
      model: "anthropic/claude-sonnet-5.5",
      system: "sys",
      content: "hi",
      schema: TestSchema,
      kind: "answer",
      maxTokens: 2500,
      onPartial: (p) => partials.push(p),
    }, driver)

    expect(out.value).toEqual({ abstain: false, answer: "Partial" })
    expect(out.usage.promptTokens).toBe(200)
    expect(out.usage.completionTokens).toBe(80)
    expect(out.usage.usd).toBeCloseTo(0.02)
    expect(partials).toHaveLength(2)
    expect(seenMaxTokens).toBeGreaterThanOrEqual(6000)
    expect(modelCalls).toEqual([{ modelId: "anthropic/claude-sonnet-5.5", requireParameters: true, heal: false }])
  })

  test("recovers fenced or escaped JSON from NoObjectGeneratedError without making a second API call", async () => {
    let generateCalls = 0
    const driver: StructuredDriver = {
      model: () => fakeModel("stream"),
      streamText: (() => ({
        partialOutputStream: (async function* () {})(),
        output: Promise.reject(noObjectError('```json\n{"abstain":false,"answer":"Yes \\| ok"}\n```', "stop")),
        usage: Promise.resolve(fakeUsage(100, 40)),
        providerMetadata: Promise.resolve({}),
      })) as unknown as StructuredDriver["streamText"],
      generateText: (() => {
        generateCalls++
        throw new Error("should not retry")
      }) as unknown as StructuredDriver["generateText"],
      warn: () => {},
    }

    const out = await structured({
      model: "anthropic/claude-sonnet-5.5",
      system: "sys",
      content: "hi",
      schema: TestSchema,
      kind: "answer",
      onPartial: () => {},
    }, driver)

    expect(out.value).toEqual({ abstain: false, answer: "Yes \\| ok" })
    expect(generateCalls).toBe(0)
    expect(out.usage.promptTokens).toBe(100)
  })

  test("falls back from failed stream to non-streaming json_schema with response-healing and accumulates usage", async () => {
    const calls: { requireParameters: boolean; heal: boolean }[] = []
    const warnings: string[] = []
    const driver: StructuredDriver = {
      model: (_id, settings) => {
        calls.push(settings)
        return fakeModel("m")
      },
      streamText: (() => ({
        partialOutputStream: (async function* () {})(),
        output: Promise.reject(noObjectError('{"abstain":false,"answer":"trun', "length")),
        usage: Promise.resolve(fakeUsage(100, 40)),
        providerMetadata: Promise.resolve({}),
      })) as unknown as StructuredDriver["streamText"],
      generateText: (async () => fakeReply({ output: { abstain: false, answer: "Healed." }, inputTokens: 120, outputTokens: 60, cost: 0.015 })) as unknown as StructuredDriver["generateText"],
      warn: (msg) => warnings.push(msg),
    }

    const out = await structured({
      model: "anthropic/claude-sonnet-5.5",
      system: "sys",
      content: "hi",
      schema: TestSchema,
      kind: "answer",
      onPartial: () => {},
    }, driver)

    expect(out.value).toEqual({ abstain: false, answer: "Healed." })
    expect(calls).toEqual([
      { requireParameters: true, heal: false },
      { requireParameters: true, heal: true },
    ])
    expect(out.usage.promptTokens).toBe(220)
    expect(out.usage.completionTokens).toBe(100)
    expect(warnings[0]).toContain("finish=length")
  })

  test("skips non-streaming strict schema on HTTP 404 parameter rejection and succeeds via json_object without requireParameters", async () => {
    const calls: { requireParameters: boolean; heal: boolean }[] = []
    const driver: StructuredDriver = {
      model: (_id, settings) => {
        calls.push(settings)
        return fakeModel("m")
      },
      streamText: (() => ({
        partialOutputStream: (async function* () {})(),
        output: Promise.reject(new APICallError({ message: "No endpoints found that can handle the requested parameters", url: "https://openrouter.ai", requestBodyValues: {}, statusCode: 404, isRetryable: false })),
        usage: Promise.resolve(fakeUsage(0, 0, 0)),
        providerMetadata: Promise.resolve({}),
      })) as unknown as StructuredDriver["streamText"],
      generateText: (async () => fakeReply({ output: { abstain: false, answer: "Via json_object." } })) as unknown as StructuredDriver["generateText"],
      warn: () => {},
    }

    const out = await structured({
      model: "anthropic/claude-sonnet-5.5",
      system: "sys",
      content: "hi",
      schema: TestSchema,
      kind: "answer",
      onPartial: () => {},
    }, driver)

    expect(out.value).toEqual({ abstain: false, answer: "Via json_object." })
    expect(calls).toEqual([
      { requireParameters: true, heal: false },
      { requireParameters: false, heal: true },
    ])
  })

  test("reaches plain-text JSON reminder fallback when structured and json_object fail", async () => {
    const seenMessages: unknown[] = []
    let step = 0
    const driver: StructuredDriver = {
      model: () => fakeModel("m"),
      streamText: (() => {
        throw new Error("should not stream without onPartial")
      }) as unknown as StructuredDriver["streamText"],
      generateText: (async (args: { messages: { content: unknown }[] }) => {
        step++
        seenMessages.push(args.messages[0].content)
        if (step <= 2) throw noObjectError("Sorry, here is the policy:", "stop")
        return fakeReply({ text: 'Here you go:\n```json\n{"abstain":false,"answer":"Done."}\n```' })
      }) as unknown as StructuredDriver["generateText"],
      warn: () => {},
    }

    const out = await structured({
      model: "anthropic/claude-sonnet-5.5",
      system: "sys",
      content: [{ type: "text", text: "QUESTION" }],
      schema: TestSchema,
      kind: "answer",
    }, driver)

    expect(out.value).toEqual({ abstain: false, answer: "Done." })
    expect(step).toBe(3)
    expect(Array.isArray(seenMessages[2])).toBe(true)
    expect((seenMessages[2] as { text: string }[]).at(-1)?.text).toContain("valid JSON object")
  })

  test("rethrows HTTP 402 billing errors immediately without retrying", async () => {
    let calls = 0
    const driver: StructuredDriver = {
      model: () => fakeModel("m"),
      streamText: (() => {
        calls++
        return {
          partialOutputStream: (async function* () {})(),
          output: Promise.reject(new APICallError({ message: "Insufficient credits", url: "https://openrouter.ai", requestBodyValues: {}, statusCode: 402, isRetryable: false })),
          usage: Promise.resolve(fakeUsage(0, 0, 0)),
          providerMetadata: Promise.resolve({}),
        }
      }) as unknown as StructuredDriver["streamText"],
      generateText: (() => {
        calls++
        throw new Error("should not retry on 402")
      }) as unknown as StructuredDriver["generateText"],
      warn: () => {},
    }

    await expect(
      structured({
        model: "anthropic/claude-sonnet-5.5",
        system: "sys",
        content: "hi",
        schema: TestSchema,
        kind: "answer",
        onPartial: () => {},
      }, driver),
    ).rejects.toThrow("Insufficient credits")
    expect(calls).toBe(1)
  })
})
