'use strict';

const cron = require('node-cron');
const { fetchPrices } = require('./priceRefresh');
const { refreshLowestPrices } = require('./lowestPrice');
const { captureSnapshot, previousWeekdayMarketDate } = require('./snapshotService');
const logger = require('../utils/logger');

// =============================================================================
// Scheduler
// =============================================================================
// Runs three cron jobs:
//   1. Nightly full price refresh + portfolio snapshot (PRICE_REFRESH_CRON)
//      Default: '0 17 * * 1-5' = 5pm CT, Monday-Friday
//   2. Intraday price refresh, no snapshot (INTRADAY_PRICE_REFRESH_CRON)
//      Default: '30 9-15 * * 1-5' = 9:30am-3:30pm ET, Monday-Friday
//      Always runs in America/New_York regardless of the server's TZ, since
//      market hours are ET-based. Keeps Dashboard/Watchlist prices fresh
//      throughout the trading day instead of only at close.
//   3. Morning snapshot settle (SNAPSHOT_SETTLE_CRON)
//      Default: '25 9 * * 2-6' = 9:25am ET, Tuesday-Saturday, America/New_York
//      Refreshes prices before the open and re-snapshots the previous weekday
//      so it picks up mutual fund NAVs that weren't published by the nightly run.
//
// All are started once from server.js on startup.
//
// In RPG terms: think of these as submitted batch jobs that run on a schedule
// =============================================================================

let priceRefreshJob = null;
let intradayPriceRefreshJob = null;
let snapshotSettleJob = null;

const startScheduler = () => {
  // --- Nightly job: full refresh + snapshot ---
  const schedule = process.env.PRICE_REFRESH_CRON || '0 17 * * 1-5';
  const timezone = process.env.TZ || 'America/Chicago';

  logger.info(`Price refresh scheduled: ${schedule} (${timezone})`);

  priceRefreshJob = cron.schedule(
    schedule,
    async () => {
      logger.info('Nightly price refresh triggered by cron');
      try {
        const results = await fetchPrices();
        logger.info('Nightly price refresh complete', results);
      } catch (err) {
        logger.error('Nightly price refresh failed', { error: err.message });
      }

      // Capture daily portfolio snapshot after prices are fresh
      try {
        const snapResults = await captureSnapshot();
        logger.info('Nightly snapshot complete', snapResults);
      } catch (snapErr) {
        logger.error('Nightly snapshot failed', { error: snapErr.message });
        // Non-fatal — price refresh already succeeded
      }

      // Weekly per ticker; only fetches lows that are missing or stale
      await refreshLowestPrices();
    },
    {
      timezone,
    }
  );

  // --- Intraday job: price refresh only, no snapshot ---
  const intradaySchedule = process.env.INTRADAY_PRICE_REFRESH_CRON || '30 9-15 * * 1-5';
  const intradayTimezone = 'America/New_York';

  logger.info(`Intraday price refresh scheduled: ${intradaySchedule} (${intradayTimezone})`);

  intradayPriceRefreshJob = cron.schedule(
    intradaySchedule,
    async () => {
      logger.info('Intraday price refresh triggered by cron');
      try {
        const results = await fetchPrices();
        logger.info('Intraday price refresh complete', results);
      } catch (err) {
        logger.error('Intraday price refresh failed', { error: err.message });
      }
    },
    {
      timezone: intradayTimezone,
    }
  );

  // --- Morning settle job: refresh + re-snapshot the previous weekday ---
  // Mutual fund NAVs (e.g. VTTHX) reach Yahoo the next morning, after the
  // nightly snapshot has already stored the prior NAV. Before the open,
  // regularMarketPrice is still the previous session's close for stocks/ETFs
  // and the fresh NAV for funds, so re-snapshotting the previous weekday here
  // replaces the stale value. Tue-Sat covers Mon-Fri.
  const settleSchedule = process.env.SNAPSHOT_SETTLE_CRON || '25 9 * * 2-6';
  const settleTimezone = 'America/New_York';

  logger.info(`Snapshot settle scheduled: ${settleSchedule} (${settleTimezone})`);

  snapshotSettleJob = cron.schedule(
    settleSchedule,
    async () => {
      const snapshotDate = previousWeekdayMarketDate();
      logger.info(`Snapshot settle triggered by cron for ${snapshotDate}`);
      try {
        const results = await fetchPrices();
        logger.info('Snapshot settle price refresh complete', results);
      } catch (err) {
        logger.error('Snapshot settle price refresh failed', { error: err.message });
        return; // keep the nightly snapshot rather than re-saving stale prices
      }
      try {
        const snapResults = await captureSnapshot(snapshotDate);
        logger.info('Snapshot settle complete', snapResults);
      } catch (snapErr) {
        logger.error('Snapshot settle failed', { error: snapErr.message });
      }
    },
    {
      timezone: settleTimezone,
    }
  );

  // Fill in any missing lows now, so a new deploy doesn't wait for tonight
  refreshLowestPrices();

  logger.info('Scheduler started');
};

const stopScheduler = () => {
  if (priceRefreshJob) {
    priceRefreshJob.stop();
    logger.info('Nightly scheduler stopped');
  }
  if (intradayPriceRefreshJob) {
    intradayPriceRefreshJob.stop();
    logger.info('Intraday scheduler stopped');
  }
  if (snapshotSettleJob) {
    snapshotSettleJob.stop();
    logger.info('Snapshot settle scheduler stopped');
  }
};

module.exports = { startScheduler, stopScheduler };
