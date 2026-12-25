import { DOMParser, type Document, type Element } from "@xmldom/xmldom"
import type { Unzipped } from "fflate"

/** Reading the XML parts of a Word file. Names are compared without their prefix, which a file can choose. */

export function parseXml(parts: Unzipped, name: string): Document | null {
  const bytes = parts[name]
  return bytes ? new DOMParser({ onError: () => {} }).parseFromString(new TextDecoder().decode(bytes), "text/xml") : null
}

/** An element's children, with the wrappers that only group others opened: content controls and insertions. Deleted and
 * moved text is not among them, and of alternative contents only the first is. */
export function content(parent: Element): Element[] {
  const elements: Element[] = []
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType !== 1) continue
    const element = node as Element
    if (element.localName === "del" || element.localName === "moveFrom") continue
    if (["sdt", "sdtContent", "ins", "moveTo"].includes(element.localName!)) elements.push(...content(element))
    else if (element.localName === "AlternateContent") {
      const choice = child(element, "Choice")
      if (choice) elements.push(...content(choice))
    } else elements.push(element)
  }
  return elements
}

export function child(parent: Element | null | undefined, name: string): Element | null {
  for (let node = parent?.firstChild; node; node = node.nextSibling) if (node.nodeType === 1 && (node as Element).localName === name) return node as Element
  return null
}

/** An attribute by its local name: files write it as `w:val`, or with another prefix. */
export function attribute(element: Element, name: string): string | null {
  for (const attribute of Array.from(element.attributes)) if (attribute.localName === name || attribute.name === name) return attribute.value
  return null
}

/** The `val` of a child: `<w:numId w:val="3"/>`. */
export function value(parent: Element | null | undefined, name: string): string | null {
  const element = child(parent, name)
  return element && attribute(element, "val")
}

export function isOn(element: Element | null) {
  return element !== null && !["0", "false", "off", "none"].includes(attribute(element, "val") ?? "")
}

export function textOf(element: Element) {
  return Array.from(element.getElementsByTagNameNS("*", "t")).map((part) => part.textContent ?? "").join("")
}
