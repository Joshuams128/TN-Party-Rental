import type { Line } from '@/lib/invoice'

// Photo booths (Mirror Photo Booth, 360° Camera Experience) come with 2 hours. Extra time is charged per hour,
// as the public site says: "Additional hours beyond the 2-hour rental are $125 per hour."
// The extra hours are an ordinary line placed right under the booth, so totals, HST, the signing page, the PDF
// and the Square amount all include them with no database change. The price on that line can still be edited.
export const EXTRA_HOUR_PRICE = '125.00'
export const MAX_EXTRA_HOURS = 8

export function isPhotoBoothLine(l: Pick<Line, 'name'>): boolean {
  return /photo\s*booth|360/i.test(l.name) && !/additional hours$/i.test(l.name.trim())
}

export function extraHoursName(boothName: string): string {
  return `${boothName.trim()} – additional hours`
}

// The extra hours line that belongs to the booth at index i: the line right below it with the matching name.
export function extraHoursLineAfter(lines: Line[], i: number): Line | undefined {
  const booth = lines[i]
  const next = lines[i + 1]
  if (!booth || !next || next.item_id) return undefined
  return next.name.trim().toLowerCase() === extraHoursName(booth.name).toLowerCase() ? next : undefined
}

// A custom amount for extra time (e.g. half an hour, or a special price): one line, quantity 1, at the amount typed.
export function withCustomExtra(lines: Line[], boothKey: string, price: string, newKey: () => string): Line[] {
  const i = lines.findIndex((l) => l.key === boothKey)
  if (i < 0) return lines
  const withLine = extraHoursLineAfter(lines, i) ? lines : withExtraHours(lines, boothKey, 1, newKey)
  const extra = extraHoursLineAfter(withLine, i)!
  return withLine.map((l) => (l.key === extra.key ? { ...l, quantity: 1, price } : l))
}

// Set the booth's extra hours: 0 removes the line, otherwise it is added under the booth or its hours updated.
export function withExtraHours(lines: Line[], boothKey: string, hours: number, newKey: () => string): Line[] {
  const i = lines.findIndex((l) => l.key === boothKey)
  if (i < 0) return lines
  const existing = extraHoursLineAfter(lines, i)
  if (hours <= 0) return existing ? lines.filter((l) => l.key !== existing.key) : lines
  if (existing) return lines.map((l) => (l.key === existing.key ? { ...l, quantity: hours, price: EXTRA_HOUR_PRICE } : l))
  const booth = lines[i]
  const extra: Line = {
    key: newKey(),
    item_id: null,
    name: extraHoursName(booth.name),
    description: '',
    image_path: null,
    price: EXTRA_HOUR_PRICE,
    quantity: hours,
    discountName: '',
    discountType: 'amount',
    discountValue: '',
    discountShowOnly: false,
    discountSign: 'minus',
    rentalStart: '',
    rentalEnd: '',
    rentalStart2: '',
    rentalEnd2: '',
  }
  return [...lines.slice(0, i + 1), extra, ...lines.slice(i + 1)]
}
