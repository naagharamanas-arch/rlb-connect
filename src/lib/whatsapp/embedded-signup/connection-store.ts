import type { SupabaseClient } from '@supabase/supabase-js'
import { encrypt as defaultEncrypt } from '@/lib/whatsapp/encryption'

/**
 * Storage port for a WhatsApp connection (docs/architecture/09, slice S1).
 *
 * Embedded Signup talks only to this interface so storage can move from
 * `whatsapp_config` (one number per account, today) to `whatsapp_numbers`
 * (multi-number, M1) without touching the connect flow.
 *
 * Secrets: the access token and the optional two-step PIN are accepted in
 * plaintext, encrypted with the existing token-encryption helper before they are
 * written, and are NEVER returned, logged or put into an error by any method
 * here. Reads of secrets stay with `fetchWhatsAppConfig`
 * (src/lib/credentials/server.ts; the PIN via ./stored-pin.ts); this module
 * selects only non-secret columns.
 *
 * Writes need migration 071.
 */

// The three lists below mirror the CHECK constraints in migration 071.
const CONNECTION_STATUSES = [
  'pending_setup',
  'connected',
  'needs_attention',
  'disconnected',
] as const
const CONNECTION_METHODS = ['manual', 'embedded_signup', 'coexistence'] as const
const TOKEN_KINDS = ['manual', 'business_integration', 'system_user'] as const

/**
 * Stored in `whatsapp_config.connection_status` (071). The legacy
 * `whatsapp_config.status` column only knows connected|disconnected.
 */
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number]
export type ConnectionMethod = (typeof CONNECTION_METHODS)[number]
export type TokenKind = (typeof TOKEN_KINDS)[number]

/** Non-secret view of a stored connection. */
export interface StoredConnection {
  accountId: string
  phoneNumberId: string
  wabaId: string | null
  status: ConnectionStatus
  registeredAt: string | null
  subscribedAppsAt: string | null
}

export interface UpsertConnectionInput {
  /** Server-resolved account (from the signup session). Never from a request body. */
  accountId: string
  /**
   * The member doing this connect. Written as `connected_by` (and `user_id` on
   * insert); a `connected_by` already stored is kept.
   */
  connectedBy: string
  phoneNumberId: string
  wabaId: string
  /** Plaintext business token; encrypted by the store, never returned. */
  accessToken: string
  /** `pending_setup` right after the code exchange; `connected` once setup completes. */
  status: 'pending_setup' | 'connected'
  /** Null for coexistence numbers BY DESIGN (no /register, no PIN). */
  registeredAt: string | null
  subscribedAppsAt: string | null
  // Optional (071). An omitted field is not written, so a later upsert keeps it.
  connectionMethod?: ConnectionMethod
  coexistence?: boolean
  tokenKind?: TokenKind
  /**
   * Plaintext 6-digit PIN; encrypted by the store, never returned. Refused for
   * a coexistence connection, which also clears any PIN already stored.
   */
  twoStepPin?: string
  /**
   * The caller found no row: write only if that is still true, so two first-time
   * setups running at once cannot both go on to /register.
   */
  createOnly?: boolean
}

/** A fixed, non-secret code saved with a status, in `last_registration_error`. */
export type StatusReasonCode = `embedded_signup:${string}`

export type MarkStatusResult =
  | { ok: true }
  | { ok: false; reason: 'invalid_status' | 'invalid_reason' | 'not_found' }

/** What `resume` needs to decide whether a stored connection may be set up again. */
export interface SetupState {
  phoneNumberId: string
  wabaId: string | null
  /** Legacy `status` column: true means the number is in use. */
  legacyConnected: boolean
  connectionStatus: ConnectionStatus | null
  coexistence: boolean
  lastError: string | null
}

export interface ClaimSetupOptions {
  /** A `pending_setup` row last written before this ISO time was abandoned. */
  staleBefore: string
  /**
   * Also take over any other disconnected row: one Embedded Signup never tracked,
   * or one whose `connection_status` a later manual save left behind.
   */
  includeUntracked: boolean
}

export interface ConnectionStore {
  getByAccount(accountId: string): Promise<StoredConnection | null>
  getSetupState(accountId: string): Promise<SetupState | null>
  /**
   * Atomically take an unfinished connection for one setup run. False means it
   * is connected, or another run holds it. Needs no extra column: the claimed
   * row is `pending_setup` with a fresh `updated_at`.
   */
  claimSetup(accountId: string, options: ClaimSetupOptions): Promise<boolean>
  upsertConnection(input: UpsertConnectionInput): Promise<void>
  markStatus(
    accountId: string,
    status: ConnectionStatus,
    reasonCode?: StatusReasonCode,
  ): Promise<MarkStatusResult>
}

const NON_SECRET_COLUMNS =
  'account_id, phone_number_id, waba_id, status, registered_at, subscribed_apps_at'

/**
 * `whatsapp_config`-backed store. `admin` MUST be a service-role client (the
 * credential columns are withheld from `authenticated`, migration 063, and the
 * 071 columns are not writable by it).
 *
 * `getByAccount` still reports the legacy `status` column.
 */
export function createWhatsAppConfigStore(deps: {
  admin: Pick<SupabaseClient, 'from'>
  encrypt?: (plain: string) => string
}): ConnectionStore {
  const { admin } = deps
  const encrypt = deps.encrypt ?? defaultEncrypt

  return {
    async getByAccount(accountId) {
      const { data, error } = await admin
        .from('whatsapp_config')
        .select(NON_SECRET_COLUMNS)
        .eq('account_id', accountId)
        .maybeSingle()
      if (error) throw new Error('connection store read failed')
      if (!data) return null
      const row = data as {
        account_id: string
        phone_number_id: string
        waba_id: string | null
        status: string
        registered_at: string | null
        subscribed_apps_at: string | null
      }
      return {
        accountId: row.account_id,
        phoneNumberId: row.phone_number_id,
        wabaId: row.waba_id,
        status: row.status === 'connected' ? 'connected' : 'disconnected',
        registeredAt: row.registered_at,
        subscribedAppsAt: row.subscribed_apps_at,
      }
    },

    async getSetupState(accountId) {
      const { data, error } = await admin
        .from('whatsapp_config')
        .select(
          'phone_number_id, waba_id, status, connection_status, coexistence, last_registration_error',
        )
        .eq('account_id', accountId)
        .maybeSingle()
      if (error) throw new Error('connection store read failed')
      if (!data) return null
      const row = data as {
        phone_number_id: string
        waba_id: string | null
        status: string
        connection_status: ConnectionStatus | null
        coexistence: boolean | null
        last_registration_error: string | null
      }
      return {
        phoneNumberId: row.phone_number_id,
        wabaId: row.waba_id,
        legacyConnected: row.status === 'connected',
        connectionStatus: row.connection_status,
        coexistence: row.coexistence === true,
        lastError: row.last_registration_error,
      }
    },

    async claimSetup(accountId, { staleBefore, includeUntracked }) {
      // Each attempt is one conditional UPDATE … RETURNING: Postgres re-checks the
      // filters under the row lock, so only one caller can win.
      const take = () =>
        admin
          .from('whatsapp_config')
          .update({ connection_status: 'pending_setup', updated_at: new Date().toISOString() })
          .eq('account_id', accountId)
          .eq('status', 'disconnected')
      const attempts = [
        () => take().eq('connection_status', 'needs_attention'),
        () => take().eq('connection_status', 'pending_setup').lt('updated_at', staleBefore),
        ...(includeUntracked
          ? [
              () => take().is('connection_status', null),
              () => take().eq('connection_status', 'disconnected'),
              () => take().eq('connection_status', 'connected'),
            ]
          : []),
      ]
      for (const attempt of attempts) {
        const { data, error } = await attempt().select('account_id')
        if (error) throw new Error('connection store write failed')
        if (data?.length) return true
      }
      return false
    },

    async upsertConnection(input) {
      // Messages are fixed strings: a rejected value must never be echoed.
      const invalid = () => new Error('connection store input invalid')
      const { connectionMethod, tokenKind, twoStepPin } = input
      if (!CONNECTION_STATUSES.includes(input.status)) throw invalid()
      if (connectionMethod !== undefined && !CONNECTION_METHODS.includes(connectionMethod)) {
        throw invalid()
      }
      if (tokenKind !== undefined && !TOKEN_KINDS.includes(tokenKind)) throw invalid()
      if (twoStepPin !== undefined && !/^\d{6}$/.test(twoStepPin)) throw invalid()
      if (connectionMethod === 'coexistence' && input.coexistence === false) throw invalid()
      const coexistence = connectionMethod === 'coexistence' ? true : input.coexistence
      if (coexistence && twoStepPin !== undefined) throw invalid()

      const { data: existing, error: readError } = await admin
        .from('whatsapp_config')
        .select('id, coexistence, connected_by')
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (readError) throw new Error('connection store read failed')
      // A concurrent insert after this read fails on the unique account_id.
      if (input.createOnly && existing) throw new Error('connection store row already exists')
      // A caller that does not say otherwise cannot add a PIN to a coexistence row.
      const storedCoexistence = (existing as { coexistence?: boolean } | null)?.coexistence
      if (twoStepPin !== undefined && coexistence === undefined && storedCoexistence) {
        throw invalid()
      }

      const now = new Date().toISOString()
      const connected = input.status === 'connected'
      // Any throw from here on is replaced: it could carry the row being written.
      try {
        const row = {
          phone_number_id: input.phoneNumberId,
          waba_id: input.wabaId,
          access_token: encrypt(input.accessToken),
          // Legacy column: `pending_setup` is not representable there.
          status: connected ? 'connected' : 'disconnected',
          connection_status: input.status,
          // The first connector is kept; a retry by another admin does not replace it.
          ...(!(existing as { connected_by?: string | null } | null)?.connected_by && {
            connected_by: input.connectedBy,
          }),
          connected_at: connected ? now : null,
          registered_at: input.registeredAt,
          subscribed_apps_at: input.subscribedAppsAt,
          last_registration_error: null,
          updated_at: now,
          ...(connectionMethod !== undefined && { connection_method: connectionMethod }),
          ...(coexistence !== undefined && { coexistence }),
          ...(tokenKind !== undefined && { token_kind: tokenKind }),
          ...(twoStepPin !== undefined && { two_step_pin: encrypt(twoStepPin) }),
          ...(coexistence && { two_step_pin: null }),
        }
        const { error } = existing
          ? await admin.from('whatsapp_config').update(row).eq('account_id', input.accountId)
          : await admin
              .from('whatsapp_config')
              .insert({ account_id: input.accountId, user_id: input.connectedBy, ...row })
        if (error) throw error
      } catch {
        throw new Error('connection store write failed')
      }
    },

    async markStatus(accountId, status, reasonCode) {
      if (!CONNECTION_STATUSES.includes(status)) return { ok: false, reason: 'invalid_status' }
      // Codes only, so no free text (and no secret) can reach the column.
      if (reasonCode !== undefined && !/^embedded_signup:[a-z_]{1,60}$/.test(reasonCode)) {
        return { ok: false, reason: 'invalid_reason' }
      }
      const { data, error } = await admin
        .from('whatsapp_config')
        .update({
          connection_status: status,
          updated_at: new Date().toISOString(),
          ...(reasonCode !== undefined && { last_registration_error: reasonCode }),
        })
        .eq('account_id', accountId)
        .select('account_id')
      if (error) throw new Error('connection store write failed')
      return data?.length ? { ok: true } : { ok: false, reason: 'not_found' }
    },
  }
}
