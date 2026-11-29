'use client'

import { useRef, useState } from 'react'
import { Camera, Search, Upload, X } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { resizeToWebp } from '@/lib/image-resize'
import { itemImageUrl } from '@/lib/items'

type Props = {
  path: string | null
  name?: string // the item's name, used to prefill the image search
  onChange: (path: string | null) => void
}

// The photo tile on a custom line (an item typed in by hand, e.g. a painting): tap it to upload a photo straight
// from the phone or computer. Tap again to replace it; the small ✕ removes it. Catalog items keep their own photo.
export default function CustomLineImage({ path, name = '', onChange }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const [link, setLink] = useState('')
  const src = itemImageUrl(path)
  const searchUrl = `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(name && name !== 'Item' ? name : '')}`

  async function save(file: File) {
    const blob = await resizeToWebp(file)
    const filePath = `custom/${crypto.randomUUID()}.webp`
    const { error: upErr } = await createClient().storage.from('item-images').upload(filePath, blob, { contentType: 'image/webp' })
    if (upErr) throw upErr
    onChange(filePath)
  }

  // Paste a link to a picture (or a page with one): the server fetches it, then it is saved like an upload.
  async function fromLink() {
    if (!link.trim()) return
    setError('')
    setBusy(true)
    try {
      const text = link.trim()
      let blob: Blob
      if (text.startsWith('data:image/')) {
        // Some Google results copy as the picture itself rather than a web address.
        blob = await (await fetch(text)).blob()
      } else {
        const res = await fetch('/api/images/fetch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: text }),
          signal: AbortSignal.timeout(30000),
        })
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.message ?? 'Couldn’t get that picture.')
        blob = await res.blob()
      }
      await save(new File([blob], 'photo', { type: blob.type }))
      setLink('')
      setOpen(false)
    } catch (e) {
      const timedOut = e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')
      setError(timedOut ? 'That took too long. Try another picture.' : e instanceof Error ? e.message : 'Couldn’t get that picture.')
    } finally {
      setBusy(false)
    }
  }

  async function pick(file: File | undefined) {
    if (!file) return
    setError('')
    setBusy(true)
    try {
      await save(file)
      setOpen(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload failed')
    } finally {
      setBusy(false)
      if (input.current) input.current.value = '' // lets the same photo be chosen again
    }
  }

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        disabled={busy}
        aria-expanded={open}
        aria-label={src ? 'Change the photo for this item' : 'Add a photo for this item'}
        className="flex h-14 w-14 items-center justify-center overflow-hidden rounded-lg border border-dashed border-gray-600 bg-gray-800 text-gray-400 hover:border-gold hover:text-gold disabled:opacity-60"
      >
        {busy ? (
          <span aria-hidden className="h-5 w-5 animate-spin rounded-full border-2 border-gray-600 border-t-[#D4AF37]" />
        ) : src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt="" className="h-full w-full object-cover" />
        ) : (
          <span className="flex flex-col items-center gap-0.5 text-[10px] leading-none">
            <Camera size={18} />
            Photo
          </span>
        )}
      </button>
      {src && !busy && (
        <button
          type="button"
          onClick={() => onChange(null)}
          aria-label="Remove the photo from this item"
          className="absolute -right-3 -top-3 flex h-10 w-10 items-center justify-center text-gray-300 hover:text-red-400"
        >
          {/* the visible badge is small; the button around it is a comfortable 40px tap area */}
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-gray-950 ring-1 ring-gray-600">
            <X size={12} />
          </span>
        </button>
      )}
      <input ref={input} type="file" accept="image/*" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
      {open && !busy && (
        <div className="absolute left-0 top-full z-20 mt-1 w-72 max-w-[calc(100vw-2rem)] space-y-2 rounded-xl border border-gray-700 bg-gray-950 p-3 shadow-xl">
          <button type="button" onClick={() => input.current?.click()} className="flex min-h-[44px] w-full items-center gap-2 rounded-lg bg-gray-800 px-3 text-sm text-white hover:bg-gray-700">
            <Upload size={16} /> Upload from this device
          </button>
          <a href={searchUrl} target="_blank" rel="noopener noreferrer" className="flex min-h-[44px] w-full items-center gap-2 rounded-lg bg-gray-800 px-3 text-sm text-white hover:bg-gray-700">
            <Search size={16} /> Search Google Images
          </a>
          {error && <p role="alert" className="rounded-lg bg-red-950 p-2 text-xs text-red-300">{error}</p>}
          <div>
            <label className="block text-xs text-gray-400">
              Then paste the picture’s link here
              <input
                value={link}
                onChange={(e) => setLink(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void fromLink() } }}
                placeholder="https://..."
                inputMode="url"
                className="mt-1 min-h-[44px] w-full rounded-lg border border-gray-700 bg-gray-800 px-3 text-sm text-white placeholder-gray-500"
              />
            </label>
            <button type="button" onClick={fromLink} disabled={!link.trim()} className="mt-2 min-h-[44px] w-full rounded-lg bg-gold px-3 text-sm font-semibold text-black disabled:opacity-50">
              Add this picture
            </button>
            <p className="mt-1 text-[11px] text-gray-500">On Google: tap the picture, then Copy image address. A product page link works too.</p>
          </div>
        </div>
      )}
      {error && !open && <p role="alert" className="absolute left-0 top-full z-10 mt-1 w-48 rounded bg-red-950 p-2 text-xs text-red-300">{error}</p>}
    </div>
  )
}
