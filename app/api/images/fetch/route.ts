import { NextRequest, NextResponse } from 'next/server'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { requireOwner } from '@/lib/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 20

const fail = (message: string, status = 400) => NextResponse.json({ message }, { status })
const MAX_BYTES = 12 * 1024 * 1024

// Never fetch from the server's own network: only public internet addresses.
function isPrivateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase()
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:')
  }
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
}

async function assertPublic(url: URL) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('That link must start with http:// or https://')
  const host = url.hostname
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true })).map((r) => r.address)
  if (ips.length === 0 || ips.some(isPrivateIp)) throw new Error('That link can’t be used.')
}

// Follows up to 3 redirects, checking every hop is a public address.
async function get(url: URL, hops = 0): Promise<Response> {
  await assertPublic(url)
  const res = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      accept: 'image/avif,image/webp,image/*,text/html;q=0.8',
      // Many sites only hand their pictures to visitors coming from their own pages.
      referer: url.origin + '/',
    },
  })
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    if (hops >= 3) throw new Error('Too many redirects.')
    return get(new URL(res.headers.get('location')!, url), hops + 1)
  }
  return res
}

async function readCapped(res: Response): Promise<Buffer> {
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > MAX_BYTES) throw new Error('That image is too large.')
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > MAX_BYTES) throw new Error('That image is too large.')
  return buf
}

// The owner pastes a link to a photo (or to a page that has one, such as a partner's product page). We fetch it
// here, since browsers can't read other websites' images directly, and hand the picture back to be resized and saved.
export async function POST(request: NextRequest) {
  const owner = await requireOwner()
  if (!owner) return fail('Please sign in again.', 401)

  let raw = ''
  try {
    raw = String((await request.json()).url ?? '').trim()
  } catch {
    return fail('Paste a link first.')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return fail('That doesn’t look like a link.')
  }

  // A Google Images link (…/imgres?imgurl=…) carries the real picture address inside it.
  if (/(^|\.)google\.[a-z.]+$/i.test(url.hostname)) {
    const inner = url.searchParams.get('imgurl') ?? (url.pathname === '/url' ? url.searchParams.get('url') : null)
    if (inner) {
      try { url = new URL(inner) } catch { /* keep the original */ }
    }
  }

  try {
    let res = await get(url)
    if (!res.ok) return fail(`That website wouldn’t share the picture (${res.status}). Try another link.`)
    let type = (res.headers.get('content-type') ?? '').toLowerCase()
    // A web page rather than a picture: use the page's main image (what shows when the page is shared).
    if (type.includes('text/html')) {
      const html = (await readCapped(res)).toString('utf8').slice(0, 400000)
      const m =
        html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*content=["']([^"']+)["']/i) ??
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:image|twitter:image)["']/i)
      if (!m) return fail('No picture found on that page. Right-click the picture, choose “Copy image address”, and paste that instead.')
      res = await get(new URL(m[1].replace(/&amp;/g, '&'), url))
      if (!res.ok) return fail('Couldn’t get the picture from that page. Try “Copy image address” instead.')
      type = (res.headers.get('content-type') ?? '').toLowerCase()
    }
    if (!type.startsWith('image/') || type.includes('svg')) return fail('That link isn’t a picture. Try “Copy image address”.')
    const buf = await readCapped(res)
    return new NextResponse(new Uint8Array(buf), { headers: { 'content-type': type, 'cache-control': 'no-store' } })
  } catch (e) {
    return fail(e instanceof Error && !/fetch failed|aborted|timeout|ENOTFOUND|EAI_AGAIN|ECONN/i.test(e.message) ? e.message : 'Couldn’t reach that link. Try another one.', 502)
  }
}
