import { Unreadable } from "./blocks"
import type { Converted } from "./convert"
import { readDocx } from "./docx"
import { layOut } from "./layout"
import { readXlsx } from "./xlsx"
import { officeKind } from "./zip"

// The process that convert.ts starts: a Word or Excel file comes in, its pages go out as JSON.
const bytes = new Uint8Array(await Bun.stdin.arrayBuffer())
let converted: Converted
try {
  converted = { pages: layOut(officeKind(bytes) === "xlsx" ? readXlsx(bytes) : readDocx(bytes)) }
} catch (error) {
  if (!(error instanceof Unreadable)) throw error
  converted = { problem: error.message }
}
await Bun.write(Bun.stdout, JSON.stringify(converted))
