import { expect, test } from "bun:test"
import { identifierTerms } from "./text"

test("identifier-like tokens are kept as written, plain words and numbers are not", () => {
  expect(identifierTerms("Who were the defendants in the case number 12-20030?")).toEqual(["12-20030"])
  expect(identifierTerms('Which was "Referred" first: CC-2016-007641 or (CC-2016-012758)?')).toEqual(["CC-2016-007641", "CC-2016-012758"])
  expect(identifierTerms("What is the revision cost on 1/30/2025, $1.253?")).toEqual(["1/30/2025", "1.253"])
  expect(identifierTerms("How many of the 2016 well-known items cost 500?")).toEqual([])
})
