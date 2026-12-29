-- =============================================================================
-- Cash cost basis fix
-- =============================================================================
-- CASH positions are stored with cost_basis 0, so portfolio_summary reported the
-- whole cash balance as gain, inflating account_summary and net_worth_summary.
-- Report cash cost as its current value (gain/loss 0) instead.
--
-- Only this view changes; the two rollup views read from it. No table data is
-- modified. Safe to re-run. Run once in the Supabase Studio SQL Editor.
-- =============================================================================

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
  ROUND((p.shares * pc.price - c.cost_basis)::NUMERIC, 2)      AS gain_loss,
  CASE
    WHEN c.cost_basis > 0
    THEN ROUND(((p.shares * pc.price - c.cost_basis) / c.cost_basis * 100)::NUMERIC, 2)
    ELSE NULL
  END                                                           AS gain_loss_percent,
  ROUND((p.shares * pc.change_amount)::NUMERIC, 2)             AS days_change

FROM public.positions p
JOIN public.accounts a   ON p.account_id = a.id
LEFT JOIN public.price_cache pc ON p.ticker = pc.ticker
CROSS JOIN LATERAL (
  SELECT CASE WHEN p.ticker = 'CASH' THEN p.shares * COALESCE(pc.price, 1)
              ELSE p.cost_basis
         END::NUMERIC(18, 2) AS cost_basis
) c
WHERE a.is_active = TRUE;
