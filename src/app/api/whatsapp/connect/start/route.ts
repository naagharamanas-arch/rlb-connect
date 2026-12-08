import { getCurrentAccount, requireRole } from '@/lib/auth/account'
import { RATE_LIMITS, checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { esAdminClient } from '@/lib/whatsapp/embedded-signup/admin-client'
import { isAccountAllowlisted, isEsConnectEnabled } from '@/lib/whatsapp/embedded-signup/flags'
import {
  featureNotFound,
  json,
  missingConfiguration,
  readStrictBody,
  refused,
  routeError,
} from '@/lib/whatsapp/embedded-signup/http'
import { createSession } from '@/lib/whatsapp/embedded-signup/session'
import { createSignupSessionStore } from '@/lib/whatsapp/embedded-signup/session-store'

/**
 * POST /api/whatsapp/connect/start (docs/architecture/09 §2.1, slice S2).
 *
 * Opens a single-use, 10-minute signup session for the caller's account and
 * returns what the browser needs to open Meta's popup. New-number path only.
 */
export async function POST(request: Request) {
  if (!isEsConnectEnabled()) return featureNotFound()
  try {
    const member = await getCurrentAccount()
    if (!isAccountAllowlisted(member.accountId)) return featureNotFound()
    const { accountId, userId } = await requireRole('admin')
    // The allow-list was checked against `member`; act on that account only.
    if (accountId !== member.accountId) return featureNotFound()

    const limit = checkRateLimit(`es-connect:${userId}`, RATE_LIMITS.whatsappAdmin)
    if (!limit.success) return rateLimitResponse(limit)
    const unconfigured = missingConfiguration()
    if (unconfigured) return unconfigured
    if (!(await readStrictBody(request, []))) return refused('invalid_request', 400)

    const created = await createSession({
      store: createSignupSessionStore({ admin: esAdminClient() }),
      accountId,
      userId,
      mode: 'new_number',
      consent: false,
    })
    if (!created.ok) return refused(created.reason, 400)

    return json({
      state: created.state,
      appId: process.env.META_APP_ID!.trim(),
      configId: process.env.META_ES_CONFIG_ID!.trim(),
      mode: created.session.mode,
    })
  } catch (err) {
    return routeError('start', err)
  }
}
