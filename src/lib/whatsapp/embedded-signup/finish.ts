import { randomInt } from 'node:crypto'
import {
  MetaApiError,
  debugToken,
  exchangeCodeForToken,
  getPhoneConnectionKind,
  getWabaPhoneNumberDetails,
  registerPhoneNumber,
  subscribeWabaToApp,
} from '@/lib/whatsapp/meta-api'
import type { RawPhoneConnectionFacts } from '@/lib/whatsapp/connection-status'
import { isNumericMetaId } from '@/lib/whatsapp/waba-pairing'
import type { ConnectionStore, UpsertConnectionInput } from './connection-store'
import {
  claimSession,
  type SignupSession,
  type SignupSessionStore,
  type SignupStatus,
} from './session'

/**
 * Embedded Signup finish pipeline (docs/architecture/09 §2, slice S1).
 *
 * NOT wired to any route in S1 — it is exercised by unit tests only. Every
 * external effect is injected (`FinishDeps`) so the invariants can be tested:
 *
 *  - tenant: the account is the SESSION's, never the request's. Browser `hints`
 *    are hints only; every id used for a write comes from Meta (debug_token's
 *    granted targets and the WABA's own phone-number list);
 *  - secrets: the code and the token never appear in a result, a step name or a
 *    log line. Failures carry Meta's code/subcode/fbtrace_id only;
 *  - register guard: `registerPhoneNumber` is called ONLY when Meta explicitly
 *    reports the number is not on the Business app AND is a live (non-test)
 *    number. Anything uncertain stops as `needs_attention`;
 *  - coexistence: never registered, no PIN, `registered_at` stays NULL by design;
 *  - PIN: stored (encrypted by the store) before /register and reused on retry;
 *  - the `connected` write is the last step that can fail the connection;
 *  - the token is persisted (encrypted) as soon as the number is verified, so
 *    the single-use code is never the only copy and later steps can be resumed.
 *
 * Meta field names / values used by the helpers are (verify) — see meta-api.ts.
 */

/** Scope the token must hold on the WABA. (verify exact granular scope name) */
const WABA_MANAGEMENT_SCOPE = 'whatsapp_business_management'

export interface FinishDeps {
  sessions: SignupSessionStore
  connections: ConnectionStore
  /** Re-check at finish: caller still admin/owner of the session's account. */
  isStillAdmin: (accountId: string, userId: string) => Promise<boolean>
  /** Shared "claimed by another account" rule (lib/whatsapp/claim.ts), service role. */
  isClaimedByOtherAccount: (args: {
    phoneNumberId: string
    accountId: string
  }) => Promise<{ claimed: boolean; error: unknown }>
  meta: {
    exchangeCodeForToken: typeof exchangeCodeForToken
    debugToken: typeof debugToken
    getWabaPhoneNumberDetails: typeof getWabaPhoneNumberDetails
    getPhoneConnectionKind: typeof getPhoneConnectionKind
    subscribeWabaToApp: typeof subscribeWabaToApp
    registerPhoneNumber: typeof registerPhoneNumber
  }
  /** 6-digit PIN for path A. Injectable for tests. */
  generatePin?: () => string
  /** Server-only read of the PIN an earlier attempt stored (./stored-pin.ts). */
  readStoredPin: (accountId: string) => Promise<string | null>
  /** How long to wait for Meta's number-type lookup. */
  lookupTimeoutMs?: number
  now?: () => Date
}

export function defaultMeta(): FinishDeps['meta'] {
  return {
    exchangeCodeForToken,
    debugToken,
    getWabaPhoneNumberDetails,
    getPhoneConnectionKind,
    subscribeWabaToApp,
    registerPhoneNumber,
  }
}

export interface FinishInput {
  /** Opaque state returned by the browser. */
  state: string
  /** Single-use code from FB.login. Exchanged once; never stored or logged. */
  code: string
  /** Server-resolved caller (requireRole). */
  callerUserId: string
  /** Hints from the browser's session event. NEVER trusted for writes. */
  hints?: { wabaId?: unknown; phoneNumberId?: unknown }
}

export type FinishStep =
  | 'session'
  | 'exchange_code'
  | 'debug_token'
  | 'verify_number'
  | 'claim_check'
  | 'persist'
  | 'subscribe_waba'
  | 'register'

export type FinishFailureReason =
  // before the code is exchanged
  | 'not_configured'
  /** Nothing was claimed or exchanged: the same state and code can be retried. */
  | 'session_unavailable'
  /** The claim may or may not have been applied: start a new signup. */
  | 'session_claim_unknown'
  // session
  | 'not_found'
  | 'expired'
  | 'replayed'
  | 'foreign_user'
  | 'role_revoked'
  // verification
  | 'meta_error'
  | 'token_invalid'
  | 'wrong_app'
  | 'waba_not_granted'
  | 'waba_ambiguous'
  | 'phone_not_under_waba'
  | 'phone_ambiguous'
  | 'coexistence_not_confirmed'
  | 'number_claimed_elsewhere'
  | 'already_connected_other_number'
  | 'claim_check_failed'
  | 'store_error'
  // register guard (token stored, /register NOT called)
  | 'number_type_unconfirmed'
  | 'test_number'

export interface MetaFailureInfo {
  code: number | null
  subcode: number | null
  fbtraceId: string | null
  httpStatus: number | null
}

export type FinishResult =
  | {
      ok: true
      status: 'connected'
      coexistence: boolean
      alreadyConnected: boolean
      steps: string[]
    }
  | {
      ok: false
      reason: FinishFailureReason
      step: FinishStep
      /** True when the token is stored and the remaining steps can be re-run without a new code. */
      resumable: boolean
      steps: string[]
      /** Meta's error identifiers only — no message, no payload, no token. */
      meta?: MetaFailureInfo
    }

function metaInfo(err: unknown): MetaFailureInfo | undefined {
  if (err instanceof MetaApiError) {
    return {
      code: err.code ?? null,
      subcode: err.subcode ?? null,
      fbtraceId: err.fbtraceId ?? null,
      httpStatus: err.httpStatus ?? null,
    }
  }
  return undefined
}

function defaultPin(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

/** (verify) Meta's "not available for SMB / Business app numbers" register error. */
function looksLikeSmbRegisterRefusal(err: unknown): boolean {
  return err instanceof Error && /\bSMB\b|business app/i.test(err.message)
}

/** Best effort: a failure here must not mask the outcome being reported. */
async function quietly(effect: () => Promise<unknown>): Promise<void> {
  try {
    await effect()
  } catch {
    // never logged: adapter errors are not guaranteed to be secret-free
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('number type lookup timed out')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export async function finishEmbeddedSignup(
  deps: FinishDeps,
  input: FinishInput,
): Promise<FinishResult> {
  const now = deps.now ?? (() => new Date())
  const steps: string[] = []
  let session: SignupSession | null = null
  let tokenStored = false
  /** Set once the `connected` write has been attempted. */
  let connectedWrite: UpsertConnectionInput | null = null

  const fail = async (
    reason: FinishFailureReason,
    step: FinishStep,
    err?: unknown,
    status?: SignupStatus,
  ): Promise<FinishResult> => {
    if (session) {
      const { id, accountId } = session
      if (tokenStored) {
        // A rejected `connected` write may still have been applied: take it back.
        const attempted = connectedWrite
        if (attempted) {
          await quietly(() =>
            deps.connections.upsertConnection({ ...attempted, status: 'pending_setup' }),
          )
        }
        await quietly(() =>
          deps.connections.markStatus(accountId, 'needs_attention', `embedded_signup:${reason}`),
        )
      }
      await quietly(() =>
        deps.sessions.update(id, {
          status: status ?? (tokenStored ? 'needs_attention' : 'failed'),
          completedSteps: [...steps],
        }),
      )
    }
    return { ok: false, reason, step, resumable: tokenStored, steps: [...steps], meta: metaInfo(err) }
  }

  const refuse = (reason: FinishFailureReason): FinishResult => ({
    ok: false, reason, step: 'session', resumable: false, steps,
  })

  // Checked before the claim so a configuration fault does not use up the signup.
  if (!process.env.META_APP_ID?.trim()) return refuse('not_configured')

  // 1. Session: same user, still admin of THAT account, unexpired, single-use claim.
  let claimStarted = false
  const sessionStore: SignupSessionStore = {
    insert: (row) => deps.sessions.insert(row),
    findByStateHash: (hash) => deps.sessions.findByStateHash(hash),
    claimPending: (id, at) => {
      claimStarted = true
      return deps.sessions.claimPending(id, at)
    },
    update: (id, patch) => deps.sessions.update(id, patch),
  }
  let claimed
  try {
    claimed = await claimSession({
      store: sessionStore,
      state: input.state,
      callerUserId: input.callerUserId,
      isStillAdmin: deps.isStillAdmin,
      now: now(),
    })
  } catch {
    return refuse(claimStarted ? 'session_claim_unknown' : 'session_unavailable')
  }
  if (!claimed.ok) {
    return { ok: false, reason: claimed.reason, step: 'session', resumable: false, steps }
  }
  session = claimed.session
  const { accountId } = session

  // 2. Exchange the single-use code immediately.
  let accessToken: string
  try {
    ;({ accessToken } = await deps.meta.exchangeCodeForToken({ code: input.code }))
  } catch (err) {
    return fail('meta_error', 'exchange_code', err)
  }
  steps.push('exchange_code')

  // 3. Prove the token is ours and which WABA it is granted on.
  let wabaId: string
  try {
    const dbg = await deps.meta.debugToken({ inputToken: accessToken })
    if (!dbg.isValid) return fail('token_invalid', 'debug_token')
    if (!process.env.META_APP_ID || dbg.appId !== process.env.META_APP_ID.trim()) {
      return fail('wrong_app', 'debug_token')
    }
    const granted = new Set(
      dbg.granularScopes
        .filter((g) => g.scope === WABA_MANAGEMENT_SCOPE)
        .flatMap((g) => g.targetIds)
        .filter(isNumericMetaId),
    )
    const hint = typeof input.hints?.wabaId === 'string' ? input.hints.wabaId : null
    if (hint) {
      if (!granted.has(hint)) return fail('waba_not_granted', 'debug_token')
      wabaId = hint
    } else if (granted.size === 1) {
      wabaId = [...granted][0]
    } else {
      return fail(granted.size === 0 ? 'waba_not_granted' : 'waba_ambiguous', 'debug_token')
    }
  } catch (err) {
    return fail('meta_error', 'debug_token', err)
  }
  steps.push('debug_token')

  // 4. The phone id must come from Meta's own list for that WABA.
  let phoneNumberId: string
  try {
    const numbers = await deps.meta.getWabaPhoneNumberDetails({ wabaId, accessToken })
    const hint = typeof input.hints?.phoneNumberId === 'string' ? input.hints.phoneNumberId : null
    if (hint) {
      if (!numbers.some((n) => n.id === hint)) return fail('phone_not_under_waba', 'verify_number')
      phoneNumberId = hint
    } else if (numbers.length === 1) {
      phoneNumberId = numbers[0].id
    } else {
      return fail(numbers.length === 0 ? 'phone_not_under_waba' : 'phone_ambiguous', 'verify_number')
    }
  } catch (err) {
    return fail('meta_error', 'verify_number', err)
  }
  steps.push('verify_number')

  // Path decision comes from Meta, never from the browser's claim alone. A failed
  // or slow lookup leaves the number unidentified, which never registers.
  let facts: RawPhoneConnectionFacts | null = null
  try {
    facts = await withTimeout(
      deps.meta.getPhoneConnectionKind({ phoneNumberId, accessToken }),
      deps.lookupTimeoutMs ?? 10_000,
    )
  } catch {
    facts = null
  }
  const onBizApp = facts?.isOnBizApp
  const accountMode = facts?.accountMode?.toUpperCase()
  if (session.mode === 'coexistence' && onBizApp !== true) {
    return fail('coexistence_not_confirmed', 'verify_number')
  }
  // Meta says Business-app number ⇒ coexistence even if the session said
  // new_number: the safe direction (we then never call /register).
  let coexistence = onBizApp === true
  // Both must be positively reported. (verify `account_mode` = LIVE for real numbers)
  const mayRegister = onBizApp === false && accountMode === 'LIVE'
  // Left unset when Meta did not say which kind of number this is.
  const classification: Pick<UpsertConnectionInput, 'connectionMethod' | 'coexistence'> =
    onBizApp === true
      ? { connectionMethod: 'coexistence', coexistence: true }
      : onBizApp === false
        ? { connectionMethod: 'embedded_signup', coexistence: false }
        : {}

  // 5. One number per account today; the number must not belong to another account.
  let claim: { claimed: boolean; error: unknown }
  try {
    claim = await deps.isClaimedByOtherAccount({ phoneNumberId, accountId })
  } catch {
    return fail('claim_check_failed', 'claim_check')
  }
  if (claim.error) return fail('claim_check_failed', 'claim_check')
  if (claim.claimed) return fail('number_claimed_elsewhere', 'claim_check')

  let existing
  try {
    existing = await deps.connections.getByAccount(accountId)
  } catch {
    return fail('store_error', 'persist')
  }
  if (existing && existing.phoneNumberId !== phoneNumberId) {
    return fail('already_connected_other_number', 'claim_check')
  }
  if (existing && existing.status === 'connected') {
    // Finishing a number that is already connected to this account is a no-op success.
    const { id } = session
    await quietly(() => deps.sessions.update(id, { status: 'connected', completedSteps: [...steps] }))
    return { ok: true, status: 'connected', coexistence, alreadyConnected: true, steps }
  }

  // The PIN of an earlier attempt is reused. If it cannot be read, no new one is
  // made (Meta may already hold the old one) and /register is skipped.
  let pin: string | null = null
  if (mayRegister) {
    try {
      pin =
        (existing ? await deps.readStoredPin(accountId) : null) ??
        (deps.generatePin ?? defaultPin)()
    } catch {
      pin = null
    }
  }

  const connection = {
    accountId,
    connectedBy: session.userId,
    phoneNumberId,
    wabaId,
    accessToken,
  }

  // 6. Persist the token NOW (encrypted, status pending_setup), with the PIN, so
  // both are stored before any call that could need them again.
  try {
    await deps.connections.upsertConnection({
      ...connection,
      ...classification,
      ...(pin !== null && { twoStepPin: pin }),
      status: 'pending_setup',
      registeredAt: null,
      subscribedAppsAt: null,
    })
  } catch {
    return fail('store_error', 'persist')
  }
  tokenStored = true
  steps.push('persist_token')

  // 7. Subscribe the WABA (idempotent).
  let subscribedAt: string
  try {
    await deps.meta.subscribeWabaToApp({ wabaId, accessToken })
    subscribedAt = now().toISOString()
  } catch (err) {
    return fail('meta_error', 'subscribe_waba', err)
  }
  steps.push('subscribe_waba')

  // 8. Register only an explicitly identified live Cloud API number.
  let registeredAt: string | null = null
  if (!coexistence) {
    if (!mayRegister) {
      return fail(accountMode === 'SANDBOX' ? 'test_number' : 'number_type_unconfirmed', 'register')
    }
    if (pin === null) return fail('store_error', 'register')
    try {
      await deps.meta.registerPhoneNumber({ phoneNumberId, accessToken, pin })
      registeredAt = now().toISOString()
      steps.push('register')
    } catch (err) {
      if (looksLikeSmbRegisterRefusal(err)) {
        // Defensive re-classification (doc 09 §2.2 step 5): this is a
        // coexistence number after all. Do not fail, do not retry /register.
        coexistence = true
      } else {
        return fail('meta_error', 'register', err)
      }
    }
  }

  // 9. Final write: connected. registered_at stays NULL for coexistence by design,
  // and a coexistence write makes the store clear any PIN.
  connectedWrite = {
    ...connection,
    ...(coexistence ? { connectionMethod: 'coexistence' as const, coexistence: true } : classification),
    status: 'connected',
    registeredAt,
    subscribedAppsAt: subscribedAt,
  }
  try {
    await deps.connections.upsertConnection(connectedWrite)
  } catch {
    return fail('store_error', 'persist')
  }
  steps.push('persist')
  // The connection is complete; the session record is bookkeeping only.
  const { id } = session
  await quietly(() => deps.sessions.update(id, { status: 'connected', completedSteps: [...steps] }))

  return { ok: true, status: 'connected', coexistence, alreadyConnected: false, steps }
}
