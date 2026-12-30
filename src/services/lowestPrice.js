'use strict';

const YahooFinance = require('yahoo-finance2').default;
const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
const { getAdminClient } = require('../lib/supabase');
const logger = require('../utils/logger');

// =============================================================================
// Lowest Price Service
// =============================================================================
// Stores each held ticker's all-time low in price_cache.lowest_price.
//
// Brokers report a cost of $0 for lots they have no history on (common after a
// transfer or inheritance), which drags the average cost far below anything the
// security ever traded at. portfolio_summary compares cost per share with
// lowest_price to set cost_incomplete, and leaves those holdings out of gain/loss.
//
// Yahoo closes are split-adjusted, so lows are re-read weekly to pick up splits.
// =============================================================================

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const HISTORY_START = '1970-01-01';

// Lowest price in a list of chart bars, or null when there is no usable data.
const lowestFromBars = (bars) => {
  const prices = (bars || []).flatMap(b => [b.low, b.close]).filter(p => p > 0);
  return prices.length > 0 ? prices.reduce((a, b) => Math.min(a, b)) : null;
};

// Refresh lows that are missing or stale. Pass tickers to limit the check to
// those; by default every held ticker is considered. Never throws — a missing
// low only means a holding can't be checked yet.
const refreshLowestPrices = async (tickers = null) => {
  const results = { updated: 0, failed: 0 };
  try {
    const supabase = getAdminClient();

    let held = tickers;
    if (!held) {
      const { data, error } = await supabase.from('positions').select('ticker');
      if (error) throw error;
      held = data.map(p => p.ticker);
    }
    held = [...new Set(held)];
    if (held.length === 0) return results;

    const { data: rows, error: cacheError } = await supabase
      .from('price_cache')
      .select('ticker, lowest_price_checked_at')
      .in('ticker', held)
      .eq('fetch_source', 'yahoo');
    if (cacheError) throw cacheError;

    const cutoff = Date.now() - MAX_AGE_MS;
    const due = rows.filter(r =>
      !r.lowest_price_checked_at || new Date(r.lowest_price_checked_at).getTime() < cutoff
    );

    for (const { ticker } of due) {
      try {
        const chart = await yahooFinance.chart(ticker, { period1: HISTORY_START, interval: '1mo' });
        const { error } = await supabase
          .from('price_cache')
          .update({
            lowest_price: lowestFromBars(chart.quotes),
            lowest_price_checked_at: new Date().toISOString(),
          })
          .eq('ticker', ticker);
        if (error) throw error;
        results.updated++;
      } catch (err) {
        logger.warn(`Failed to refresh lowest price for ${ticker}`, { error: err.message });
        results.failed++;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (due.length > 0) logger.info('Lowest price refresh complete', results);
  } catch (err) {
    logger.warn('Lowest price refresh skipped', { error: err.message });
  }
  return results;
};

module.exports = { refreshLowestPrices, lowestFromBars };
