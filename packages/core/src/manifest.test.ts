import { expect, test } from "bun:test"
import { manifest } from "./manifest"

// The measured pipeline is fixed by its settings, its chunker and its prompts. This hash covers all of them and goes on
// every answer. If this test fails, a prompt or a setting changed: that needs a new measurement (evals/README.md).
// Write the new hash here only together with the measured result.
test("the profile is the measured one", () => {
  expect(manifest.hash).toBe("f28ab9ba45767653")
})
