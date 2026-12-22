-- Canonicalize all business records to the oldest auth_users row.
-- Binti is a single-company workspace. Duplicate/reset login identities
-- previously caused records stamped with older owner_ids to become invisible.

DO $$
DECLARE
  canonical_owner TEXT;
BEGIN
  SELECT id::text
  INTO canonical_owner
  FROM public.auth_users
  ORDER BY created_at ASC NULLS LAST, id ASC
  LIMIT 1;

  IF canonical_owner IS NOT NULL THEN
    UPDATE public.company_settings SET owner_id = canonical_owner WHERE owner_id IS DISTINCT FROM canonical_owner;
    UPDATE public.clients SET owner_id = canonical_owner WHERE owner_id IS DISTINCT FROM canonical_owner;
    UPDATE public.products SET owner_id = canonical_owner WHERE owner_id IS DISTINCT FROM canonical_owner;
    UPDATE public.quotes SET owner_id = canonical_owner WHERE owner_id IS DISTINCT FROM canonical_owner;
    UPDATE public.invoices SET owner_id = canonical_owner WHERE owner_id IS DISTINCT FROM canonical_owner;
    UPDATE public.payments SET owner_id = canonical_owner WHERE owner_id IS DISTINCT FROM canonical_owner;
  END IF;
END $$;
