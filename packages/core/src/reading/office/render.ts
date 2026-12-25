import { readFileSync } from "node:fs"
import * as mupdf from "mupdf"
import type { OfficePage } from "./blocks"

const CSS = `@page{margin:36pt}
body{font-family:sans-serif;font-size:10pt;line-height:1.3}
h1{font-size:17pt}h2{font-size:14pt}h3{font-size:12pt}h4{font-size:10.5pt}
p{margin:0 0 6pt}
.note{font-size:8.5pt}
table{border-collapse:collapse;font-size:9pt;margin:4pt 0 8pt}
th,td{border:0.6pt solid #999;padding:2pt 4pt;text-align:left;vertical-align:top}`

/** A page's HTML holds only text that was escaped and pictures as data, so opening it reads nothing else. */
export function openHtml(page: OfficePage) {
  return withOfficeFonts(() => {
    const html = `<html><head><style>${CSS}</style></head><body>${page.html}</body></html>`
    const document = mupdf.Document.openDocument(new TextEncoder().encode(html), "text/html")
    document.layout(page.width, page.height, 10)
    return document
  })
}

let useOfficeFonts = false

/** Enables the Noto font loader only for Office HTML rendering, so PDFs in the same process never see it. */
export function withOfficeFonts<T>(work: () => T): T {
  const previous = useOfficeFonts
  useOfficeFonts = true
  try {
    return work()
  } finally {
    useOfficeFonts = previous
  }
}

// mupdf has no glyphs for the rupee sign or for Indian and Arabic scripts, and draws nothing in their place.
const SCRIPTS: Record<string, string> = {
  Devanagari: "noto-sans-devanagari/400Regular/NotoSansDevanagari_400Regular",
  Bengali: "noto-sans-bengali/400Regular/NotoSansBengali_400Regular",
  Tamil: "noto-sans-tamil/400Regular/NotoSansTamil_400Regular",
  Telugu: "noto-sans-telugu/400Regular/NotoSansTelugu_400Regular",
  Gujarati: "noto-sans-gujarati/400Regular/NotoSansGujarati_400Regular",
  Kannada: "noto-sans-kannada/400Regular/NotoSansKannada_400Regular",
  Malayalam: "noto-sans-malayalam/400Regular/NotoSansMalayalam_400Regular",
  Gurmukhi: "noto-sans-gurmukhi/400Regular/NotoSansGurmukhi_400Regular",
  Arabic: "noto-sans-arabic/400Regular/NotoSansArabic_400Regular",
}
const LATIN = { regular: "noto-sans/400Regular/NotoSans_400Regular", bold: "noto-sans/700Bold/NotoSans_700Bold" }

const loaded = new Map<string, mupdf.Font>()
function font(path: string) {
  const known = loaded.get(path)
  if (known) return known
  const file = Bun.resolveSync(`@expo-google-fonts/${path}.ttf`, import.meta.dir)
  const read = new mupdf.Font(path.split("/").at(-1)!, readFileSync(file))
  loaded.set(path, read)
  return read
}

mupdf.installLoadFontFunction((name, script, bold) => {
  if (!useOfficeFonts) return null
  if (name === "sans-serif") return font(bold ? LATIN.bold : LATIN.regular)
  return SCRIPTS[script] ? font(SCRIPTS[script]) : null
})
