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
import { isEsCoexistenceEnabled } from './flags'
import {
  claimSession,
  type SignupSession,
  type SignupSessionStore,
  type SignupStatus,
} from './session'

/**
 * Embedded Signup finish pipeline (docs/architecture/09 §2, slice S1).
 *
 * `finishEmbeddedSignup` serves POST /api/whatsapp/connect/finish and
 * `resumeEmbeddedSignup` serves …/resume; both end in the same setup steps. Every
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
 *  - coexistence: never registered, no PIN, `registered_at` stays NULL by design,
 *    and never connected while `ES_COEXISTENCE_ENABLED` is off;
 *  - PIN: stored (encrypted by the store) before /register and reused on retry;
 *  - the `connected` write is the last step that can fail the connection;
 *  - one setup run at a time per stored connection (`claimSetup`);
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
  /** How long to wait for each of the other Meta calls. */
  metaTimeoutMs?: number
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
  /**
   * The caller's server-resolved account. A session of any other account is
   * treated as unknown, and is not used up.
   */
  callerAccountId?: string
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
  /** Another request is setting this connection up. */
  | 'setup_in_progress'
  // resume only
  | 'nothing_to_resume'
  /** A Business-app number while `ES_COEXISTENCE_ENABLED` is off. */
  | 'coexistence_disabled'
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
    timer = setTimeout(() => reject(new Error('Meta call timed out')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Stop waiting after the limit. The call itself is not cancelled. */
function limited<T>(deps: FinishDeps, call: Promise<T>): Promise<T> {
  return withTimeout(call, deps.metaTimeoutMs ?? 15_000)
}

/**
 * After this long, a `pending_setup` row is no longer being worked on: the calls
 * made while one is held are each time-limited and add up to well under it.
 */
export const SETUP_LEASE_MS = 3 * 60 * 1000

/** What one run knows about how far it got. */
interface Run {
  deps: FinishDeps
  now: () => Date
  steps: string[]
  /** Null for resume, which has no signup session. */
  session: SignupSession | null
  accountId: string | null
  tokenStored: boolean
  /** Set once the `connected` write has been attempted. */
  connectedWrite: UpsertConnectionInput | null
}

function newRun(deps: FinishDeps): Run {
  return {
    deps,
    now: deps.now ?? (() => new Date()),
    steps: [],
    session: null,
    accountId: null,
    tokenStored: false,
    connectedWrite: null,
  }
}

async function failRun(
  run: Run,
  reason: FinishFailureReason,
  step: FinishStep,
  err?: unknown,
  status?: SignupStatus,
): Promise<FinishResult> {
  const { deps, session, accountId, tokenStored, steps } = run
  if (tokenStored && accountId) {
    // A rejected `connected` write may still have been applied: take it back.
    const attempted = run.connectedWrite
    if (attempted) {
      await quietly(() =>
        deps.connections.upsertConnection({ ...attempted, status: 'pending_setup' }),
      )
    }
    await quietly(() =>
      deps.connections.markStatus(accountId, 'needs_attention', `embedded_signup:${reason}`),
    )
  }
  if (session) {
    await quietly(() =>
      deps.sessions.update(session.id, {
        status: status ?? (tokenStored ? 'needs_attention' : 'failed'),
        completedSteps: [...steps],
      }),
    )
  }
  return { ok: false, reason, step, resumable: tokenStored, steps: [...steps], meta: metaInfo(err) }
}

/** What Meta says about a number. Anything it did not say stays unknown. */
async function identifyNumber(deps: FinishDeps, phoneNumberId: string, accessToken: string) {
  let facts: RawPhoneConnectionFacts | null = null
  try {
    facts = await withTimeout(
      deps.meta.getPhoneConnectionKind({ phoneNumberId, accessToken }),
      deps.lookupTimeoutMs ?? 10_000,
    )
  } catch {
    facts = null
  }
  return { onBizApp: facts?.isOnBizApp, accountMode: facts?.accountMode?.toUpperCase() }
}

interface Setup {
  connection: Pick<
    UpsertConnectionInput,
    'accountId' | 'connectedBy' | 'phoneNumberId' | 'wabaId' | 'accessToken'
  >
  /** `connectionMethod` and `coexistence`, or empty when Meta did not say. */
  classification: Pick<UpsertConnectionInput, 'connectionMethod' | 'coexistence'>
  coexistence: boolean
  /** True only for a number Meta positively reports as live and not on the app. */
  mayRegister: boolean
  accountMode: string | undefined
  /** An earlier row exists, so a PIN may already be stored. */
  hasStoredRow: boolean
}

/** Everything from storing the token to the `connected` write. */
async function completeSetup(run: Run, setup: Setup): Promise<FinishResult> {
  const { deps, now, steps } = run
  const { connection, classification, mayRegister, accountMode } = setup
  const { accountId, phoneNumberId, wabaId, accessToken } = connection
  let { coexistence } = setup

  // The PIN of an earlier attempt is reused. If it cannot be read, no new one is
  // made (Meta may already hold the old one) and /register is skipped.
  let pin: string | null = null
  if (mayRegister) {
    try {
      pin =
        (setup.hasStoredRow ? await deps.readStoredPin(accountId) : null) ??
        (deps.generatePin ?? defaultPin)()
    } catch {
      pin = null
    }
  }

  // Persist the token NOW (encrypted, status pending_setup), with the PIN, so
  // both are stored before any call that could need them again.
  try {
    await deps.connections.upsertConnection({
      ...connection,
      ...classification,
      ...(pin !== null && { twoStepPin: pin }),
      ...(!setup.hasStoredRow && { createOnly: true }),
      status: 'pending_setup',
      registeredAt: null,
      subscribedAppsAt: null,
    })
  } catch {
    return failRun(run, 'store_error', 'persist')
  }
  run.tokenStored = true
  steps.push('persist_token')

  // Before subscribing, so nothing is delivered for a number that may not connect.
  if (coexistence && !isEsCoexistenceEnabled()) {
    return failRun(run, 'coexistence_disabled', 'persist')
  }

  // Subscribe the WABA (idempotent).
  let subscribedAt: string
  try {
    await limited(deps, deps.meta.subscribeWabaToApp({ wabaId, accessToken }))
    subscribedAt = now().toISOString()
  } catch (err) {
    return failRun(run, 'meta_error', 'subscribe_waba', err)
  }
  steps.push('subscribe_waba')

  // Register only an explicitly identified live Cloud API number.
  let registeredAt: string | null = null
  if (!coexistence) {
    if (!mayRegister) {
      return failRun(
        run,
        accountMode === 'SANDBOX' ? 'test_number' : 'number_type_unconfirmed',
        'register',
      )
    }
    if (pin === null) return failRun(run, 'store_error', 'register')
    try {
      await limited(deps, deps.meta.registerPhoneNumber({ phoneNumberId, accessToken, pin }))
      registeredAt = now().toISOString()
      steps.push('register')
    } catch (err) {
      if (looksLikeSmbRegisterRefusal(err)) {
        // Defensive re-classification (doc 09 §2.2 step 5): this is a
        // coexistence number after all. Do not fail, do not retry /register.
        coexistence = true
        if (!isEsCoexistenceEnabled()) {
          // Record the kind, which also clears the PIN, and stop.
          await quietly(() =>
            deps.connections.upsertConnection({
              ...connection,
              connectionMethod: 'coexistence',
              coexistence: true,
              status: 'pending_setup',
              registeredAt: null,
              subscribedAppsAt: subscribedAt,
            }),
          )
          return failRun(run, 'coexistence_disabled', 'register')
        }
      } else {
        return failRun(run, 'meta_error', 'register', err)
      }
    }
  }

  // Final write: connected. registered_at stays NULL for coexistence by design,
  // and a coexistence write makes the store clear any PIN.
  run.connectedWrite = {
    ...connection,
    ...(coexistence ? { connectionMethod: 'coexistence' as const, coexistence: true } : classification),
    status: 'connected',
    registeredAt,
    subscribedAppsAt: subscribedAt,
  }
  try {
    await deps.connections.upsertConnection(run.connectedWrite)
  } catch {
    return failRun(run, 'store_error', 'persist')
  }
  steps.push('persist')
  // The connection is complete; the session record is bookkeeping only.
  const { session } = run
  if (session) {
    await quietly(() =>
      deps.sessions.update(session.id, { status: 'connected', completedSteps: [...steps] }),
    )
  }

  return { ok: true, status: 'connected', coexistence, alreadyConnected: false, steps }
}

/** The classification Meta's answer supports; empty when it gave none. */
function classify(onBizApp: boolean | null | undefined): Setup['classification'] {
  if (onBizApp === true) return { connectionMethod: 'coexistence', coexistence: true }
  if (onBizApp === false) return { connectionMethod: 'embedded_signup', coexistence: false }
  return {}
}

export async function finishEmbeddedSignup(
  deps: FinishDeps,
  input: FinishInput,
): Promise<FinishResult> {
  const run = newRun(deps)
  const { now, steps } = run
  const fail = (reason: FinishFailureReason, step: FinishStep, err?: unknown) =>
    failRun(run, reason, step, err)

  const refuse = (reason: FinishFailureReason): FinishResult => ({
    ok: false, reason, step: 'session', resumable: false, steps,
  })

  // Checked before the claim so a configuration fault does not use up the signup.
  if (!process.env.META_APP_ID?.trim()) return refuse('not_configured')

  // 1. Session: same user, still admin of THAT account, unexpired, single-use claim.
  let claimStarted = false
  const sessionStore: SignupSessionStore = {
    insert: (row) => deps.sessions.insert(row),
    findByStateHash: async (hash) => {
      const found = await deps.sessions.findByStateHash(hash)
      if (input.callerAccountId && found?.accountId !== input.callerAccountId) return null
      return found
    },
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
  const session = claimed.session
  const { accountId } = session
  run.session = session
  run.accountId = accountId

  // 2. Exchange the single-use code immediately.
  let accessToken: string
  try {
    ;({ accessToken } = await limited(
      deps,
      deps.meta.exchangeCodeForToken({ code: input.code }),
    ))
  } catch (err) {
    return fail('meta_error', 'exchange_code', err)
  }
  steps.push('exchange_code')

  // 3. Prove the token is ours and which WABA it is granted on.
  let wabaId: string
  try {
    const dbg = await limited(deps, deps.meta.debugToken({ inputToken: accessToken }))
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
    const numbers = await limited(
      deps,
      deps.meta.getWabaPhoneNumberDetails({ wabaId, accessToken }),
    )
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
  const { onBizApp, accountMode } = await identifyNumber(deps, phoneNumberId, accessToken)
  if (session.mode === 'coexistence' && onBizApp !== true) {
    return fail('coexistence_not_confirmed', 'verify_number')
  }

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
    return {
      ok: true, status: 'connected', coexistence: onBizApp === true, alreadyConnected: true, steps,
    }
  }

  // An unfinished earlier connection is taken over by one run at a time.
  if (existing) {
    let held: boolean
    try {
      held = await deps.connections.claimSetup(accountId, {
        staleBefore: new Date(now().getTime() - SETUP_LEASE_MS).toISOString(),
        includeUntracked: true,
      })
    } catch {
      return fail('store_error', 'persist')
    }
    if (!held) return fail('setup_in_progress', 'persist')
  }

  return completeSetup(run, {
    connection: { accountId, connectedBy: session.userId, phoneNumberId, wabaId, accessToken },
    classification: classify(onBizApp),
    // Meta says Business-app number ⇒ coexistence even if the session said
    // new_number: the safe direction (we then never call /register).
    coexistence: onBizApp === true,
    // Both must be positively reported. (verify `account_mode` = LIVE for real numbers)
    mayRegister: onBizApp === false && accountMode === 'LIVE',
    accountMode,
    hasStoredRow: existing !== null,
  })
}

export interface ResumeInput {
  /** Both server-resolved (requireRole). Resume takes nothing from the request. */
  accountId: string
  userId: string
}

export type ResumeDeps = Omit<FinishDeps, 'sessions' | 'isClaimedByOtherAccount'> & {
  /** Server-only read of the token `finish` stored (./stored-token.ts). */
  readStoredToken: (accountId: string) => Promise<string | null>
}

/**
 * Re-run the setup steps of an unfinished connection with its stored token; no
 * new code is needed. Only a row Embedded Signup left unfinished is touched.
 */
export async function resumeEmbeddedSignup(
  deps: ResumeDeps,
  input: ResumeInput,
): Promise<FinishResult> {
  const { accountId, userId } = input
  // `completeSetup` never uses the two dependencies resume does not have.
  const run = newRun(deps as unknown as FinishDeps)
  const refuse = (reason: FinishFailureReason, step: FinishStep): FinishResult => ({
    ok: false, reason, step, resumable: false, steps: [],
  })

  if (!process.env.META_APP_ID?.trim()) return refuse('not_configured', 'session')
  try {
    if (!(await deps.isStillAdmin(accountId, userId))) return refuse('role_revoked', 'session')
  } catch {
    return refuse('session_unavailable', 'session')
  }

  let state
  try {
    state = await deps.connections.getSetupState(accountId)
  } catch {
    return refuse('store_error', 'persist')
  }
  if (!state) return refuse('nothing_to_resume', 'persist')
  if (state.legacyConnected && state.connectionStatus === 'connected') {
    return {
      ok: true, status: 'connected', coexistence: state.coexistence, alreadyConnected: true, steps: [],
    }
  }
  // A manual save since then (legacy `connected`, or its own error text) wins.
  const unfinished =
    !state.legacyConnected &&
    (state.connectionStatus === 'pending_setup' || state.connectionStatus === 'needs_attention') &&
    (state.lastError === null || state.lastError.startsWith('embedded_signup:'))
  const { phoneNumberId, wabaId } = state
  if (!unfinished || !wabaId) return refuse('nothing_to_resume', 'persist')

  try {
    const held = await deps.connections.claimSetup(accountId, {
      staleBefore: new Date(run.now().getTime() - SETUP_LEASE_MS).toISOString(),
      includeUntracked: false,
    })
    if (!held) return refuse('setup_in_progress', 'persist')
  } catch {
    return refuse('store_error', 'persist')
  }
  // The token is already stored: from here a failure leaves `needs_attention`.
  run.accountId = accountId
  run.tokenStored = true

  let accessToken: string | null
  try {
    accessToken = await deps.readStoredToken(accountId)
  } catch {
    accessToken = null
  }
  if (!accessToken) return failRun(run, 'store_error', 'persist')

  const { onBizApp, accountMode } = await identifyNumber(run.deps, phoneNumberId, accessToken)
  // A row already known as coexistence stays that way whatever the lookup says.
  const coexistence = state.coexistence || onBizApp === true

  return completeSetup(run, {
    connection: { accountId, connectedBy: userId, phoneNumberId, wabaId, accessToken },
    classification: coexistence ? classify(true) : classify(onBizApp),
    coexistence,
    mayRegister: !coexistence && onBizApp === false && accountMode === 'LIVE',
    accountMode,
    hasStoredRow: true,
  })
}
