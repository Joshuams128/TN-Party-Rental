import type { InvoiceDoc } from '@/lib/invoice-data'
import { formatMoney } from '@/lib/money'
import { securityDepositNote } from '@/lib/security-deposit'

// The deposit is half of the invoice total (tax included), as the payment terms say.
export const DEPOSIT_PERCENT = 50
export const depositCents = (totalCents: number): number => Math.round((totalCents * DEPOSIT_PERCENT) / 100)
// What the customer pays online before signing: half (the deposit) or everything.
export const upfrontCents = (totalCents: number, percent: 50 | 100): number => (percent === 100 ? totalCents : depositCents(totalCents))

// What the customer is asked to pay up front RIGHT NOW. Until it has been paid this always follows the invoice's current
// total (so editing a sent invoice can never leave an old, wrong amount behind); once paid it is what was actually paid.
export function upfrontDueCents(
  doc: Pick<InvoiceDoc, 'collect_payment' | 'collect_percent' | 'collect_custom_cents' | 'paid_at' | 'paid_cents' | 'pay_amount_cents' | 'totals'>
): number {
  if (doc.collect_payment && doc.paid_at) return doc.paid_cents || doc.pay_amount_cents
  return upfrontAmountCents(doc)
}

// The Square link was made for an older total (the invoice was edited after it was sent). It must not be used:
// the invoice has to be sent again, which makes a new link for the right amount.
export function payLinkStale(
  doc: Pick<InvoiceDoc, 'collect_payment' | 'collect_percent' | 'collect_custom_cents' | 'paid_at' | 'pay_amount_cents' | 'totals'>
): boolean {
  return doc.collect_payment && !doc.paid_at && doc.pay_amount_cents > 0 && doc.pay_amount_cents !== upfrontAmountCents(doc)
}

// A custom amount paid online now, with the rest paid another way (a membership, e-Transfer, ...). A custom amount that
// covers the whole invoice is just "pay in full".
export const isCustomUpfront = (doc: Pick<InvoiceDoc, 'collect_custom_cents' | 'totals'>): boolean =>
  doc.collect_custom_cents > 0 && doc.collect_custom_cents < doc.totals.total

// The amount to collect online up front, from the invoice as it is NOW: a custom amount (never more than the total), or 50% / 100%.
export function upfrontAmountCents(doc: Pick<InvoiceDoc, 'collect_percent' | 'collect_custom_cents' | 'totals'>): number {
  if (doc.collect_custom_cents > 0) return Math.min(doc.collect_custom_cents, doc.totals.total)
  return upfrontCents(doc.totals.total, doc.collect_percent)
}

export const balanceCents = (totalCents: number): number => totalCents - depositCents(totalCents)

// "Balance due 7 days before the event": the earliest rental start on the invoice, minus 7 days. null if no date is set.
export function balanceDueDate(doc: Pick<InvoiceDoc, 'rental_start' | 'lines'>): string | null {
  const starts = [doc.rental_start, ...doc.lines.flatMap((l) => [l.rental_start, l.rental_start2])].filter((v): v is string => !!v)
  if (starts.length === 0) return null
  const first = starts.map((s) => s.slice(0, 10)).sort()[0]
  const [y, m, d] = first.split('-').map(Number)
  const due = new Date(Date.UTC(y, m - 1, d - 7))
  return due.toISOString().slice(0, 10)
}

export function formatLongDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-CA', { year: 'numeric', month: 'long', day: 'numeric' })
}

// One sentence describing what is due now and later, used on the page, PDF and emails.
export function depositSummary(doc: Pick<InvoiceDoc, 'rental_start' | 'lines' | 'totals' | 'pay_amount_cents' | 'collect_percent' | 'collect_custom_cents' | 'collect_rest_note' | 'collect_payment' | 'paid_at' | 'paid_cents'> & Partial<Pick<InvoiceDoc, 'collect_rest_covered'>>): { now: string; later: string } {
  const now = upfrontDueCents(doc)
  const rest = doc.totals.total - now
  const due = balanceDueDate(doc)
  if (doc.collect_percent === 100 && !(doc.collect_custom_cents > 0 && doc.collect_custom_cents < doc.totals.total)) return { now: `${formatMoney(now)} payment in full`, later: '' }
  if (doc.collect_custom_cents > 0 && doc.collect_custom_cents < doc.totals.total) {
    const note = doc.collect_rest_note.trim()
    if (doc.collect_rest_covered) return { now: `${formatMoney(now)} payment`, later: `${formatMoney(rest)} is covered${note ? ` by ${note}` : ''}, so nothing more is due` }
    return { now: `${formatMoney(now)} payment`, later: `${formatMoney(rest)} remaining${note ? `: ${note}` : ', paid another way'}` }
  }
  return {
    now: `${formatMoney(now)} deposit (${DEPOSIT_PERCENT}%)`,
    later: `${formatMoney(rest)} balance, due ${due ? formatLongDate(due) + ' (7 days before your event)' : '7 days before your event'}`,
  }
}

// Everything paid online so far: the deposit (if the invoice collected one) plus any requested payments.
export function paidSoFarCents(doc: Pick<InvoiceDoc, 'collect_payment' | 'paid_at' | 'paid_cents' | 'pay_amount_cents' | 'payments'>): number {
  const dep = doc.collect_payment && doc.paid_at ? doc.paid_cents || doc.pay_amount_cents : 0
  return dep + doc.payments.reduce((s, p) => s + (p.paid_at ? p.paid_cents || p.amount_cents : 0), 0)
}

// A custom amount was set and the owner marked the rest as covered (a membership, etc.): nothing more to collect.
export const restCovered = (doc: Partial<Pick<InvoiceDoc, 'collect_rest_covered' | 'collect_custom_cents' | 'collect_payment'>> & Pick<InvoiceDoc, 'totals'>): boolean =>
  !!doc.collect_payment && !!doc.collect_rest_covered && (doc.collect_custom_cents ?? 0) > 0 && (doc.collect_custom_cents ?? 0) < doc.totals.total

export const remainingCents = (
  doc: Pick<InvoiceDoc, 'totals' | 'collect_payment' | 'paid_at' | 'paid_cents' | 'pay_amount_cents' | 'payments'> & Partial<Pick<InvoiceDoc, 'collect_rest_covered' | 'collect_custom_cents'>>
): number => (restCovered(doc) ? 0 : Math.max(0, doc.totals.total - paidSoFarCents(doc)))

// The payment lines shown under an invoice's total (page, PDF): what was paid, what is due, what is left.
export function paymentLines(
  doc: Partial<Pick<InvoiceDoc, 'collect_rest_covered'>> & Pick<InvoiceDoc, 'collect_payment' | 'collect_percent' | 'collect_custom_cents' | 'collect_rest_note' | 'paid_at' | 'paid_cents' | 'pay_amount_cents' | 'payments' | 'totals' | 'rental_start' | 'lines'>
): { label: string; cents: number; strong?: boolean }[] {
  const out: { label: string; cents: number; strong?: boolean }[] = []
  const dep = upfrontDueCents(doc)
  // A custom amount now, the rest paid another way (a membership, e-Transfer...): say how.
  if (doc.collect_payment && doc.collect_custom_cents > 0 && doc.collect_custom_cents < doc.totals.total) {
    const note = doc.collect_rest_note.trim()
    const lines: { label: string; cents: number; strong?: boolean }[] = [{ label: doc.paid_at ? 'Payment received' : 'Payment due now', cents: dep, strong: true }]
    for (const p of doc.payments) if (p.paid_at) lines.push({ label: `${p.label} paid`, cents: p.paid_cents || p.amount_cents, strong: true })
    const left = Math.max(0, doc.totals.total - lines.reduce((s, l) => s + l.cents, 0))
    if (doc.collect_rest_covered && left > 0) {
      lines.push({ label: `Rest covered${note ? ` by ${note}` : ''}`, cents: left }, { label: 'Balance due', cents: 0, strong: true })
      return lines
    }
    lines.push(left > 0 ? { label: `Remaining${note ? ` (${note})` : ', paid another way'}`, cents: left } : { label: 'Paid in full', cents: 0 })
    return lines
  }
  // Paying everything up front: one line says it all.
  if (doc.collect_payment && doc.collect_percent === 100) {
    return [{ label: doc.paid_at ? 'Paid in full (100%)' : 'Payment due now (100%)', cents: dep, strong: true }]
  }
  if (doc.collect_payment) out.push({ label: `${doc.paid_at ? 'Deposit paid' : 'Deposit due now'} (50%)`, cents: dep, strong: true })
  for (const p of doc.payments) if (p.paid_at) out.push({ label: `${p.label} paid`, cents: p.paid_cents || p.amount_cents, strong: true })
  if (out.length === 0) return out
  const due = balanceDueDate(doc)
  const left = doc.collect_payment && !doc.paid_at ? doc.totals.total - dep : remainingCents(doc)
  if (left > 0) out.push({ label: `Balance, due ${due ? formatLongDate(due) : '7 days before your event'}`, cents: left })
  else out.push({ label: 'Paid in full', cents: 0 })
  return out
}

// Notes shown with the invoice's payment details: a cash payment, and the refundable security deposit.
export function extraPaymentNotes(doc: Pick<InvoiceDoc, 'cash_payment' | 'security_deposit_cents' | 'security_online' | 'security_paid_at'>): { label: string; amount?: number; note: string }[] {
  const out: { label: string; amount?: number; note: string }[] = []
  if (doc.cash_payment) out.push({ label: 'Payment method: Cash', note: 'The customer will pay with cash.' })
  if (doc.security_deposit_cents > 0) {
    out.push({
      label: doc.security_online && doc.security_paid_at ? 'Refundable security deposit (paid)' : 'Refundable security deposit',
      amount: doc.security_deposit_cents,
      note: securityDepositNote({ online: doc.security_online, paid: !!doc.security_paid_at }),
    })
  }
  return out
}
