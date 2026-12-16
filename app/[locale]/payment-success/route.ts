import { NextRequest, NextResponse } from 'next/server'
import {
  resolveOrderId,
  targetFor,
  codeCancelUrl,
  codeReturnPath,
  ORIGIN_COOKIE,
  RETURN_URLS,
} from '@/lib/moncash-dispatch'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Shared MonCash Return URL (Digicel is configured to send buyers here).
 *
 * MonCash appends an opaque `transactionId`. We resolve it to our orderId via
 * the shared MonCash account, then 307-redirect the buyer to the app that owns
 * the payment — Tikèm (eventhaiti.vercel.app) or code (code.edlight.org) —
 * preserving the full query string so that app's return handler can verify and
 * finish the purchase.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url)

  const transactionId =
    url.searchParams.get('transactionId') || url.searchParams.get('transaction_id')

  // Prefer an explicit orderId/reference if MonCash ever includes one; otherwise
  // resolve it from the transactionId via the MonCash API.
  let orderId = url.searchParams.get('orderId') || url.searchParams.get('reference')
  if (!orderId && transactionId) {
    orderId = await resolveOrderId(transactionId)
  }

  // The origin cookie is single-use: whatever happens below, drop it so a stale
  // value can never misroute a later (e.g. Tikèm) return.
  const clearOrigin = (res: NextResponse) => {
    res.cookies.set(ORIGIN_COOKIE, '', { domain: '.edlight.org', path: '/', maxAge: 0 })
    return res
  }

  // Cancelled on the MonCash page: no transactionId, nothing to resolve. If this
  // browser started the payment from code, send it back to the page it came
  // from; otherwise keep the default (Tikèm).
  if (!transactionId && !orderId) {
    const cancelUrl = codeCancelUrl(request.cookies.get(ORIGIN_COOKIE)?.value)
    if (cancelUrl) {
      console.info('[moncash-dispatch] cancel', { target: 'code' })
      return clearOrigin(NextResponse.redirect(cancelUrl, 307))
    }
  }

  // An unresolved orderId with a code origin cookie goes back to code (see targetFor).
  const target = targetFor(orderId, request.cookies.get(ORIGIN_COOKIE)?.value)
  // Tell code where this buyer started, so even a failed return can land back on
  // the right page instead of a generic list. Validated again on the code side.
  const origin = target === 'code' ? codeReturnPath(request.cookies.get(ORIGIN_COOKIE)?.value) : null
  const dest = new URL(RETURN_URLS[target])
  // Preserve every original query param (transactionId, etc.).
  url.searchParams.forEach((value, key) => dest.searchParams.set(key, value))
  // Hand over the orderId we just resolved. We paid for that lookup to route the
  // buyer; without it the owning app has to re-derive it from the opaque
  // transactionId, and Tikem's return handler falls through four correlation
  // fallbacks before giving up with `missing_order`.
  if (orderId) dest.searchParams.set('orderId', orderId)
  if (origin) dest.searchParams.set('returnTo', origin)

  console.info('[moncash-dispatch] return', {
    hasTransactionId: Boolean(transactionId),
    resolved: Boolean(orderId),
    target,
  })

  return clearOrigin(NextResponse.redirect(dest.toString(), 307))
}
