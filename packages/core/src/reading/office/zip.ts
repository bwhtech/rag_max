import { unzipSync, type Unzipped } from "fflate"
import { Unreadable } from "./blocks"

/** The most an Office file may unpack to. Real files stay far below it; a zip bomb does not. */
export const MAX_UNPACKED_BYTES = 200 * 1024 * 1024

/** The parts of an Office file that `wanted` names. fflate unpacks a part into a buffer of its declared size, so the
 * sum of the declared sizes bounds the memory, also when a file lies about them. */
export function unpack(bytes: Uint8Array, wanted: (name: string) => boolean): Unzipped {
  let total = 0
  return unzipSync(bytes, {
    filter: ({ name, originalSize }) => {
      if (!wanted(name)) return false
      total += originalSize
      if (total > MAX_UNPACKED_BYTES) throw new Unreadable("is too large to read when it is unpacked.")
      return true
    },
  })
}

export type OfficeKind = "docx" | "xlsx"

/** Word or Excel, by the file's own parts and not by its name; null for any other file. */
export function officeKind(bytes: Uint8Array): OfficeKind | null {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return null
  let kind: OfficeKind | null = null
  try {
    unzipSync(bytes, {
      filter: ({ name }) => {
        if (name === "word/document.xml") kind = "docx"
        if (name === "xl/workbook.xml") kind = "xlsx"
        return false
      },
    })
  } catch {}
  return kind
}

/** The container of Word and Excel files that are protected with a password, and of the old .doc and .xls formats. */
export function isLockedOrOldOffice(bytes: Uint8Array) {
  return [0xd0, 0xcf, 0x11, 0xe0].every((byte, index) => bytes[index] === byte)
}
