import { getCurrentAccount, requireRole } from '@/lib/auth/account'
import { RATE_LIMITS, checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { esAdminClient } from '@/lib/whatsapp/embedded-signup/admin-client'
import { finishEmbeddedSignup } from '@/lib/whatsapp/embedded-signup/finish'
import { isAccountAllowlisted, isEsConnectEnabled } from '@/lib/whatsapp/embedded-signup/flags'
import {
  featureNotFound,
  missingConfiguration,
  readStrictBody,
  refused,
  routeError,
  setupResponse,
} from '@/lib/whatsapp/embedded-signup/http'
import { createFinishDeps } from '@/lib/whatsapp/embedded-signup/server-deps'
import { isNumericMetaId } from '@/lib/whatsapp/waba-pairing'

/**
 * POST /api/whatsapp/connect/finish (docs/architecture/09 §2.1, slice S2).
 *
 * Body: { state, code, waba_id?, phone_number_id? }. The two ids are hints from
 * the popup; every id that is written comes from Meta. No account id is accepted.
 */
const FIELDS = ['state', 'code', 'waba_id', 'phone_number_id'] as const

/** 32 random bytes, base64url (session.ts). */
const STATE = /^[A-Za-z0-9_-]{43}$/
const CODE = /^[\x21-\x7e]{1,2048}$/

const optionalMetaId = (value: unknown) =>
  value === undefined || (isNumericMetaId(value) && String(value).length <= 32)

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

    const body = await readStrictBody(request, FIELDS)
    if (!body) return refused('invalid_request', 400)
    const { state, code, waba_id, phone_number_id } = body
    if (typeof state !== 'string' || !STATE.test(state)) return refused('invalid_request', 400)
    if (typeof code !== 'string' || !CODE.test(code)) return refused('invalid_request', 400)
    if (!optionalMetaId(waba_id) || !optionalMetaId(phone_number_id)) {
      return refused('invalid_request', 400)
    }

    const result = await finishEmbeddedSignup(createFinishDeps(esAdminClient()), {
      state,
      code,
      callerUserId: userId,
      callerAccountId: accountId,
      hints: { wabaId: waba_id, phoneNumberId: phone_number_id },
    })
    return setupResponse('finish', result)
  } catch (err) {
    return routeError('finish', err)
  }
}
