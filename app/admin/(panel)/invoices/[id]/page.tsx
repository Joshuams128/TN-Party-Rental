import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { loadBuilderData } from '@/lib/builder-data'
import InvoiceBuilder from '@/components/admin/InvoiceBuilder'
import { blankDiscount, parseDiscountType, type Line } from '@/lib/invoice'
import { toInputValue } from '@/lib/rental'

export const dynamic = 'force-dynamic'

export default async function EditInvoicePage({ params }: { params: { id: string } }) {
  const supabase = createClient()
  // The editor's data (catalog, customers) is fetched at the same time, but a signed invoice never waits for it.
  const builderPromise = loadBuilderData()
  builderPromise.catch(() => undefined)
  const [{ data: invoice }, { data: rows }] = await Promise.all([
    supabase.from('invoices').select('*').eq('id', params.id).maybeSingle(),
    supabase.from('invoice_lines').select('*').eq('invoice_id', params.id).order('position'),
  ])
  if (!invoice) notFound()
  // A signed invoice is a record of what the customer agreed to, so it can't be edited.
  if (invoice.signed_at) redirect(`/admin/invoices/${invoice.id}/review`)
  const builder = await builderPromise

  const lines: Line[] = (rows ?? []).map((r) => ({
    key: r.id,
    item_id: r.item_id,
    name: r.name,
    description: r.description,
    image_path: r.image_path,
    price: (r.unit_price_cents / 100).toFixed(2),
    quantity: r.quantity,
    discountName: r.discount_name ?? blankDiscount.discountName,
    discountType: parseDiscountType(r.discount_type).kind,
    discountShowOnly: !parseDiscountType(r.discount_type).applies,
    discountSign: r.discount_sign === 'plus' ? 'plus' : 'minus',
    discountValue: Number(r.discount_value) > 0 ? String(Number(r.discount_value)) : '',
    rentalStart: toInputValue(r.rental_start),
    rentalEnd: toInputValue(r.rental_end),
    rentalStart2: toInputValue(r.rental_start2),
    rentalEnd2: toInputValue(r.rental_end2),
  }))

  return (
    <InvoiceBuilder
      items={builder.items}
      customers={builder.customers}
      taxLabel={builder.taxLabel}
      taxRate={builder.taxRate}
      securityTiers={builder.securityTiers}
      initial={{
        id: invoice.id,
        number: invoice.number,
        status: invoice.status,
        updatedAt: invoice.updated_at ?? null,
        fields: {
          customer_name: invoice.customer_name,
          customer_email: invoice.customer_email,
          customer_phone: invoice.customer_phone ?? '',
          customer_address: invoice.customer_address,
          customer_home_address: invoice.customer_home_address ?? '',
          rental_start: toInputValue(invoice.rental_start),
          rental_end: toInputValue(invoice.rental_end),
          issue_date: invoice.issue_date,
          due_date: invoice.due_date ?? '',
          notes: invoice.notes,
          discount: invoice.discount_cents ? (invoice.discount_cents / 100).toFixed(2) : '',
          apply_tax: invoice.apply_tax,
          owner_signature: !!invoice.include_owner_signature,
          collect_payment: !!invoice.collect_payment,
          collect_percent: (Number(invoice.collect_percent) === 100 ? 100 : 50) as 50 | 100,
          collect_is_custom: Number(invoice.collect_custom_cents) > 0,
          collect_custom: Number(invoice.collect_custom_cents) > 0 ? (Number(invoice.collect_custom_cents) / 100).toFixed(2) : '',
          collect_rest_note: invoice.collect_rest_note ?? '',
          collect_rest_covered: !!invoice.collect_rest_covered,
          cash_payment: !!invoice.cash_payment,
          security_deposit_cents: Number(invoice.security_deposit_cents) || 0,
          security_online: !!invoice.security_online,
        },
        lines,
      }}
    />
  )
}
