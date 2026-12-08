import { getCurrentAccount, requireRole } from '@/lib/auth/account'
import { RATE_LIMITS, checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { esAdminClient } from '@/lib/whatsapp/embedded-signup/admin-client'
import { resumeEmbeddedSignup } from '@/lib/whatsapp/embedded-signup/finish'
import { isAccountAllowlisted, isEsConnectEnabled } from '@/lib/whatsapp/embedded-signup/flags'
import {
  featureNotFound,
  missingConfiguration,
  readStrictBody,
  refused,
  routeError,
  setupResponse,
} from '@/lib/whatsapp/embedded-signup/http'
import { createResumeDeps } from '@/lib/whatsapp/embedded-signup/server-deps'

/**
 * POST /api/whatsapp/connect/resume (docs/architecture/09 §2.1, slice S2).
 *
 * Re-runs the setup steps of the caller's account's unfinished connection with
 * the stored token. Takes no input: the account has at most one connection.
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

    const result = await resumeEmbeddedSignup(createResumeDeps(esAdminClient()), {
      accountId,
      userId,
    })
    return setupResponse('resume', result)
  } catch (err) {
    return routeError('resume', err)
  }
}
