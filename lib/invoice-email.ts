import { escapeHtml as esc } from '@/lib/escape'
import { formatMoney } from '@/lib/money'
import { linePeriodTexts } from '@/lib/rental'
import { itemImageUrl } from '@/lib/items'
import { discountLabel, discountSignChar, rowDiscountCents, rowPriceAfterDiscountCents } from '@/lib/invoice'
import { rentalSummary, type InvoiceDoc } from '@/lib/invoice-data'
import { keyPoints } from '@/lib/terms'
import { balanceDueDate, extraPaymentNotes, formatLongDate, isCustomUpfront, remainingCents, upfrontDueCents } from '@/lib/payment'

const depositFor = (doc: InvoiceDoc) => upfrontDueCents(doc)
const balanceWhen = (doc: InvoiceDoc) => {
  const d = balanceDueDate(doc)
  return d ? `${formatLongDate(d)} (7 days before your event)` : '7 days before your event'
}

// An invoice whose online payment is already made is being sent again after a change (a signed invoice that
// was reopened). The email then says it was updated, thanks them for the payment and gives the balance,
// instead of asking for the payment a second time.
export const isUpdatedInvoice = (doc: Pick<InvoiceDoc, 'collect_payment' | 'paid_at'>): boolean => doc.collect_payment && !!doc.paid_at
const isUpdate = isUpdatedInvoice

const paidSentence = (doc: InvoiceDoc) => {
  const paid = depositFor(doc)
  const rest = remainingCents(doc) // counts the deposit and any payment requests already paid
  const what = doc.collect_percent === 100 || isCustomUpfront(doc) ? `payment of ${formatMoney(paid)}` : `${formatMoney(paid)} deposit`
  const restText =
    rest < 1
      ? ' Nothing more is due.'
      : isCustomUpfront(doc)
      ? ` The remaining ${formatMoney(rest)} ${doc.collect_rest_note ? `is paid this way: ${doc.collect_rest_note}` : 'is paid another way'}.`
      : ` The remaining ${formatMoney(rest)} is due ${balanceWhen(doc)}.`
  return `Your ${what} is paid, thank you.${restText} Please sign the updated invoice at the link below.`
}

const introText = (doc: InvoiceDoc) =>
  isUpdate(doc)
    ? `We've updated your invoice #${doc.number} from ${doc.settings.business_name}. The new version is attached as a PDF.`
    : `Please find your invoice #${doc.number} from ${doc.settings.business_name} attached as a PDF.`

// "Step 1: pay ..., Step 2: sign" for invoices that collect payment online before signing.
const upfrontSentence = (doc: InvoiceDoc) =>
  isUpdate(doc)
    ? paidSentence(doc)
    : isCustomUpfront(doc)
    ? doc.collect_rest_covered
      ? `Step 1: pay ${formatMoney(depositFor(doc))} now. The other ${formatMoney(doc.totals.total - depositFor(doc))} is covered${doc.collect_rest_note ? ` by ${doc.collect_rest_note}` : ''}, so nothing more is due. Step 2: sign. Both are on the link below.`
      : `Step 1: pay ${formatMoney(depositFor(doc))} now. The remaining ${formatMoney(doc.totals.total - depositFor(doc))} ${doc.collect_rest_note ? `is paid this way: ${doc.collect_rest_note}` : 'is paid another way'}. Step 2: sign. Both are on the link below.`
    : doc.collect_percent === 100
    ? `Step 1: pay the full amount, ${formatMoney(depositFor(doc))}. Step 2: sign. Both are on the link below.`
    : `Step 1: pay your ${formatMoney(depositFor(doc))} deposit (50%). Step 2: sign. Both are on the link below. The remaining ${formatMoney(doc.totals.total - depositFor(doc))} is due ${balanceWhen(doc)}.`

function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-CA', { year: 'numeric', month: 'long', day: 'numeric' })
}

export function invoiceSubject(doc: InvoiceDoc): string {
  return `${isUpdate(doc) ? 'Updated invoice' : 'Invoice'} #${doc.number} from ${doc.settings.business_name}`
}

// All user-entered text is escaped: this goes to customers, unlike the owner-only contact notification.
export function invoiceEmailHtml(doc: InvoiceDoc, signLink: string): string {
  const b = doc.settings
  // Item photos need absolute URLs in an email: site images live on the same host the signing link points at.
  const origin = new URL(signLink).origin
  const thumb = (path: string | null) => {
    const url = itemImageUrl(path)
    if (!url) return ''
    const abs = url.startsWith('/') ? origin + url : url
    return `<img src="${esc(abs)}" width="48" height="48" alt="" style="display:block;width:48px;height:48px;object-fit:cover;border-radius:6px;background:#f3f3f3">`
  }
  const rows = doc.lines
    .map((l) => {
      const off = rowDiscountCents(l)
      const border = off > 0 ? '' : 'border-bottom:1px solid #eee;'
      const green = 'color:#2e7d32;font-weight:bold;'
      return `<tr>
        <td style="width:60px;padding:8px 12px 8px 0;vertical-align:top;${border}">${thumb(l.image_path)}</td>
        <td style="padding:8px 0;vertical-align:top;${border}">${esc(l.name)}${l.quantity > 1 ? ` &times; ${l.quantity}` : ''}${linePeriodTexts(l, doc).map((p) => `<br><span style="font-size:12px;font-weight:bold;color:#2e7d32">${esc(p)}</span>`).join('')}</td>
        <td style="padding:8px 0;vertical-align:top;text-align:right;${border}">${formatMoney(l.unit_price_cents * l.quantity)}</td>
      </tr>${
        off > 0
          ? `<tr>
        <td style="border-bottom:1px solid #eee"></td>
        <td style="padding:0;${green}">${esc(discountLabel(l))}</td>
        <td style="padding:0;text-align:right;${green}">${discountSignChar(l)}${formatMoney(off)}</td>
      </tr><tr>
        <td style="border-bottom:1px solid #eee"></td>
        <td style="padding:2px 0 8px;border-bottom:1px solid #eee;${green}">Price after discount</td>
        <td style="padding:2px 0 8px;border-bottom:1px solid #eee;text-align:right;${green}">${formatMoney(rowPriceAfterDiscountCents(l))}</td>
      </tr>`
          : ''
      }`
    })
    .join('')
  const contact = [b.phone, b.email].filter(Boolean).map(esc).join(' &middot; ')
  // The sending address (noreply@) has no inbox, so also print where to write in case a mail app ignores Reply-To.
  const contactHtml = b.email.trim()
    ? `Questions? Reply to this email or write to <a href="mailto:${esc(b.email.trim())}">${esc(b.email.trim())}</a>.`
    : 'Reply to this email if you have any questions.'

  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;max-width:560px;margin:0 auto;line-height:1.5">
    <p>Hi ${esc(doc.customer_name || 'there')},</p>
    <p>${isUpdate(doc) ? `We've updated your invoice <strong>#${doc.number}</strong> from ${esc(b.business_name)}. The new version is attached as a PDF.` : `Please find your invoice <strong>#${doc.number}</strong> from ${esc(b.business_name)} attached as a PDF.`}</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:16px 0">${rows}
      <tr><td></td><td style="padding:10px 0 0;font-weight:bold">Total${doc.apply_tax ? ` (incl. ${esc(b.tax_label)})` : ''}</td>
          <td style="padding:10px 0 0;text-align:right;font-weight:bold">${formatMoney(doc.totals.total)}</td></tr>
    </table>
    ${doc.terms_text ? `<div style="margin:16px 0;padding:10px 14px;background:#faf8f0;border-left:4px solid #D4AF37;border-radius:4px;font-size:14px"><div style="font-size:11px;font-weight:bold;letter-spacing:1px;color:#B8941F;margin-bottom:4px">KEY TERMS</div><ul style="margin:0;padding-left:18px">${keyPoints(doc.terms_key_points).map((k) => `<li>${esc(k)}</li>`).join('')}</ul><div style="margin-top:6px">The full payment terms are in the attached PDF and on the signing page. <strong>By signing, you agree to the invoice and these terms.</strong></div></div>` : ''}
    ${doc.collect_payment ? `<p style="margin:12px 0;padding:10px 14px;background:#f6f3e8;border-left:4px solid #D4AF37;border-radius:4px">${esc(upfrontSentence(doc))}</p>` : ''}
    ${extraPaymentNotes(doc).map((n) => `<p style="margin:12px 0;padding:10px 14px;background:#f6f3e8;border-left:4px solid #D4AF37;border-radius:4px"><strong>${esc(n.label)}${n.amount !== undefined ? `: ${formatMoney(n.amount)}` : ''}</strong><br><span style="font-size:13px;color:#555">${esc(n.note)}</span></p>`).join('')}
    ${doc.due_date && !isUpdate(doc) ? `<p><strong>Due:</strong> ${formatDate(doc.due_date)}</p>` : ''}
    ${doc.notes ? `<p style="white-space:pre-line">${esc(doc.notes)}</p>` : ''}
    <p style="margin:24px 0 8px"><a href="${esc(signLink)}" style="display:inline-block;background:#D4AF37;color:#000;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:8px">Review &amp; sign invoice</a></p>
    <p style="font-size:13px;color:#666;margin:0 0 16px">Takes about 20 seconds. Nothing to download or print. Or copy this link: <br><span style="word-break:break-all">${esc(signLink)}</span></p>
    <p>${contactHtml}</p>
    <p style="margin-top:24px">Thank you,<br><strong>${esc(b.business_name)}</strong>${contact ? `<br><span style="color:#666">${contact}</span>` : ''}</p>
  </div>`
}

export function invoiceEmailText(doc: InvoiceDoc, signLink: string): string {
  const b = doc.settings
  return [
    `Hi ${doc.customer_name || 'there'},`,
    '',
    introText(doc),
    `Total: ${formatMoney(doc.totals.total)}`,
    ...(rentalSummary(doc).length ? ['Rental period:', ...rentalSummary(doc).map((r) => `  ${r}`)] : []),
    ...(doc.collect_payment ? [upfrontSentence(doc)] : []),
    ...extraPaymentNotes(doc).map((n) => `${n.label}${n.amount !== undefined ? `: ${formatMoney(n.amount)}` : ''}. ${n.note}`),
    doc.due_date && !isUpdate(doc) ? `Due: ${formatDate(doc.due_date)}` : '',
    ...(doc.terms_text ? ['', 'Key terms:', ...keyPoints(doc.terms_key_points).map((k) => `  - ${k}`), 'The full payment terms are in the attached PDF and on the signing page. By signing, you agree to the invoice and these terms.'] : []),
    doc.notes ? `\n${doc.notes}` : '',
    '',
    `Review and sign your invoice online (takes about 20 seconds, nothing to download or print):\n${signLink}`,
    '',
    b.email.trim() ? `Questions? Reply to this email or write to ${b.email.trim()}.` : 'Reply to this email if you have any questions.',
    '',
    `Thank you,\n${b.business_name}`,
  ]
    .filter((l, i, a) => l !== '' || a[i - 1] !== '')
    .join('\n')
}
