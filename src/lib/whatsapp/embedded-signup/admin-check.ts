import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * `isStillAdmin` for the Embedded Signup finish step: is `userId` an active
 * admin or owner of `accountId` right now?
 *
 * Reads `account_memberships` (migration 067), the table `is_account_member`
 * uses for RLS: a removed member has no row, a suspended one is not `active`.
 * `admin` MUST be a service-role client and both ids must be server-resolved
 * (they come from the signup session row).
 *
 * A lookup failure throws a fixed message: it never grants access, and it is
 * not reported as a revoked role.
 */

// Explicit list: `manager` (066) and any later role get no admin power here.
const ADMIN_ROLES: readonly string[] = ['owner', 'admin']

export function createIsStillAdmin(deps: {
  admin: Pick<SupabaseClient, 'from'>
}): (accountId: string, userId: string) => Promise<boolean> {
  return async (accountId, userId) => {
    if (!accountId || !userId) return false
    try {
      const { data, error } = await deps.admin
        .from('account_memberships')
        .select('role, status')
        .eq('account_id', accountId)
        .eq('user_id', userId)
        .maybeSingle()
      if (!error) {
        const row = data as { role: string; status: string } | null
        return row?.status === 'active' && ADMIN_ROLES.includes(row.role)
      }
    } catch {
      // fall through to the fixed message
    }
    throw new Error('membership check failed')
  }
}
