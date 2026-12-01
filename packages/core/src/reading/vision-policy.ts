import type { PageLayout } from "./pdf"

// When a page is worth a vision read. Measured in the playground on a born-digital handbook, a scanned 1972 manual
// and a born-digital handbook chapter with pictures.

/** One image covers this share of the page: the page is a scan, so its text layer is OCR at best. */
export const SCAN_IMAGE_SHARE = 0.8
/** Images cover this share of the page: figures may hold labels and values that are only pixels. */
export const PICTURE_SHARE = 0.15
/** Fewer text characters than this: the page is a drawing, a chart, a cover or a scan without OCR. */
export const LITTLE_TEXT_CHARS = 200

/** Why a page needs a vision read, or null when its text layer is enough. */
export function visionReason(layout: PageLayout): string | null {
  if (layout.largestImageShare >= SCAN_IMAGE_SHARE) return "scan"
  if (layout.imageShare >= PICTURE_SHARE) return `pictures ${Math.round(layout.imageShare * 100)}%`
  if (layout.chars < LITTLE_TEXT_CHARS) return "little text"
  return null
}
