-- =============================================================================
-- Incomplete cost basis detection (v1.10.0)
-- =============================================================================
-- Flags holdings whose cost per share is zero or below the lowest price the
-- security has ever had, and leaves them out of gain/loss and its totals.
--
-- Run once in the Supabase Studio SQL Editor BEFORE deploying API v1.10.0.
-- Includes the cash fix from schema_cash_cost_basis.sql. Safe to re-run.
-- No position data is modified.
-- =============================================================================

BEGIN;

ALTER TABLE public.price_cache
  ADD COLUMN IF NOT EXISTS lowest_price            NUMERIC(18, 4),
  ADD COLUMN IF NOT EXISTS lowest_price_checked_at TIMESTAMPTZ;

CREATE OR REPLACE VIEW public.portfolio_summary
WITH (security_invoker = true)
AS
SELECT
  p.id,
  p.user_id,
  p.account_id,
  a.name                                                        AS account_name,
  a.institution,
  a.type                                                        AS account_type,
  p.ticker,
  p.asset_name,
  p.asset_type,
  p.shares,
  c.cost_basis,
  CASE WHEN p.ticker = 'CASH' THEN 1 ELSE p.cost_basis_per_share
  END::NUMERIC(18, 6)                                           AS cost_basis_per_share,
  p.import_source,
  p.as_of_date,

  pc.price                                                      AS current_price,
  pc.previous_close,
  pc.change_amount,
  pc.change_percent,
  pc.last_fetched_at                                            AS price_as_of,

  ROUND((p.shares * pc.price)::NUMERIC, 2)                     AS current_value,
  CASE
    WHEN c.cost_incomplete THEN NULL
    ELSE ROUND((p.shares * pc.price - c.cost_basis)::NUMERIC, 2)
  END                                                           AS gain_loss,
  CASE
    WHEN c.cost_basis > 0 AND NOT c.cost_incomplete
    THEN ROUND(((p.shares * pc.price - c.cost_basis) / c.cost_basis * 100)::NUMERIC, 2)
    ELSE NULL
  END                                                           AS gain_loss_percent,
  ROUND((p.shares * pc.change_amount)::NUMERIC, 2)             AS days_change,
  c.cost_incomplete

FROM public.positions p
JOIN public.accounts a   ON p.account_id = a.id
LEFT JOIN public.price_cache pc ON p.ticker = pc.ticker
CROSS JOIN LATERAL (
  SELECT
    CASE WHEN p.ticker = 'CASH' THEN p.shares * COALESCE(pc.price, 1)
         ELSE p.cost_basis
    END::NUMERIC(18, 2) AS cost_basis,
    (
      p.ticker <> 'CASH' AND p.shares > 0
      AND (
        p.cost_basis <= 0
        OR (
          pc.lowest_price IS NOT NULL
          AND p.cost_basis / NULLIF(p.shares, 0) < LEAST(pc.lowest_price, pc.price) * 0.98
        )
      )
    ) AS cost_incomplete
) c
WHERE a.is_active = TRUE;

CREATE OR REPLACE VIEW public.account_summary
WITH (security_invoker = true)
AS
SELECT
  ps.user_id,
  ps.account_id,
  ps.account_name,
  ps.institution,
  ps.account_type,
  COUNT(ps.id)                    AS position_count,
  ROUND(SUM(ps.cost_basis), 2)    AS total_cost_basis,
  ROUND(SUM(ps.current_value), 2) AS total_current_value,
  ROUND(SUM(ps.gain_loss), 2)     AS total_gain_loss,
  ROUND(SUM(ps.days_change), 2)   AS total_days_change,
  MAX(ps.price_as_of)             AS price_as_of,
  (
    SELECT MAX(ih.imported_at)
    FROM public.import_history ih
    WHERE ih.account_id = ps.account_id
  )                               AS last_imported_at,
  COUNT(*) FILTER (WHERE ps.cost_incomplete) AS incomplete_cost_count,
  -- Cost of the holdings that total_gain_loss covers
  COALESCE(ROUND(SUM(ps.cost_basis) FILTER (WHERE NOT ps.cost_incomplete), 2), 0) AS tracked_cost_basis
FROM public.portfolio_summary ps
GROUP BY
  ps.user_id,
  ps.account_id,
  ps.account_name,
  ps.institution,
  ps.account_type;

CREATE OR REPLACE VIEW public.net_worth_summary
WITH (security_invoker = true)
AS
SELECT
  user_id,
  COUNT(DISTINCT account_id)      AS account_count,
  COUNT(id)                       AS position_count,
  ROUND(SUM(cost_basis), 2)       AS total_cost_basis,
  ROUND(SUM(current_value), 2)    AS total_current_value,
  ROUND(SUM(gain_loss), 2)        AS total_gain_loss,
  ROUND(SUM(days_change), 2)      AS total_days_change,
  CASE
    WHEN SUM(cost_basis) FILTER (WHERE NOT cost_incomplete) > 0
    THEN ROUND((SUM(gain_loss) / SUM(cost_basis) FILTER (WHERE NOT cost_incomplete) * 100)::NUMERIC, 2)
    ELSE NULL
  END                             AS total_gain_loss_percent,
  COUNT(*) FILTER (WHERE cost_incomplete) AS incomplete_cost_count
FROM public.portfolio_summary
GROUP BY user_id;

COMMIT;

-- Make the API pick up the new columns immediately
NOTIFY pgrst, 'reload schema';
