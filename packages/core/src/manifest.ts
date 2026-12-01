import type { Profile } from "rag-max-client"
import { ANSWER_SYSTEM, FORCE_NOTE, IMAGE_NOTE } from "./answering/answer"
import { KEY_PAGES_SYSTEM } from "./answering/key-pages"
import { PLAN_SYSTEM } from "./answering/planner"
import { VERIFY_SYSTEM } from "./answering/verify"
import { config } from "./config"
import { CHUNKER_VERSION } from "./indexing/chunking"
import { QUERY_INSTRUCTION } from "./models/openrouter"
import { PROFILE } from "./profile"
import { VISION_SYSTEM } from "./reading/page-reader"
import { REWRITE_SYSTEM } from "./retrieval/rewrite"
import { hashJson } from "./text"

/** Everything that fixes the measured behaviour, in one value: the profile's settings, the chunker version and every
 * prompt. Its hash goes on every answer, so a result always says which pipeline made it. A change to any of these
 * changes the hash; the test in manifest.test.ts then fails until the new hash is written there on purpose. */
const fixed = {
  profile: PROFILE,
  chunker: CHUNKER_VERSION,
  prompts: { ANSWER_SYSTEM, IMAGE_NOTE, FORCE_NOTE, PLAN_SYSTEM, KEY_PAGES_SYSTEM, VERIFY_SYSTEM, REWRITE_SYSTEM, VISION_SYSTEM, QUERY_INSTRUCTION },
}

export const manifest = { ...fixed, hash: hashJson(fixed) }

export function profile(): Profile {
  return {
    id: PROFILE.id,
    hash: manifest.hash,
    description: PROFILE.description,
    answerModel: PROFILE.answer.model,
    answerModels: [...new Set([PROFILE.answer.model, ...config.answerModels])],
    settings: { index: PROFILE.index, search: PROFILE.search, answer: PROFILE.answer, chunker: CHUNKER_VERSION },
  }
}
