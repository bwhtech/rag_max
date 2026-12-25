import type { Document, Element } from "@xmldom/xmldom"
import { attribute, content, value } from "./xml"

type Level = { format: string; text: string; start: number }

/** The numbers of a Word file's lists, as Word shows them: "3.", "3.2", "(a)". Word saves only each paragraph's list and
 * level, so the numbers are counted here. A clause is cited by its number, so a wrong one is worse than none. */
export class Numbering {
  private lists = new Map<string, { counts: string; levels: Map<number, Level>; restarts: Map<number, number> }>()
  /** The count of each level, for each list definition: lists that share one go on counting together. */
  private counts = new Map<string, number[]>()
  private started = new Set<string>()

  constructor(document: Document | null) {
    const root = document?.documentElement
    if (!root) return
    const definitions = new Map<string, Element>()
    for (const element of children(root, "abstractNum")) definitions.set(attribute(element, "abstractNumId") ?? "", element)
    for (const list of children(root, "num")) {
      const definition = value(list, "abstractNumId") ?? ""
      const levels = readLevels(definitions.get(definition))
      const restarts = new Map<number, number>()
      for (const override of children(list, "lvlOverride")) {
        const level = Number(attribute(override, "ilvl"))
        for (const [index, replaced] of readLevels(override)) levels.set(index, replaced)
        const start = value(override, "startOverride")
        if (start) restarts.set(level, Number(start))
      }
      this.lists.set(attribute(list, "numId") ?? "", { counts: definition, levels, restarts })
    }
  }

  /** The label of the list's next paragraph at this level: a number, "•" for a bullet, or null when it shows none. */
  next(id: string, level: number): string | null {
    const list = this.lists.get(id)
    const format = list?.levels.get(level)
    if (!list || !format) return null
    const counts = this.counts.get(list.counts) ?? []
    this.counts.set(list.counts, counts)
    if (!this.started.has(id)) {
      this.started.add(id)
      for (const [restarted, start] of list.restarts) counts[restarted] = start - 1
    }
    counts[level] = (counts[level] ?? format.start - 1) + 1
    counts.length = level + 1
    if (format.format === "bullet") return "•"
    if (format.format === "none") return null
    const label = format.text.replace(/%(\d)/g, (_, digit) => {
      const index = Number(digit) - 1
      const shown = list.levels.get(index)
      return shown ? formatNumber(counts[index] ?? shown.start, shown.format) : ""
    })
    return label.trim() || null
  }
}

function readLevels(parent: Element | undefined) {
  const levels = new Map<number, Level>()
  for (const level of parent ? children(parent, "lvl") : [])
    levels.set(Number(attribute(level, "ilvl")), { format: value(level, "numFmt") ?? "decimal", text: value(level, "lvlText") ?? "", start: Number(value(level, "start") ?? 1) })
  return levels
}

function children(parent: Element, name: string) {
  return content(parent).filter((element) => element.localName === name)
}

function formatNumber(number: number, format: string) {
  if (format === "lowerLetter" || format === "upperLetter") {
    const letters = String.fromCharCode(97 + ((number - 1) % 26)).repeat(Math.ceil(number / 26))
    return format === "upperLetter" ? letters.toUpperCase() : letters
  }
  if (format === "lowerRoman" || format === "upperRoman") return format === "upperRoman" ? roman(number) : roman(number).toLowerCase()
  if (format === "decimalZero") return String(number).padStart(2, "0")
  return String(number)
}

const ROMAN: [number, string][] = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]]

function roman(number: number) {
  let text = ""
  for (const [size, letters] of ROMAN) for (; number >= size; number -= size) text += letters
  return text
}
