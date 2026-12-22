-- Reconstruct historical payment receipts when invoice balances show that
-- money was already received but no corresponding ledger rows were migrated.
-- Deposits that were merely configured as due are intentionally not treated
-- as paid; only paid/partially-paid invoice balances provide evidence.
WITH invoice_paid_totals AS (
  SELECT
    i.id AS invoice_id,
    i.owner_id,
    COALESCE(i.invoice_number, '') AS invoice_number,
    COALESCE(i.client_name, '') AS client_name,
    GREATEST(0, COALESCE(i.grand_total, 0) - COALESCE(i.balance_remaining, i.grand_total, 0)) AS paid_total,
    COALESCE(i.issue_date, i.created_at, NOW()) AS paid_at
  FROM public.invoices AS i
  WHERE lower(COALESCE(i.status, '')) IN ('paid', 'partially_paid')
), ledger_totals AS (
  SELECT invoice_id, COALESCE(SUM(amount_paid), 0) AS recorded_total
  FROM public.payments
  GROUP BY invoice_id
), missing_receipts AS (
  SELECT
    invoice_paid_totals.*,
    invoice_paid_totals.paid_total - COALESCE(ledger_totals.recorded_total, 0) AS missing_total
  FROM invoice_paid_totals
  LEFT JOIN ledger_totals USING (invoice_id)
  WHERE invoice_paid_totals.paid_total - COALESCE(ledger_totals.recorded_total, 0) > 0.01
)
INSERT INTO public.payments (
  owner_id,
  invoice_id,
  invoice_number,
  client_name,
  amount_paid,
  payment_method,
  reference,
  notes,
  payment_date
)
SELECT
  owner_id,
  invoice_id,
  invoice_number,
  client_name,
  missing_total,
  'other',
  'LEGACY-BACKFILL-' || invoice_number,
  'Historical payment reconstructed from the invoice paid balance during migration.',
  paid_at
FROM missing_receipts;