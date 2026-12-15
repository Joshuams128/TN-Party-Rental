'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ChevronDown, ChevronUp, Minus, Plus, PlusCircle, Trash2, Truck, X } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { formatMoney, parseMoneyToCents } from '@/lib/money'
import { pruneOrphanCustomers } from '@/lib/customers'
import { deleteInvoiceMessage } from './DeleteInvoiceButton'
import { blankDiscount, blankRental, computeTotals, encodeDiscountType, lineDiscountCents, lineTotalCents, type InvoiceFields, type Line } from '@/lib/invoice'
import { formatRentalPeriod } from '@/lib/rental'
import { depositCents } from '@/lib/payment'
import { tierText, type SecurityTier } from '@/lib/security-deposit'
import RentalPeriodInput from './RentalPeriodInput'
import type { Item } from '@/lib/items'
import ItemImage from './ItemImage'
import CustomLineImage from './CustomLineImage'
import ItemPicker from './ItemPicker'
import { EXTRA_HOUR_PRICE, MAX_EXTRA_HOURS, extraHoursLineAfter, isPhotoBoothLine, withCustomExtra, withExtraHours } from '@/lib/extra-hours'

// Thrown when the invoice was saved by someone/something else since this page loaded.
class ConflictError extends Error {}

export type CustomerOption = { id: string; name: string; email: string; address: string }

type Props = {
  items: Item[]
  customers: CustomerOption[]
  taxLabel: string
  taxRate: number
  securityTiers: SecurityTier[] // the refundable security deposit amounts from Settings
  initial: {
    id: string | null
    number: number | null
    status: 'draft' | 'sent'
    updatedAt: string | null // when the invoice was last saved, as loaded; used to detect stale pages
    fields: InvoiceFields
    lines: Line[]
  }
}

const input = 'mt-1 min-h-[44px] w-full rounded-lg border border-gray-700 bg-gray-800 px-3 py-2 text-white placeholder-gray-500'
// A selectable option box: highlighted in gold when chosen.
const tile = (on: boolean) => `rounded-xl border p-3 ${on ? 'border-gold bg-gold/5' : 'border-gray-700'}`
const card = 'rounded-xl border border-gray-800 bg-gray-900 p-4 sm:p-5'

type SaveState = 'idle' | 'saving' | 'saved' | 'error'

export default function InvoiceBuilder({ items, customers, taxLabel, taxRate, securityTiers, initial }: Props) {
  const router = useRouter()
  const supabase = useMemo(() => createClient(), [])

  const [fields, setFields] = useState<InvoiceFields>(initial.fields)
  const [lines, setLines] = useState<Line[]>(initial.lines)
  const [invoiceId, setInvoiceId] = useState(initial.id)
  const [number, setNumber] = useState(initial.number)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [saveError, setSaveError] = useState('')
  const [showSuggestions, setShowSuggestions] = useState(false)

  // Latest values for the async saver (state captured in closures would be stale).
  const latest = useRef({ fields, lines, invoiceId })
  latest.current = { fields, lines, invoiceId }
  const saving = useRef(false)
  const dirty = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const firstRender = useRef(true)
  const deleted = useRef(false) // once deleted, autosave must not recreate or touch the invoice
  // The owner-signature column comes from a later migration, so only write it once the owner has used it.
  const ownerSigTouched = useRef(initial.fields.owner_signature)
  const collectTouched = useRef(initial.fields.collect_payment)
  const percentTouched = useRef(initial.fields.collect_percent !== 50) // the column comes from a newer database update
  const coveredTouched = useRef(initial.fields.collect_rest_covered) // 'rest is covered' is a newer column still
  const customTouched = useRef(initial.fields.collect_is_custom || !!initial.fields.collect_rest_note) // custom amount columns are newer too
  const cashTouched = useRef(initial.fields.cash_payment) // same idea: only written once cash is chosen
  const securityTouched = useRef(initial.fields.security_deposit_cents > 0)
  const securityOnlineTouched = useRef(initial.fields.security_online) // only written once 'pay online' is chosen
  const homeTouched = useRef(!!initial.fields.customer_home_address) // the home address column comes from a newer database update
  const phoneTouched = useRef(!!initial.fields.customer_phone) // the phone column comes from a newer database update
  // Same idea for the rental period and line discounts: columns from newer migrations are only written once used.
  const knownUpdatedAt = useRef<string | null>(initial.updatedAt)
  const conflictRef = useRef(false)
  const [conflict, setConflict] = useState(false)
  const rentalTouched = useRef(!!(initial.fields.rental_start || initial.fields.rental_end))

  const totals = computeTotals(lines, fields.discount, fields.apply_tax, taxRate)
  const payMode: 'none' | 'online' | 'cash' = fields.cash_payment ? 'cash' : fields.collect_payment ? 'online' : 'none'
  function setPayMode(m: 'none' | 'online' | 'cash') {
    collectTouched.current = true
    if (m === 'cash') cashTouched.current = true // the cash column is only written once cash has been chosen
    setFields((f) => ({ ...f, collect_payment: m === 'online', cash_payment: m === 'cash' }))
  }
  // An amount saved on this invoice stays selectable even if the list in Settings has since changed.
  const securityOptions: SecurityTier[] =
    fields.security_deposit_cents > 0 && !securityTiers.some((t) => t.cents === fields.security_deposit_cents)
      ? [...securityTiers, { label: 'Saved on this invoice', cents: fields.security_deposit_cents }].sort((a, b) => a.cents - b.cents)
      : securityTiers
  const [discountOpen, setDiscountOpen] = useState<Record<string, boolean>>({})
  const [rentalOpen, setRentalOpen] = useState<Record<string, boolean>>({})
  const [secondOpen, setSecondOpen] = useState<Record<string, boolean>>({})
  const [customHoursOpen, setCustomHoursOpen] = useState<Record<string, boolean>>({})

  const persist = useCallback(async () => {
    const { fields: f, lines: ls, invoiceId: currentId } = latest.current

    // Remember the customer for type-ahead next time.
    let customerId: string | null = null
    const name = f.customer_name.trim()
    const email = f.customer_email.trim()
    const emailKey = email.toLowerCase()
    if (name && email) {
      const { data: existing } = await supabase.from('customers').select('id').eq('email', emailKey).maybeSingle()
      const row = { name, email: emailKey, address: f.customer_address.trim() }
      if (existing) {
        customerId = existing.id
        await supabase.from('customers').update(row).eq('id', existing.id)
      } else {
        const { data: created } = await supabase.from('customers').insert(row).select('id').single()
        customerId = created?.id ?? null
      }
    }

    const row = {
      customer_id: customerId,
      customer_name: name,
      customer_email: email,
      ...(phoneTouched.current ? { customer_phone: f.customer_phone.trim() } : {}),
      ...(homeTouched.current ? { customer_home_address: f.customer_home_address.trim() } : {}),
      customer_address: f.customer_address.trim(),
      issue_date: f.issue_date,
      due_date: f.due_date || null,
      notes: f.notes.trim(),
      discount_cents: parseMoneyToCents(f.discount) ?? 0,
      apply_tax: f.apply_tax,
      ...(ownerSigTouched.current ? { include_owner_signature: f.owner_signature } : {}),
      // Only written once used, so databases without the deposit update keep saving normal invoices.
      ...(collectTouched.current ? { collect_payment: f.collect_payment } : {}),
      ...(percentTouched.current ? { collect_percent: f.collect_percent } : {}),
      // A custom amount to pay online now (the rest is paid another way). Only written once the owner has used it.
      ...(customTouched.current
        ? {
            collect_custom_cents: f.collect_is_custom ? parseMoneyToCents(f.collect_custom) || null : null,
            collect_rest_note: f.collect_is_custom ? f.collect_rest_note.trim().slice(0, 100) : '',
          }
        : {}),
      ...(coveredTouched.current ? { collect_rest_covered: f.collect_is_custom && f.collect_rest_covered } : {}),
      ...(cashTouched.current ? { cash_payment: f.cash_payment } : {}),
      ...(securityTouched.current ? { security_deposit_cents: f.security_deposit_cents } : {}),
      ...(securityOnlineTouched.current ? { security_online: f.security_online && f.security_deposit_cents > 0 } : {}),
      // A sent invoice whose security deposit was changed needs a fresh Square link: the old one is switched off until it is sent again.
      ...(initial.status === 'sent' && (securityTouched.current || securityOnlineTouched.current) &&
      (f.security_deposit_cents !== initial.fields.security_deposit_cents || f.security_online !== initial.fields.security_online)
        ? { security_pay_url: null }
        : {}),
      ...(rentalTouched.current ? { rental_start: f.rental_start || null, rental_end: f.rental_end || null } : {}),
      updated_at: new Date().toISOString(),
    }

    let id = currentId
    if (!id) {
      const { data: s, error: sErr } = await supabase.from('business_settings').select('next_invoice_number').eq('id', 1).single()
      if (sErr) throw sErr
      const { data: created, error: iErr } = await supabase
        .from('invoices')
        .insert({ ...row, tax_rate: taxRate, number: s.next_invoice_number })
        .select('id, number')
        .single()
      if (iErr) throw iErr
      await supabase.from('business_settings').update({ next_invoice_number: created.number + 1 }).eq('id', 1)
      id = created.id as string
      setInvoiceId(id)
      setNumber(created.number)
      latest.current.invoiceId = id
      window.history.replaceState(null, '', `/admin/invoices/${id}`)
    } else {
      // Only save if nobody saved a newer version meanwhile; otherwise this (older) page would overwrite their items.
      let update = supabase.from('invoices').update(row).eq('id', id)
      if (knownUpdatedAt.current) update = update.eq('updated_at', knownUpdatedAt.current)
      const { data: hit, error } = await update.select('id')
      if (error) throw error
      if (knownUpdatedAt.current && (!hit || hit.length === 0)) throw new ConflictError()
    }
    knownUpdatedAt.current = row.updated_at

    // Replace the lines wholesale, but NEVER delete before the new ones are safely saved: if the insert fails
    // (e.g. the database is missing a column), the previously saved items must still be there.
    const { data: oldRows, error: oldErr } = await supabase.from('invoice_lines').select('id').eq('invoice_id', id)
    if (oldErr) throw oldErr
    const oldIds = (oldRows ?? []).map((r) => r.id as string)
    if (ls.length > 0) {
      const anyDiscount = ls.some((l) => l.discountName.trim() || Number(l.discountValue) > 0)
      const anyLineRental = ls.some((l) => l.rentalStart || l.rentalEnd)
      const anyLineRental2 = ls.some((l) => l.rentalStart2 || l.rentalEnd2)
      const anyShowOnly = ls.some((l) => l.discountShowOnly)
      const { error: insErr } = await supabase.from('invoice_lines').insert(
        ls.map((l, position) => ({
          invoice_id: id,
          item_id: l.item_id,
          position,
          name: l.name.trim() || 'Item',
          description: l.description,
          image_path: l.image_path,
          unit_price_cents: parseMoneyToCents(l.price) ?? 0,
          quantity: l.quantity,
          ...(anyDiscount
            ? {
                discount_name: l.discountName.trim(),
                discount_type: encodeDiscountType(l.discountType, !l.discountShowOnly),
                discount_value: Number(l.discountValue) || 0,
                // Only sent once a show-only discount exists, so older databases keep saving normal invoices.
                ...(anyShowOnly ? { discount_sign: l.discountSign } : {}),
              }
            : {}),
          ...(anyLineRental ? { rental_start: l.rentalStart || null, rental_end: l.rentalEnd || null } : {}),
          // Only sent once a second period is used, so databases without the newest column keep working.
          ...(anyLineRental2 ? { rental_start2: l.rentalStart2 || null, rental_end2: l.rentalEnd2 || null } : {}),
        }))
      )
      if (insErr) throw insErr
    }
    // Only now that the new lines exist, remove the previous ones.
    if (oldIds.length > 0) {
      const { error: delErr } = await supabase.from('invoice_lines').delete().in('id', oldIds)
      if (delErr) throw delErr
    }
  }, [supabase, taxRate])

  const flush = useCallback(async (): Promise<boolean> => {
    if (deleted.current) return true
    if (conflictRef.current) return false
    if (saving.current) {
      dirty.current = true
      return true
    }
    const { fields: f, lines: ls, invoiceId: id } = latest.current
    const hasContent = !!id || ls.length > 0 || f.customer_name.trim() || f.customer_email.trim() || f.notes.trim()
    if (!hasContent) return true

    saving.current = true
    dirty.current = false
    setSaveState('saving')
    let ok = true
    try {
      await persist()
      setSaveState('saved')
      setSaveError('')
    } catch (e) {
      ok = false
      if (e instanceof ConflictError) {
        conflictRef.current = true
        setConflict(true)
      }
      setSaveState('error')
      setSaveError(e instanceof Error ? e.message : (e as { message?: string })?.message ?? 'Could not save')
    } finally {
      saving.current = false
      if (dirty.current) void flush()
    }
    return ok
  }, [persist])

  // Save everything right now (skipping the debounce), then open the review screen.
  const [opening, setOpening] = useState(false)
  async function openReview() {
    setOpening(true)
    clearTimeout(timer.current)
    while (saving.current) await new Promise((r) => setTimeout(r, 100))
    const ok = await flush()
    while (saving.current) await new Promise((r) => setTimeout(r, 100))
    const id = latest.current.invoiceId
    setOpening(false)
    if (ok && id) router.push(`/admin/invoices/${id}/review`)
  }
  const canReview = lines.length > 0 && !opening

  // Autosave shortly after the owner stops typing.
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    setSaveState('idle')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => void flush(), 800)
    return () => clearTimeout(timer.current)
  }, [fields, lines, flush])

  // Warn before leaving with unsaved changes.
  useEffect(() => {
    function onBeforeUnload(e: BeforeUnloadEvent) {
      if (saving.current || timer.current) {
        if (saveState === 'idle' || saveState === 'saving') e.preventDefault()
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [saveState])

  const setField = <K extends keyof InvoiceFields>(key: K, value: InvoiceFields[K]) =>
    setFields((f) => ({ ...f, [key]: value }))

  // separate = true adds another line for the same item (e.g. rented at a different time) instead of raising the quantity.
  function addItem(item: Item, separate = false) {
    setLines((ls) => {
      const existing = separate ? undefined : ls.find((l) => l.item_id === item.id)
      if (existing) return ls.map((l) => (l.key === existing.key ? { ...l, quantity: l.quantity + 1 } : l))
      return [
        ...ls,
        {
          key: crypto.randomUUID(),
          item_id: item.id,
          name: item.name,
          description: item.description,
          image_path: item.image_path,
          price: (item.price_cents / 100).toFixed(2),
          quantity: 1,
          ...blankDiscount,
          ...blankRental,
        },
      ]
    })
  }

  function addCustom() {
    setLines((ls) => [
      ...ls,
      { key: crypto.randomUUID(), item_id: null, name: '', description: '', image_path: null, price: '', quantity: 1, ...blankDiscount, ...blankRental },
    ])
  }

  // A ready-made line for the delivery & setup charge: she only types the amount. It is an ordinary line, so it is
  // taxed, discounted, printed and tracked like everything else.
  function addDeliveryFee() {
    setLines((ls) => [
      ...ls,
      { key: crypto.randomUUID(), item_id: null, name: 'Delivery & setup fee', description: '', image_path: null, price: '', quantity: 1, ...blankDiscount, ...blankRental },
    ])
  }

  const updateLine = (key: string, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  // Removing a photo booth also removes its extra hours line right below it.
  const removeLine = (key: string) =>
    setLines((ls) => {
      const i = ls.findIndex((l) => l.key === key)
      const extra = i >= 0 && isPhotoBoothLine(ls[i]) ? extraHoursLineAfter(ls, i) : undefined
      return ls.filter((l) => l.key !== key && l.key !== extra?.key)
    })
  const setExtraHours = (boothKey: string, hours: number) => {
    setCustomHoursOpen((o) => ({ ...o, [boothKey]: false }))
    setLines((ls) => withExtraHours(ls, boothKey, hours, () => crypto.randomUUID()))
  }
  const setCustomExtra = (boothKey: string, price: string) => {
    setCustomHoursOpen((o) => ({ ...o, [boothKey]: true }))
    setLines((ls) => withCustomExtra(ls, boothKey, price, () => crypto.randomUUID()))
  }
  // Swap a line with its neighbour: the order here is the order customers see on the invoice, PDF and emails.
  const moveLine = (key: string, dir: -1 | 1) =>
    setLines((ls) => {
      const i = ls.findIndex((l) => l.key === key)
      const j = i + dir
      if (i < 0 || j < 0 || j >= ls.length) return ls
      const next = [...ls]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })

  const quantities = useMemo(() => {
    const q: Record<string, number> = {}
    for (const l of lines) if (l.item_id) q[l.item_id] = (q[l.item_id] ?? 0) + l.quantity
    return q
  }, [lines])

  const suggestions = useMemo(() => {
    const q = fields.customer_name.trim().toLowerCase()
    if (q.length < 1) return []
    return customers.filter((c) => c.name.toLowerCase().includes(q) && c.name.toLowerCase() !== q).slice(0, 5)
  }, [customers, fields.customer_name])

  function pickCustomer(c: CustomerOption) {
    // The event location is different for every event, so only the contact details are filled in.
    setFields((f) => ({ ...f, customer_name: c.name, customer_email: c.email }))
    setShowSuggestions(false)
  }

  async function deleteDraft() {
    if (!invoiceId) {
      deleted.current = true
      clearTimeout(timer.current)
      return router.push('/admin/invoices')
    }
    if (!confirm(deleteInvoiceMessage(number ?? 0, initial.status))) return
    deleted.current = true
    clearTimeout(timer.current)
    while (saving.current) await new Promise((r) => setTimeout(r, 100))
    // A draft is erased; an invoice that was already sent is only moved to "Deleted invoices" (kept for records).
    const { error } =
      initial.status === 'draft'
        ? await supabase.from('invoices').delete().eq('id', invoiceId)
        : await supabase.from('invoices').update({ deleted_at: new Date().toISOString() }).eq('id', invoiceId)
    if (error) {
      deleted.current = false
      return setSaveError(/deleted_at/.test(error.message) ? 'Run the “keep deleted invoices” database update (0016) in Supabase first, then try again.' : error.message)
    }
    if (initial.status === 'draft') await pruneOrphanCustomers(supabase)
    router.push('/admin/invoices')
    router.refresh()
  }

  const statusText =
    saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Draft saved' : saveState === 'error' ? 'Not saved' : ''

  return (
    <div className="grid gap-5 pb-24 lg:grid-cols-[1fr_320px]">
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-2xl font-bold">
            {number ? `Invoice #${number}` : 'New invoice'}{' '}
            <span className="ml-2 rounded-full bg-gray-800 px-2 py-0.5 align-middle text-xs font-medium capitalize text-gray-300">
              {initial.status}
            </span>
          </h1>
          <span className={`text-sm ${saveState === 'error' ? 'text-red-400' : 'text-gray-400'}`} aria-live="polite">
            {statusText}
          </span>
        </div>
        {conflict ? (
          <div role="alert" className="space-y-3 rounded-lg border border-red-800 bg-red-950 p-4 text-sm text-red-200">
            <p className="font-semibold">This invoice was changed somewhere else, so your edits here were not saved.</p>
            <p>This usually means it&apos;s open in another tab, or this page is an older copy. Reload to see the latest version, then re-apply what you just changed. Nothing has been overwritten.</p>
            <button type="button" onClick={() => window.location.reload()} className="min-h-[44px] rounded-lg bg-white px-4 font-semibold text-black">
              Reload the latest version
            </button>
          </div>
        ) : (
          saveError && <p role="alert" className="rounded-lg bg-red-950 p-3 text-sm text-red-300">Couldn&apos;t save: {saveError}</p>
        )}

        {/* Customer */}
        <section className={card}>
          <h2 className="mb-3 font-semibold">Customer</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="relative block text-sm font-medium">
              Name
              <input
                value={fields.customer_name}
                onChange={(e) => {
                  setField('customer_name', e.target.value)
                  setShowSuggestions(true)
                }}
                onFocus={() => setShowSuggestions(true)}
                onBlur={() => setTimeout(() => setShowSuggestions(false), 150)}
                className={input}
                autoComplete="off"
                placeholder="Customer name"
              />
              {showSuggestions && suggestions.length > 0 && (
                <ul className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-lg border border-gray-700 bg-gray-900 shadow-xl">
                  {suggestions.map((c) => (
                    <li key={c.id}>
                      <button type="button" onMouseDown={() => pickCustomer(c)} className="block w-full px-3 py-2 text-left hover:bg-gray-800">
                        <span className="font-medium">{c.name}</span>
                        <span className="block text-xs text-gray-400">{c.email}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </label>
            <label className="block text-sm font-medium">
              Email
              <input type="email" value={fields.customer_email} onChange={(e) => setField('customer_email', e.target.value)} className={input} placeholder="name@example.com" />
            </label>
            <label className="block text-sm font-medium sm:col-span-2">
              Phone <span className="font-normal text-gray-400">(optional)</span>
              <input
                type="tel"
                inputMode="tel"
                autoComplete="off"
                value={fields.customer_phone}
                onChange={(e) => {
                  phoneTouched.current = true
                  setField('customer_phone', e.target.value)
                }}
                className={input}
                placeholder="(416) 555-0100"
              />
            </label>
            <label className="block text-sm font-medium sm:col-span-2">
              Home address <span className="font-normal text-gray-400">(optional)</span>
              <textarea
                value={fields.customer_home_address}
                onChange={(e) => {
                  homeTouched.current = true
                  setField('customer_home_address', e.target.value)
                }}
                rows={2}
                autoComplete="off"
                className={input}
                placeholder="Customer’s home address"
              />
            </label>
            <label className="block text-sm font-medium sm:col-span-2">
              Event location
              <textarea value={fields.customer_address} onChange={(e) => setField('customer_address', e.target.value)} rows={2} className={input} placeholder="Venue name and address" />
            </label>
            <div className="sm:col-span-2">
              <p className="mb-1 text-sm font-medium">Rental period for all items <span className="font-normal text-gray-400">(optional)</span></p>
              <p className="mb-2 text-xs text-gray-400">Shows in green under each item. An item with its own time (below) shows that instead.</p>
              <RentalPeriodInput
                start={fields.rental_start}
                end={fields.rental_end}
                onChange={(rental_start, rental_end) => {
                  rentalTouched.current = true
                  setFields((f) => ({ ...f, rental_start, rental_end }))
                }}
              />
            </div>
          </div>
        </section>

        {/* Items */}
        <section className={card}>
          <h2 className="mb-3 font-semibold">Items</h2>
          <ItemPicker items={items} quantities={quantities} onAdd={(item) => addItem(item)} onAddSeparate={(item) => addItem(item, true)} />

          {lines.length === 0 ? (
            <p className="py-8 text-center text-sm text-gray-400">Search above to add items to this invoice.</p>
          ) : (
            <ul className="mt-4 divide-y divide-gray-800">
              {lines.map((l, idx) => {
                const booth = isPhotoBoothLine(l)
                const extraLine = booth ? extraHoursLineAfter(lines, idx) : undefined
                const extraHours = extraLine?.quantity ?? 0
                const hourCents = parseMoneyToCents(EXTRA_HOUR_PRICE) ?? 0
                // Custom: chosen from the list, or an extra time line whose price is not the usual hourly rate.
                const customExtra = !!extraLine && (!!customHoursOpen[l.key] || parseMoneyToCents(extraLine.price) !== hourCents)
                const rentalNow = !!(rentalOpen[l.key] || l.rentalStart || l.rentalEnd)
                const second = !!(secondOpen[l.key] || l.rentalStart2 || l.rentalEnd2)
                const discountNow = !!(discountOpen[l.key] || l.discountName || Number(l.discountValue) > 0)
                return (
                // Phone: photo + name + remove on one row, quantity / price / total on the next. Desktop: a single row.
                <li key={l.key} className={`py-4 sm:py-3 ${!l.item_id && /^delivery/i.test(l.name.trim()) ? 'rounded-lg border-l-4 border-gold bg-gold/5 pl-3' : ''}`}>
                  {!l.item_id && /^delivery/i.test(l.name.trim()) && (
                    <p className="mb-2 flex items-center gap-1.5 text-[11px] font-bold tracking-widest text-gold"><Truck size={14} /> DELIVERY &amp; SETUP</p>
                  )}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-3 sm:flex-nowrap sm:gap-y-0">
                  {l.item_id ? (
                    <ItemImage path={l.image_path} className="h-14 w-14" />
                  ) : (
                    <CustomLineImage path={l.image_path} name={l.name} onChange={(image_path) => updateLine(l.key, { image_path })} />
                  )}
                  <div className="min-w-0 flex-1 basis-0">
                    {l.item_id ? (
                      <p className="font-medium leading-snug">{l.name}</p>
                    ) : (
                      <input
                        value={l.name}
                        onChange={(e) => updateLine(l.key, { name: e.target.value })}
                        placeholder="Custom item (e.g. Delivery)"
                        className="h-11 w-full rounded-lg border border-gray-700 bg-gray-800 px-3 text-white placeholder-gray-500"
                        autoFocus={!l.name}
                      />
                    )}
                    {[formatRentalPeriod(l.rentalStart, l.rentalEnd), formatRentalPeriod(l.rentalStart2, l.rentalEnd2)].filter(Boolean).map((p, i) => (
                      <p key={i} className="mt-0.5 text-xs font-medium text-green-400">{p}</p>
                    ))}
                  </div>
                  <button
                    type="button"
                    aria-label={`Remove ${l.name || 'item'}`}
                    onClick={() => removeLine(l.key)}
                    className="flex h-11 w-11 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-800 hover:text-red-400 sm:order-1"
                  >
                    <X size={18} />
                  </button>
                  <span aria-hidden className="h-0 w-full sm:hidden" />
                  <div className="flex h-11 shrink-0 items-center rounded-lg border border-gray-700">
                    <button type="button" aria-label="Decrease quantity" onClick={() => updateLine(l.key, { quantity: Math.max(1, l.quantity - 1) })} className="flex h-11 w-10 items-center justify-center rounded-l-lg hover:bg-gray-800">
                      <Minus size={16} />
                    </button>
                    <input
                      aria-label="Quantity"
                      inputMode="numeric"
                      value={l.quantity}
                      onChange={(e) => updateLine(l.key, { quantity: Math.max(1, parseInt(e.target.value.replace(/\D/g, ''), 10) || 1) })}
                      className="h-11 w-10 bg-transparent text-center"
                    />
                    <button type="button" aria-label="Increase quantity" onClick={() => updateLine(l.key, { quantity: l.quantity + 1 })} className="flex h-11 w-10 items-center justify-center rounded-r-lg hover:bg-gray-800">
                      <Plus size={16} />
                    </button>
                  </div>
                  <label className="relative min-w-[5.5rem] flex-1 sm:flex-none">
                    <span className="sr-only">Unit price</span>
                    <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
                    <input
                      inputMode="decimal"
                      value={l.price}
                      onChange={(e) => updateLine(l.key, { price: e.target.value })}
                      placeholder="0.00"
                      className="h-11 w-full min-w-0 rounded-lg border border-gray-700 bg-gray-800 pl-6 pr-3 text-right text-white sm:w-28"
                    />
                  </label>
                  <span className="ml-auto min-w-[4.5rem] text-right font-semibold sm:ml-0 sm:w-24">{formatMoney(lineTotalCents(l))}</span>
                  </div>

                  {/* Photo booths: pick extra hours beyond the 2-hour rental (or a custom amount); added as a line right below. */}
                  {booth && (
                    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm sm:ml-[68px]">
                      <label htmlFor={`extra-${l.key}`} className="font-medium text-gray-300">Extra hours</label>
                      <select
                        id={`extra-${l.key}`}
                        value={customExtra ? 'custom' : String(extraHours)}
                        onChange={(e) =>
                          e.target.value === 'custom' ? setCustomExtra(l.key, extraLine ? (((parseMoneyToCents(extraLine.price) ?? 0) * extraLine.quantity) / 100).toFixed(2) : '') : setExtraHours(l.key, Number(e.target.value))
                        }
                        className="h-11 rounded-lg border border-gray-700 bg-gray-800 px-3 text-white"
                      >
                        <option value="0">None (2-hour rental)</option>
                        {Array.from({ length: Math.max(MAX_EXTRA_HOURS, customExtra ? 0 : extraHours) }, (_, k) => k + 1).map((h) => (
                          <option key={h} value={h}>
                            {h} extra hour{h === 1 ? '' : 's'} (+{formatMoney(h * hourCents)})
                          </option>
                        ))}
                        <option value="custom">Custom amount</option>
                      </select>
                      {customExtra && extraLine ? (
                        <label className="relative">
                          <span className="sr-only">Custom amount for extra time</span>
                          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
                          <input
                            inputMode="decimal"
                            value={extraLine.quantity === 1 ? extraLine.price : ((parseMoneyToCents(extraLine.price) ?? 0) * extraLine.quantity / 100).toFixed(2)}
                            onChange={(e) => setCustomExtra(l.key, e.target.value)}
                            placeholder="0.00"
                            autoFocus={!extraLine.price}
                            className="h-11 w-28 rounded-lg border border-gray-700 bg-gray-800 pl-6 pr-3 text-right text-white"
                          />
                        </label>
                      ) : (
                        <span className="text-xs text-gray-500">{formatMoney(hourCents)} per hour</span>
                      )}
                    </div>
                  )}

                  {/* Optional discount on just this item or service, with a name the customer sees. */}
                  {rentalNow && (
                    <div className="mt-3 rounded-lg border border-gray-800 bg-gray-950/60 p-3 sm:ml-[68px]">
                      <p className="mb-1 text-xs font-medium text-gray-400">Rental period for this item</p>
                      <RentalPeriodInput
                        key={l.key}
                        start={l.rentalStart}
                        end={l.rentalEnd}
                        onChange={(rentalStart, rentalEnd) => updateLine(l.key, { rentalStart, rentalEnd })}
                      />
                      {second ? (
                        <div className="mt-3 border-t border-gray-800 pt-3">
                          <p className="mb-1 text-xs font-medium text-gray-400">Second time for this item</p>
                          <RentalPeriodInput
                            key={`${l.key}-2`}
                            start={l.rentalStart2}
                            end={l.rentalEnd2}
                            onChange={(rentalStart2, rentalEnd2) => updateLine(l.key, { rentalStart2, rentalEnd2 })}
                          />
                          <div className="text-right">
                            <button
                              type="button"
                              onClick={() => {
                                updateLine(l.key, { rentalStart2: '', rentalEnd2: '' })
                                setSecondOpen((o) => ({ ...o, [l.key]: false }))
                              }}
                              className="min-h-[44px] text-sm text-gray-400 hover:text-red-400"
                            >
                              Remove second time
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setSecondOpen((o) => ({ ...o, [l.key]: true }))}
                          className="mt-1 min-h-[44px] text-sm text-gray-400 hover:text-gold"
                        >
                          + Add a second time (e.g. 10–3, then 4–7)
                        </button>
                      )}
                      <div className="text-right">
                        <button
                          type="button"
                          onClick={() => {
                            updateLine(l.key, { ...blankRental })
                            setRentalOpen((o) => ({ ...o, [l.key]: false }))
                            setSecondOpen((o) => ({ ...o, [l.key]: false }))
                          }}
                          className="min-h-[44px] text-sm text-gray-400 hover:text-red-400"
                        >
                          Remove rental period
                        </button>
                      </div>
                    </div>
                  )}

                  {discountNow ? (
                    <div className="mt-3 rounded-lg border border-gray-800 bg-gray-950/60 p-3 sm:ml-[68px]">
                      <div className="grid gap-3 sm:grid-cols-[1fr_auto_8rem]">
                        <label className="block text-xs font-medium text-gray-400">
                          Discount name
                          <input
                            value={l.discountName}
                            onChange={(e) => updateLine(l.key, { discountName: e.target.value })}
                            placeholder="e.g. Repeat customer"
                            className="mt-1 h-11 w-full rounded-lg border border-gray-700 bg-gray-800 px-3 text-base text-white placeholder-gray-500"
                          />
                        </label>
                        <div role="group" aria-label="Discount type" className="flex h-11 self-end overflow-hidden rounded-lg border border-gray-700">
                          {(['amount', 'percent'] as const).map((t) => (
                            <button
                              key={t}
                              type="button"
                              aria-pressed={l.discountType === t}
                              onClick={() => updateLine(l.key, { discountType: t })}
                              className={`w-16 text-sm font-semibold ${l.discountType === t ? 'bg-gold text-black' : 'text-gray-300 hover:bg-gray-800'}`}
                            >
                              {t === 'amount' ? '$ off' : '% off'}
                            </button>
                          ))}
                        </div>
                        <label className="block text-xs font-medium text-gray-400">
                          {l.discountType === 'percent' ? 'Percent' : 'Amount'}
                          <input
                            inputMode="decimal"
                            value={l.discountValue}
                            onChange={(e) => updateLine(l.key, { discountValue: e.target.value })}
                            placeholder={l.discountType === 'percent' ? '10' : '0.00'}
                            className="mt-1 h-11 w-full rounded-lg border border-gray-700 bg-gray-800 px-3 text-right text-base text-white"
                          />
                        </label>
                      </div>
                      <div role="radiogroup" aria-label="What this discount does" className="mt-3 grid gap-2 sm:grid-cols-2">
                        {[
                          { showOnly: false, title: 'Take it off the price', note: 'The customer pays less. Example: $10 off a $70 item makes it $60.' },
                          { showOnly: true, title: 'Show only, price stays the same', note: 'The invoice lists the discount but the price does not change. Use it for something you are giving free, like an extra hour.' },
                        ].map((o) => (
                          <button
                            key={o.title}
                            type="button"
                            role="radio"
                            aria-checked={l.discountShowOnly === o.showOnly}
                            onClick={() => updateLine(l.key, { discountShowOnly: o.showOnly })}
                            className={`rounded-lg border p-3 text-left text-sm ${
                              l.discountShowOnly === o.showOnly ? 'border-gold bg-gold/10' : 'border-gray-700 hover:bg-gray-800'
                            }`}
                          >
                            <span className="flex items-center gap-2 font-semibold">
                              <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${l.discountShowOnly === o.showOnly ? 'border-gold' : 'border-gray-500'}`}>
                                {l.discountShowOnly === o.showOnly && <span className="h-2 w-2 rounded-full bg-gold" />}
                              </span>
                              {o.title}
                            </span>
                            <span className="mt-1 block text-xs text-gray-400">{o.note}</span>
                          </button>
                        ))}
                      </div>
                      {l.discountShowOnly && (
                        <div className="mt-1 flex flex-wrap items-center gap-3 text-sm">
                          <span className="text-xs font-medium text-gray-400">Show the amount as</span>
                          <div role="group" aria-label="Show the amount as" className="flex h-11 overflow-hidden rounded-lg border border-gray-700">
                            {(['minus', 'plus'] as const).map((sg) => (
                              <button
                                key={sg}
                                type="button"
                                aria-pressed={l.discountSign === sg}
                                onClick={() => updateLine(l.key, { discountSign: sg })}
                                className={`w-28 text-sm font-semibold ${l.discountSign === sg ? 'bg-gold text-black' : 'text-gray-300 hover:bg-gray-800'}`}
                              >
                                {sg === 'minus' ? `−${formatMoney(lineDiscountCents(l) || 12500)}` : `+${formatMoney(lineDiscountCents(l) || 12500)}`}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <div className="mt-2 flex items-center justify-between gap-3 text-sm">
                        <span className={`min-w-0 ${lineDiscountCents(l) > 0 ? 'font-medium text-green-400' : 'text-gray-500'}`}>
                          {lineDiscountCents(l) > 0
                            ? l.discountShowOnly
                              ? `${l.discountName.trim() || 'Discount'}: ${l.discountSign === 'plus' ? '+' : '−'}${formatMoney(lineDiscountCents(l))} shown. Price stays ${formatMoney(lineTotalCents(l))}.`
                              : `${l.discountName.trim() || 'Discount'}: −${formatMoney(lineDiscountCents(l))}`
                            : 'Enter an amount to apply'}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            updateLine(l.key, { ...blankDiscount })
                            setDiscountOpen((o) => ({ ...o, [l.key]: false }))
                          }}
                          className="min-h-[44px] shrink-0 whitespace-nowrap text-gray-400 hover:text-red-400"
                        >
                          Remove discount
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {(!rentalNow || !discountNow || lines.length > 1) && (
                    <div className="mt-1 flex flex-wrap items-center gap-x-5 sm:ml-[68px]">
                      {!rentalNow && (
                        <button
                          type="button"
                          onClick={() => setRentalOpen((o) => ({ ...o, [l.key]: true }))}
                          className="min-h-[44px] text-sm text-gray-400 hover:text-gold"
                        >
                          + Rental period for this item
                        </button>
                      )}
                      {!discountNow && (
                        <button
                          type="button"
                          onClick={() => setDiscountOpen((o) => ({ ...o, [l.key]: true }))}
                          className="min-h-[44px] text-sm text-gray-400 hover:text-gold"
                        >
                          + Discount this item
                        </button>
                      )}
                      {lines.length > 1 && (
                        <span className="ml-auto flex items-center">
                          <button
                            type="button"
                            onClick={() => moveLine(l.key, -1)}
                            disabled={lines[0].key === l.key}
                            aria-label={`Move ${l.name || 'this item'} up`}
                            className="flex h-11 w-11 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-800 hover:text-gold disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-400"
                          >
                            <ChevronUp size={20} />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveLine(l.key, 1)}
                            disabled={lines[lines.length - 1].key === l.key}
                            aria-label={`Move ${l.name || 'this item'} down`}
                            className="flex h-11 w-11 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-800 hover:text-gold disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-400"
                          >
                            <ChevronDown size={20} />
                          </button>
                        </span>
                      )}
                    </div>
                  )}
                </li>
                )
              })}
            </ul>
          )}

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <button type="button" onClick={addCustom} className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-gray-700 px-4 text-sm font-medium text-gray-200 hover:border-gold hover:text-gold">
              <PlusCircle size={18} /> Add a custom item
            </button>
            <button type="button" onClick={addDeliveryFee} className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-gold bg-gold/10 px-4 text-sm font-semibold text-gold hover:bg-gold/20">
              <Truck size={18} /> Add delivery &amp; setup fee
            </button>
          </div>
        </section>

        {/* Invoice details */}
        <section className={card}>
          <h2 className="font-semibold">Invoice details</h2>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium">
              Invoice date
              <input type="date" value={fields.issue_date} onChange={(e) => setField('issue_date', e.target.value)} className={input} />
            </label>
            <label className="block text-sm font-medium">
              Due date <span className="font-normal text-gray-400">(optional)</span>
              <input type="date" value={fields.due_date} onChange={(e) => setField('due_date', e.target.value)} className={input} />
            </label>
            <label className="block text-sm font-medium">
              Discount <span className="font-normal text-gray-400">(optional)</span>
              <div className="relative">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
                <input inputMode="decimal" value={fields.discount} onChange={(e) => setField('discount', e.target.value)} className={`${input} pl-7`} placeholder="0.00" />
              </div>
            </label>
            <div className="hidden sm:block" />
            <label className="block text-sm font-medium sm:col-span-2">
              Notes <span className="font-normal text-gray-400">(optional, shown on the invoice)</span>
              <textarea value={fields.notes} onChange={(e) => setField('notes', e.target.value)} rows={3} className={input} placeholder="Event date, delivery details, thank-you message…" />
            </label>
          </div>
          <div className="mt-4 space-y-1 border-t border-gray-800 pt-3">
            <label className="flex min-h-[44px] items-center gap-3 text-sm">
              <input type="checkbox" checked={fields.apply_tax} onChange={(e) => setField('apply_tax', e.target.checked)} className="h-5 w-5 accent-[#D4AF37]" />
              Charge {taxLabel} ({taxRate}%)
            </label>
            <label className="flex min-h-[44px] items-center gap-3 text-sm">
              <input
                type="checkbox"
                checked={fields.owner_signature}
                onChange={(e) => {
                  ownerSigTouched.current = true
                  setField('owner_signature', e.target.checked)
                }}
                className="h-5 w-5 accent-[#D4AF37]"
              />
              <span>Include my signature <span className="text-gray-400">(save it once under Settings. The customer always signs online.)</span></span>
            </label>
          </div>
        </section>

        {/* How the customer pays: just sign, pay online (Square) first, or cash (a note on the invoice). */}
        <section className={card}>
          <h2 className="font-semibold">Payment</h2>
          <p className="mb-3 text-xs text-gray-400">Choose how the customer pays.</p>
          <fieldset className="space-y-2">
            <legend className="sr-only">How the customer pays</legend>
            <label className={`${tile(payMode === 'none')} flex min-h-[44px] cursor-pointer items-start gap-3`}>
              <input type="radio" name="payMode" checked={payMode === 'none'} onChange={() => setPayMode('none')} className="mt-0.5 h-5 w-5 shrink-0 accent-[#D4AF37]" />
              <span className="text-sm">
                Signing only
                <span className="block text-xs text-gray-400">The customer just signs. Nothing is collected here.</span>
              </span>
            </label>

            <div className={tile(payMode === 'online')}>
              <label className="flex min-h-[44px] cursor-pointer items-start gap-3">
                <input type="radio" name="payMode" checked={payMode === 'online'} onChange={() => setPayMode('online')} className="mt-0.5 h-5 w-5 shrink-0 accent-[#D4AF37]" />
                <span className="text-sm">
                  Collect payment online <span className="text-gray-400">(Square)</span>
                  <span className="block text-xs text-gray-400">The customer pays first, then signs.</span>
                </span>
              </label>
              {payMode === 'online' && (
                <div className="mt-3 space-y-2 border-t border-gray-800 pt-3">
                  <p className="text-xs font-medium uppercase tracking-wide text-gray-400">How much now?</p>
                  <label className={`${tile(!fields.collect_is_custom && fields.collect_percent === 50)} flex min-h-[44px] cursor-pointer items-center gap-3`}>
                    <input
                      type="radio"
                      name="collectPercent"
                      checked={!fields.collect_is_custom && fields.collect_percent === 50}
                      onChange={() => {
                        percentTouched.current = true
                        setFields((f) => ({ ...f, collect_percent: 50, collect_is_custom: false }))
                      }}
                      className="h-5 w-5 accent-[#D4AF37]"
                    />
                    <span className="text-sm">
                      50% deposit: <strong>{formatMoney(depositCents(totals.total))}</strong> now
                      <span className="block text-xs text-gray-400">The other {formatMoney(totals.total - depositCents(totals.total))} is due 7 days before the event.</span>
                    </span>
                  </label>
                  <label className={`${tile(!fields.collect_is_custom && fields.collect_percent === 100)} flex min-h-[44px] cursor-pointer items-center gap-3`}>
                    <input
                      type="radio"
                      name="collectPercent"
                      checked={!fields.collect_is_custom && fields.collect_percent === 100}
                      onChange={() => {
                        percentTouched.current = true
                        setFields((f) => ({ ...f, collect_percent: 100, collect_is_custom: false }))
                      }}
                      className="h-5 w-5 accent-[#D4AF37]"
                    />
                    <span className="text-sm">
                      100% in full: <strong>{formatMoney(totals.total)}</strong> now
                      <span className="block text-xs text-gray-400">Nothing left to pay afterwards.</span>
                    </span>
                  </label>
                  <div className={tile(fields.collect_is_custom)}>
                  <label className="flex min-h-[44px] items-center gap-3 text-sm">
                    <input
                      type="radio"
                      name="collectPercent"
                      checked={fields.collect_is_custom}
                      onChange={() => {
                        customTouched.current = true
                        setFields((f) => ({ ...f, collect_is_custom: true }))
                      }}
                      className="h-5 w-5 accent-[#D4AF37]"
                    />
                    <span>
                      Custom amount now
                      <span className="block text-xs text-gray-400">The rest is paid another way (e-Transfer, cash, a membership...).</span>
                    </span>
                  </label>
                  {fields.collect_is_custom && (
                    <div className="ml-8 space-y-2 rounded-lg border border-gray-800 p-3">
                      <label className="block text-xs text-gray-400">
                        Customer pays online now
                        <span className="relative block">
                          <span className="pointer-events-none absolute left-3 top-1/2 mt-0.5 -translate-y-1/2 text-gray-400">$</span>
                          <input
                            inputMode="decimal"
                            value={fields.collect_custom}
                            onChange={(e) => {
                              customTouched.current = true
                              setField('collect_custom', e.target.value)
                            }}
                            placeholder="0.00"
                            aria-label="Custom amount to pay online now"
                            className={`${input} pl-6 text-right sm:w-48`}
                          />
                        </span>
                      </label>
                      {(() => {
                        const cents = parseMoneyToCents(fields.collect_custom) ?? 0
                        if (cents < 100) return <p className="text-xs text-amber-300">Enter at least $1.00.</p>
                        if (cents >= totals.total) return <p className="text-xs text-amber-300">That is the whole invoice ({formatMoney(totals.total)}). Choose “100% in full” instead.</p>
                        return fields.collect_rest_covered
                          ? <p className="text-xs text-gray-400">The other <strong>{formatMoney(totals.total - cents)}</strong> shows as covered. Balance due: <strong>$0.00</strong>.</p>
                          : <p className="text-xs text-gray-400">Remaining after that: <strong>{formatMoney(totals.total - cents)}</strong></p>
                      })()}
                      <label className="block text-xs text-gray-400">
                        How will the rest be paid? <span className="text-gray-500">(shown on the invoice)</span>
                        <input
                          value={fields.collect_rest_note}
                          maxLength={100}
                          onChange={(e) => {
                            customTouched.current = true
                            setField('collect_rest_note', e.target.value)
                          }}
                          placeholder="e.g. Membership with ABC Co., e-Transfer, cash"
                          aria-label="How the rest will be paid"
                          className={input}
                        />
                      </label>
                      <label className="flex min-h-[44px] items-start gap-3 text-sm">
                        <input
                          type="checkbox"
                          checked={fields.collect_rest_covered}
                          onChange={(e) => {
                            coveredTouched.current = true
                            setField('collect_rest_covered', e.target.checked)
                          }}
                          className="mt-0.5 h-5 w-5 shrink-0 accent-[#D4AF37]"
                        />
                        <span>
                          The rest is covered, nothing more to pay
                          <span className="block text-xs text-gray-400">The invoice shows the rest as covered and the balance as $0.00 once they pay.</span>
                        </span>
                      </label>
                    </div>
                  )}
                </div>
                </div>
              )}
            </div>

            <label className={`${tile(payMode === 'cash')} flex min-h-[44px] cursor-pointer items-start gap-3`}>
              <input type="radio" name="payMode" checked={payMode === 'cash'} onChange={() => setPayMode('cash')} className="mt-0.5 h-5 w-5 shrink-0 accent-[#D4AF37]" />
              <span className="text-sm">
                Customer will pay with cash
                <span className="block text-xs text-gray-400">Noted on the invoice. Nothing is charged online.</span>
              </span>
            </label>
          </fieldset>
        </section>

        {/* Refundable security deposit */}
        <section className={card}>
          <h2 className="font-semibold">Security deposit</h2>
          <label className="mt-3 block text-sm font-medium">
            Amount <span className="font-normal text-gray-400">(refundable, not part of the total)</span>
            <select
              value={fields.security_deposit_cents}
              onChange={(e) => {
                securityTouched.current = true
                const cents = Number(e.target.value)
                setFields((f) => ({ ...f, security_deposit_cents: cents, security_online: cents > 0 ? f.security_online : false }))
              }}
              className={`${input} block sm:w-72`}
            >
              <option value={0}>None</option>
              {securityOptions.map((t) => (
                <option key={t.cents} value={t.cents}>{tierText(t)}</option>
              ))}
            </select>
            <span className="mt-1 block text-xs font-normal text-gray-400">The amounts come from Settings, where they can be changed any time.</span>
          </label>
          {fields.security_deposit_cents > 0 && (
            <label className="mt-1 flex min-h-[44px] items-start gap-3 py-2 text-sm">
              <input
                type="checkbox"
                checked={fields.security_online}
                onChange={(e) => {
                  securityOnlineTouched.current = true
                  setField('security_online', e.target.checked)
                }}
                className="mt-0.5 h-5 w-5 shrink-0 accent-[#D4AF37]"
              />
              <span>
                Customer pays the security deposit online <span className="text-gray-400">(Square)</span>
                <span className="block text-xs text-gray-400">
                  {fields.security_online
                    ? `They pay ${formatMoney(fields.security_deposit_cents)} before signing, as its own separate payment, so it can be refunded on its own later.`
                    : 'Off: the security deposit is only noted on the invoice and you collect it another way.'}
                </span>
              </span>
            </label>
          )}

        </section>

        <button type="button" onClick={deleteDraft} className="flex min-h-[44px] items-center gap-1 text-sm text-gray-400 hover:text-red-400">
          <Trash2 size={14} /> {invoiceId ? 'Delete this invoice' : 'Discard'}
        </button>
      </div>

      {/* Summary */}
      <aside className="hidden lg:block">
        <div className={`${card} sticky top-4 space-y-3`}>
          <Summary totals={totals} taxLabel={taxLabel} taxRate={taxRate} applyTax={fields.apply_tax} />
          <ReviewButton onClick={openReview} disabled={!canReview} busy={opening} resend={initial.status === 'sent'} />
          {lines.length === 0 && <p className="text-xs text-gray-500">Add an item to continue.</p>}
        </div>
      </aside>

      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-gray-800 bg-gray-950/95 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 backdrop-blur lg:hidden">
        <div className="mx-auto flex max-w-6xl items-center justify-between">
          <span>
            <span className="block text-lg font-bold leading-tight">{formatMoney(totals.total)}</span>
            <span className="text-xs text-gray-400">{lines.length} item{lines.length === 1 ? '' : 's'}</span>
          </span>
          <div className="w-44"><ReviewButton onClick={openReview} disabled={!canReview} busy={opening} resend={initial.status === 'sent'} /></div>
        </div>
      </div>
    </div>
  )
}

function Summary({ totals, taxLabel, taxRate, applyTax }: { totals: ReturnType<typeof computeTotals>; taxLabel: string; taxRate: number; applyTax: boolean }) {
  const row = 'flex justify-between text-sm'
  return (
    <>
      <h2 className="font-semibold">Summary</h2>
      <div className={row}><span className="text-gray-400">Subtotal</span><span>{formatMoney(totals.subtotal)}</span></div>
      {totals.discount > 0 && <div className={row}><span className="text-gray-400">Discount</span><span>−{formatMoney(totals.discount)}</span></div>}
      {applyTax && <div className={row}><span className="text-gray-400">{taxLabel} ({taxRate}%)</span><span>{formatMoney(totals.tax)}</span></div>}
      <div className="flex justify-between border-t border-gray-800 pt-3 text-lg font-bold"><span>Total</span><span>{formatMoney(totals.total)}</span></div>
    </>
  )
}

function ReviewButton({ onClick, disabled, busy, resend }: { onClick: () => void; disabled: boolean; busy: boolean; resend: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="w-full rounded-lg bg-gold px-4 py-3 font-semibold text-black hover:bg-gold-dark disabled:cursor-not-allowed disabled:opacity-50"
    >
      {busy ? 'Saving…' : resend ? 'Review & resend' : 'Review & send'}
    </button>
  )
}
