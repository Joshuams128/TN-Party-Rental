import { NextResponse } from 'next/server'
import { requireOwner } from '@/lib/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const fail = (message: string, status = 400) => NextResponse.json({ message }, { status })

// Reopens a signed invoice so the owner can change it and send it to the customer to sign again.
// The signature is cleared (the signed copy was already emailed to both sides when it was signed);
// everything the customer has paid stays recorded and counts toward the new total.
export async function POST(_request: Request, { params }: { params: { id: string } }) {
  const owner = await requireOwner()
  if (!owner) return fail('Please sign in again.', 401)

  const { data: hit, error } = await owner.supabase
    .from('invoices')
    .update({
      signed_at: null,
      signer_name: null,
      signature_type: null,
      signature_image: null,
      signer_ip: null,
      signer_user_agent: null,
      signed_hash: null,
      // A new signing link is made when it is sent again, so the old link can't sign it mid-edit.
      sign_token: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', params.id)
    .not('signed_at', 'is', null)
    .is('deleted_at', null)
    .select('id')
  if (error) {
    console.error('Could not reopen invoice:', error)
    return fail('Could not reopen this invoice. Please try again.', 500)
  }
  if (!hit || hit.length === 0) return fail('This invoice isn’t signed, so there is nothing to reopen.')
  return NextResponse.json({ ok: true })
}
