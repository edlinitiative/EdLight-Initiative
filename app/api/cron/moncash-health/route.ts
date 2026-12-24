import { NextRequest, NextResponse } from 'next/server'
import { Resend } from 'resend'
import { checkMonCashHealth } from '@/lib/moncash-dispatch'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Daily MonCash health check (vercel.json cron). Emails the alert inbox only
 * when something is wrong, so a quiet inbox means MonCash is fine.
 * Vercel sends `Authorization: Bearer $CRON_SECRET`; anything else is refused.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const health = await checkMonCashHealth()
  console.info('[moncash-health]', JSON.stringify(health))

  let alerted = false
  if (!health.healthy) {
    const apiKey = process.env.RESEND_API_KEY
    const to = process.env.MONCASH_ALERT_INBOX || 'info@edlight.org'
    const from = process.env.NEWSLETTER_FROM_EMAIL || 'EdLight Initiative <onboarding@resend.dev>'
    if (apiKey) {
      const lines = health.scopes.map(
        (s) =>
          `- scope "${s.scope}": oauth ${s.oauthStatus ?? 'no answer'}, token expires ${s.tokenExpiresAt ?? 'unknown'}${
            s.tokenExpired ? ' (ALREADY EXPIRED)' : ''
          }, gateway ${s.gatewayStatus ?? 'not reached'} → ${s.ok ? 'OK' : 'FAIL'}`
      )
      if (health.relay) {
        lines.push(
          `- relay (MONCASH_API_BASE_URL): health ${health.relay.status ?? 'no answer'}, Digicel answered ${
            health.relay.upstreamStatus ?? 'nothing'
          } → ${health.relay.ok ? 'OK' : 'FAIL (relay down, or the VM IP is not whitelisted by Digicel; to bypass, unset MONCASH_API_BASE_URL)'}`
        )
      }
      const verdict = !health.configured
        ? 'MonCash credentials are missing on edlight.org.'
        : health.degraded
          ? 'One token format still works, so edlight.org keeps routing returns, but code.edlight.org (moncash-sdk, scope "read,write") may be failing payments.'
          : 'No working MonCash token: payments on code.edlight.org and return routing on edlight.org (Tikèm, Code, Caona) are likely failing.'
      try {
        await new Resend(apiKey).emails.send({
          from,
          to,
          subject: `MonCash health check failed (${health.mode})`,
          text: [
            `MonCash health check at ${health.checkedAt} (mode ${health.mode}).`,
            '',
            verdict,
            '',
            ...lines,
            '',
            'Previous occurrence (Nov 12 – Dec 18 2026): Digicel returned an already-expired token. See EdLight-Initiative PRs #12–#14 and code PR #81.',
          ].join('\n'),
        })
        alerted = true
      } catch (e) {
        console.error('[moncash-health] alert email failed', String((e as Error)?.message || e).slice(0, 120))
      }
    }
  }

  return NextResponse.json({ ...health, alerted })
}
