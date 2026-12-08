import 'server-only'

import { createClient, type SupabaseClient } from '@supabase/supabase-js'

/**
 * Service-role client for the Embedded Signup routes. Needed because migration
 * 070 gives `authenticated` no write access to the signup sessions, and 071 makes
 * the Embedded Signup columns of `whatsapp_config` service-role-write-only.
 *
 * Only the /api/whatsapp/connect routes call this, after they have authenticated
 * the caller and resolved the account on the server.
 */
let client: SupabaseClient | null = null

export function esAdminClient(): SupabaseClient {
  client ??= createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
  return client
}
