import { NextResponse } from 'next/server'

import { ForbiddenError, UnauthorizedError, toErrorResponse } from '@/lib/auth/account'
import { validateEnv } from '@/lib/env/validate'

import type { FinishFailureReason, FinishResult } from './finish'

/** Shared HTTP shapes of the /api/whatsapp/connect routes. */

const MAX_BODY_BYTES = 8 * 1024
const NO_STORE = { 'Cache-Control': 'no-store' }
const ES_ENV = ['META_APP_ID', 'META_ES_APP_SECRET', 'META_ES_CONFIG_ID']

/** What a deployment or account without the feature sees. */
export function featureNotFound(): Response {
  return new Response(null, { status: 404 })
}

export function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE })
}

export function refused(reason: string, status: number): NextResponse {
  return json({ status: 'failed', reason }, status)
}

/**
 * All three Embedded Signup variables, or nothing runs: checked before any write
 * so a configuration fault cannot use up a signup. Logs names, never values.
 */
export function missingConfiguration(): NextResponse | null {
  const problems = validateEnv({ ...process.env, ES_CONNECT_ENABLED: '1' }).filter((p) =>
    ES_ENV.includes(p.name),
  )
  if (problems.length === 0) return null
  console.error(
    `[es-connect] not configured: ${problems.map((p) => `${p.name} ${p.problem}`).join('; ')}`,
  )
  return refused('not_configured', 503)
}

/**
 * The body as an object holding only `fields`, or null. No body counts as `{}`.
 * Each field's value is still the caller's to validate.
 */
export async function readStrictBody(
  request: Request,
  fields: readonly string[],
): Promise<Record<string, unknown> | null> {
  try {
    const text = await request.text()
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return null
    if (text.trim() === '') return {}
    const body: unknown = JSON.parse(text)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
    if (Object.keys(body).some((key) => !fields.includes(key))) return null
    return body as Record<string, unknown>
  } catch {
    return null
  }
}

const FAILURE_STATUS: Record<FinishFailureReason, number> = {
  not_found: 400,
  foreign_user: 400,
  role_revoked: 403,
  expired: 410,
  replayed: 409,
  number_claimed_elsewhere: 409,
  already_connected_other_number: 409,
  setup_in_progress: 409,
  nothing_to_resume: 409,
  coexistence_disabled: 409,
  number_type_unconfirmed: 409,
  test_number: 409,
  token_invalid: 422,
  wrong_app: 422,
  waba_not_granted: 422,
  waba_ambiguous: 422,
  phone_not_under_waba: 422,
  phone_ambiguous: 422,
  coexistence_not_confirmed: 422,
  claim_check_failed: 500,
  store_error: 500,
  meta_error: 502,
  not_configured: 503,
  session_unavailable: 503,
  session_claim_unknown: 503,
}

/**
 * `connected` and `needs_attention` (saved, resumable) are 200; `failed` means
 * nothing was saved. Only codes, step names and Meta's error ids go out.
 */
export function setupResponse(route: 'finish' | 'resume', result: FinishResult): NextResponse {
  if (result.ok) return json({ status: 'connected', steps: result.steps })

  const { step, resumable, steps, meta } = result
  // Another user's session must look exactly like one that does not exist.
  const reason =
    result.reason === 'not_found' || result.reason === 'foreign_user'
      ? 'invalid_state'
      : result.reason
  console.warn(`[es-connect] ${route} did not complete`, { reason, step, resumable, meta })
  return json(
    {
      status: resumable ? 'needs_attention' : 'failed',
      reason,
      step,
      resumable,
      steps,
      ...(meta && { meta }),
    },
    resumable ? 200 : FAILURE_STATUS[result.reason],
  )
}

/** Auth failures keep the app's usual shape; anything else is not logged raw. */
export function routeError(route: string, err: unknown): NextResponse {
  if (err instanceof UnauthorizedError || err instanceof ForbiddenError) return toErrorResponse(err)
  console.error(`[es-connect] ${route} failed unexpectedly`)
  return refused('internal', 500)
}
