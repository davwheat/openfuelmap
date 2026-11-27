/**
  Open Fuel Map
  Copyright (C) 2026  David Wheatley

  This program is free software: you can redistribute it and/or modify
  it under the terms of the GNU General Public License as published by
  the Free Software Foundation, either version 3 of the License, or
  (at your option) any later version.

  This program is distributed in the hope that it will be useful,
  but WITHOUT ANY WARRANTY; without even the implied warranty of
  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
  GNU General Public License for more details.

  You should have received a copy of the GNU General Public License
  along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

/**
 * Aggregates that are expensive to compute and only change when the sync
 * writes new data. The sync rebuilds them at the end of every run, so a
 * request should normally find them already cached; the endpoints keep a
 * compute-on-miss path purely as a fallback if the sync stops running.
 */

import { PRICE_PERCENTILE_HIGH, PRICE_PERCENTILE_LOW } from "../types";
import { FUEL_TYPE_NAMES } from "../config";

export interface Brand {
  name: string;
  forecourt_count: number;
}

export interface FuelType {
  id: string;
  name: string;
}

export interface PricePercentiles {
  low: number;
  high: number;
}

export interface DailyPriceStat {
  date: string;
  fuel_type: string;
  price: number;
}

export type DailyStat = "median" | "trimmed_mean";

const DAILY_STATS: readonly DailyStat[] = ["median", "trimmed_mean"];

export const BRANDS_CACHE_KEY = "brands:v1";
export const BRANDS_CACHE_TTL_SECONDS = 24 * 60 * 60;

export const FUEL_TYPES_CACHE_KEY = "fuel-types:v1";
export const FUEL_TYPES_CACHE_TTL_SECONDS = 24 * 60 * 60;

export const PERCENTILES_CACHE_TTL_SECONDS = 6 * 60 * 60;
export const DAILY_STATS_CACHE_TTL_SECONDS = 6 * 60 * 60;

/** Earliest date to include in stats results (data before this is discarded). */
const STATS_MIN_DATE = "2026-03-25";

/** Longest lookback the endpoint offers, and so the most worth reading back. */
const STATS_MAX_RANGE_DAYS = 365;

/**
 * Days not yet finalised are taken a few at a time so that a cold
 * daily_price_stats table (or a long outage) heals over several syncs. D1
 * throttles a database that does too much work inside a 10 second window, and
 * a backlog that was retried whole on every sync never got through.
 */
const DAILY_STATS_MAX_CHUNK_DAYS = 5;

/**
 * Upstream can report a price change after the day it took effect, when that
 * day has already been finalised. Each chunk also recomputes this many days
 * before it so the stored figures absorb those late changes.
 */
const DAILY_STATS_REFINALISE_DAYS = 2;

const DAILY_STATS_PROGRESS_KEY = "daily_stats_finalised_through";

export function percentilesCacheKey(fuelType: string): string {
  return `price-percentiles:${fuelType}`;
}

export function dailyStatsCacheKey(stat: DailyStat): string {
  return `daily-prices:v4:${stat}`;
}

function addDays(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`) + days * 24 * 60 * 60 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function computeBrands(db: D1Database): Promise<Brand[]> {
  const rows = await db
    .prepare(
      `SELECT brand_name, COUNT(*) as forecourt_count
       FROM forecourts
       WHERE is_active = 1
       GROUP BY brand_name
       ORDER BY brand_name`,
    )
    .all<{ brand_name: string; forecourt_count: number }>();

  return rows.results.map((row) => ({
    name: row.brand_name,
    forecourt_count: row.forecourt_count,
  }));
}

export async function computeFuelTypes(db: D1Database): Promise<FuelType[]> {
  const rows = await db
    .prepare(
      "SELECT DISTINCT fuel_type FROM fuel_prices WHERE is_latest = 1 ORDER BY fuel_type",
    )
    .all<{ fuel_type: string }>();

  return rows.results.map((row) => ({
    id: row.fuel_type,
    name: FUEL_TYPE_NAMES[row.fuel_type] ?? row.fuel_type,
  }));
}

export async function computePricePercentiles(
  db: D1Database,
  fuelType: string,
): Promise<PricePercentiles | null> {
  const row = await db
    .prepare(
      `WITH ranked AS (
         SELECT price, PERCENT_RANK() OVER (ORDER BY price) AS pct
         FROM fuel_prices fp
         JOIN forecourts f ON f.node_id = fp.node_id
         WHERE fp.is_latest = 1 AND fp.fuel_type = ? AND f.is_active = 1
       )
       SELECT
         ROUND(MIN(CASE WHEN pct >= ? THEN price END), 1) AS low,
         ROUND(MAX(CASE WHEN pct <= ? THEN price END), 1) AS high
       FROM ranked`,
    )
    .bind(fuelType, PRICE_PERCENTILE_LOW, PRICE_PERCENTILE_HIGH)
    .first<{ low: number | null; high: number | null }>();

  if (row?.low == null || row?.high == null) return null;
  return { low: row.low, high: row.high };
}

/**
 * Computes both aggregates for a range of completed days.
 *
 * A day's figure is built from the price each station charged at the end of
 * it. That price is found with one index seek per station and fuel type,
 * starting from the current price list, so the cost follows the number of
 * stations and not the length of the price history. Walking the history to
 * rebuild every price period grew with each day of data kept, until D1
 * refused the work.
 *
 * A station with no price yet on a given day has no row to find and is left
 * out of that day.
 */
export async function computeDailyStatsForRange(
  db: D1Database,
  from: string,
  to: string,
): Promise<StoredStat[]> {
  const rows = await db
    .prepare(
      `WITH RECURSIVE dates(date) AS (
         SELECT ?1
         UNION ALL
         SELECT DATE(date, '+1 day') FROM dates WHERE date < ?2
       ),
       station_fuels AS MATERIALIZED (
         SELECT fp.node_id, fp.fuel_type
         FROM fuel_prices fp
         JOIN forecourts f ON f.node_id = fp.node_id AND f.is_active = 1
         WHERE fp.is_latest = 1
       ),
       prices_on_date AS MATERIALIZED (
         SELECT
           d.date,
           sf.fuel_type,
           (
             SELECT h.price
             FROM fuel_prices h
             WHERE h.node_id = sf.node_id
               AND h.fuel_type = sf.fuel_type
               AND h.price_change_effective_timestamp < DATE(d.date, '+1 day')
             ORDER BY h.price_change_effective_timestamp DESC
             LIMIT 1
           ) AS price
         FROM dates d
         CROSS JOIN station_fuels sf
       ),
       ranked AS (
         SELECT
           date,
           fuel_type,
           price,
           ROW_NUMBER() OVER by_price AS rn,
           COUNT(*) OVER (PARTITION BY fuel_type, date) AS cnt,
           PERCENT_RANK() OVER by_price AS pct
         FROM prices_on_date
         WHERE price IS NOT NULL
         WINDOW by_price AS (PARTITION BY fuel_type, date ORDER BY price)
       )
       SELECT
         date,
         fuel_type,
         ROUND(AVG(CASE WHEN rn IN ((cnt + 1) / 2, (cnt + 2) / 2) THEN price END), 1) AS median,
         ROUND(AVG(CASE WHEN pct >= ?3 AND pct <= ?4 THEN price END), 1) AS trimmed_mean
       FROM ranked
       GROUP BY fuel_type, date
       ORDER BY date, fuel_type`,
    )
    .bind(from, to, PRICE_PERCENTILE_LOW, PRICE_PERCENTILE_HIGH)
    .all<DailyAggregateRow>();

  return rows.results.flatMap(toStoredStats);
}

export interface StoredStat {
  stat: DailyStat;
  date: string;
  fuel_type: string;
  price: number;
}

interface DailyAggregateRow {
  date: string;
  fuel_type: string;
  median: number | null;
  trimmed_mean: number | null;
}

function toStoredStats(row: DailyAggregateRow): StoredStat[] {
  const stats: StoredStat[] = [];
  for (const stat of DAILY_STATS) {
    const price = row[stat];
    if (price != null) {
      stats.push({ stat, date: row.date, fuel_type: row.fuel_type, price });
    }
  }
  return stats;
}

/**
 * Today's aggregate, taken from the current prices rather than reconstructed
 * from history.
 *
 * The two agree: a day's figure is built from the price in effect at the end
 * of it, and for today that is exactly the is_latest set. Reading it directly
 * skips the lookup into history, which is why this runs on every sync while
 * the history path runs once a day.
 *
 * The value is provisional until the day ends -- each sync overwrites it, and
 * the history path later rewrites the day once it is complete.
 */
async function computeCurrentDayStats(db: D1Database): Promise<StoredStat[]> {
  const date = today();
  const rows = await db
    .prepare(
      `WITH current_prices AS (
         SELECT
           fp.fuel_type,
           fp.price,
           ROW_NUMBER() OVER (PARTITION BY fp.fuel_type ORDER BY fp.price) AS rn,
           COUNT(*) OVER (PARTITION BY fp.fuel_type) AS cnt,
           PERCENT_RANK() OVER (PARTITION BY fp.fuel_type ORDER BY fp.price) AS pct
         FROM fuel_prices fp
         JOIN forecourts f ON f.node_id = fp.node_id AND f.is_active = 1
         WHERE fp.is_latest = 1
       )
       SELECT
         fuel_type,
         ROUND(AVG(CASE WHEN rn IN ((cnt + 1) / 2, (cnt + 2) / 2) THEN price END), 1) AS median,
         ROUND(AVG(CASE WHEN pct >= ? AND pct <= ? THEN price END), 1) AS trimmed_mean
       FROM current_prices
       GROUP BY fuel_type`,
    )
    .bind(PRICE_PERCENTILE_LOW, PRICE_PERCENTILE_HIGH)
    .all<Omit<DailyAggregateRow, "date">>();

  return rows.results.flatMap((row) => toStoredStats({ date, ...row }));
}

/**
 * One statement for any number of rows, so a write either lands whole or not
 * at all. Row-per-statement batches left a chunk half stored when D1 rejected
 * the later batches.
 */
function insertDailyStats(
  db: D1Database,
  stats: StoredStat[],
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO daily_price_stats (stat, date, fuel_type, price)
       SELECT
         value ->> 'stat',
         value ->> 'date',
         value ->> 'fuel_type',
         value ->> 'price'
       FROM json_each(?)`,
    )
    .bind(JSON.stringify(stats));
}

export async function readDailyStats(
  db: D1Database,
  stat: DailyStat,
): Promise<DailyPriceStat[]> {
  const rows = await db
    .prepare(
      `SELECT date, fuel_type, price
       FROM daily_price_stats
       WHERE stat = ? AND date >= MAX(?, DATE('now', '-' || ? || ' days'))
       ORDER BY date, fuel_type`,
    )
    .bind(stat, STATS_MIN_DATE, STATS_MAX_RANGE_DAYS)
    .all<DailyPriceStat>();

  return rows.results;
}

async function refreshBrands(db: D1Database, kv: KVNamespace): Promise<number> {
  const brands = await computeBrands(db);
  await kv.put(BRANDS_CACHE_KEY, JSON.stringify(brands), {
    expirationTtl: BRANDS_CACHE_TTL_SECONDS,
  });
  return brands.length;
}

async function refreshFuelTypes(
  db: D1Database,
  kv: KVNamespace,
): Promise<number> {
  const fuelTypes = await computeFuelTypes(db);
  await kv.put(FUEL_TYPES_CACHE_KEY, JSON.stringify(fuelTypes), {
    expirationTtl: FUEL_TYPES_CACHE_TTL_SECONDS,
  });
  return fuelTypes.length;
}

async function refreshPercentiles(
  db: D1Database,
  kv: KVNamespace,
): Promise<number> {
  const fuelTypes = await computeFuelTypes(db);

  let refreshed = 0;
  for (const { id } of fuelTypes) {
    const percentiles = await computePricePercentiles(db, id);
    if (!percentiles) continue;
    await kv.put(percentilesCacheKey(id), JSON.stringify(percentiles), {
      expirationTtl: PERCENTILES_CACHE_TTL_SECONDS,
    });
    refreshed++;
  }
  return refreshed;
}

/**
 * Stores the aggregate for completed days not yet finalised, oldest first.
 *
 * Bounded per run: a cold table catches up over successive syncs.
 */
async function finaliseCompletedDays(db: D1Database): Promise<number> {
  const yesterday = addDays(today(), -1);

  // Progress is tracked apart from the stats rows because the table also holds
  // provisional rows for the current day, which would otherwise look like
  // finished days. Delete the sync_state row to rebuild everything from
  // STATS_MIN_DATE.
  const progress = await db
    .prepare("SELECT value FROM sync_state WHERE key = ?")
    .bind(DAILY_STATS_PROGRESS_KEY)
    .first<{ value: string }>();

  const firstPending = progress ? addDays(progress.value, 1) : STATS_MIN_DATE;
  if (firstPending > yesterday) return 0;

  const reachBack = addDays(firstPending, -DAILY_STATS_REFINALISE_DAYS);
  const from = reachBack > STATS_MIN_DATE ? reachBack : STATS_MIN_DATE;
  const chunkEnd = addDays(firstPending, DAILY_STATS_MAX_CHUNK_DAYS - 1);
  const to = chunkEnd < yesterday ? chunkEnd : yesterday;

  const stats = await computeDailyStatsForRange(db, from, to);

  // Batched so the rows and the progress marker commit together. Stored
  // separately, a failure between the two leaves them disagreeing about which
  // days are done.
  await db.batch([
    insertDailyStats(db, stats),
    db
      .prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)")
      .bind(DAILY_STATS_PROGRESS_KEY, to),
  ]);

  console.log(
    `[cache] Finalised daily stats for ${from}..${to} (${stats.length} rows)`,
  );
  return stats.length;
}

async function refreshDailyStats(
  db: D1Database,
  kv: KVNamespace,
): Promise<{ finalised: number; currentDay: number; backfillError?: unknown }> {
  const currentDay = await computeCurrentDayStats(db);
  if (currentDay.length > 0) await insertDailyStats(db, currentDay).run();

  // A failed backfill must not stop today's figure from being stored and
  // published, or the chart freezes for as long as the backfill keeps failing.
  let finalised = 0;
  let backfillError: unknown;
  try {
    finalised = await finaliseCompletedDays(db);
  } catch (err) {
    backfillError = err;
  }

  for (const stat of DAILY_STATS) {
    const rows = await readDailyStats(db, stat);
    await kv.put(dailyStatsCacheKey(stat), JSON.stringify(rows), {
      expirationTtl: DAILY_STATS_CACHE_TTL_SECONDS,
    });
  }

  return { finalised, currentDay: currentDay.length, backfillError };
}

export interface CacheRefreshResult {
  brands: number;
  fuelTypes: number;
  percentiles: number;
  dailyStatsFinalised: number;
  dailyStatsCurrentDay: number;
  /** One entry per cache that failed, so a caller can tell a quiet run from a broken one. */
  errors: string[];
  durationMs: number;
}

/**
 * Rebuilds every derived cache. Called at the end of a sync so the work
 * happens once per run instead of on whichever user request finds the cache
 * expired. Failures are logged and reported in the result instead of thrown —
 * a stale cache is not a reason to fail the sync that already wrote its data
 * successfully.
 */
export async function refreshDerivedCaches(
  db: D1Database,
  kv: KVNamespace,
): Promise<CacheRefreshResult> {
  const start = Date.now();
  const result: CacheRefreshResult = {
    brands: 0,
    fuelTypes: 0,
    percentiles: 0,
    dailyStatsFinalised: 0,
    dailyStatsCurrentDay: 0,
    errors: [],
    durationMs: 0,
  };

  const recordFailure = (cache: string, err: unknown) => {
    console.error(`[cache] Failed to refresh ${cache}:`, err);
    result.errors.push(
      `${cache}: ${err instanceof Error ? err.message : String(err)}`,
    );
  };

  try {
    result.brands = await refreshBrands(db, kv);
  } catch (err) {
    recordFailure("brands", err);
  }

  try {
    result.fuelTypes = await refreshFuelTypes(db, kv);
  } catch (err) {
    recordFailure("fuel types", err);
  }

  try {
    result.percentiles = await refreshPercentiles(db, kv);
  } catch (err) {
    recordFailure("price percentiles", err);
  }

  try {
    const daily = await refreshDailyStats(db, kv);
    result.dailyStatsFinalised = daily.finalised;
    result.dailyStatsCurrentDay = daily.currentDay;
    if (daily.backfillError !== undefined) {
      recordFailure("daily stats backfill", daily.backfillError);
    }
  } catch (err) {
    recordFailure("daily stats", err);
  }

  result.durationMs = Date.now() - start;
  console.log(
    `[cache] Refreshed in ${result.durationMs}ms: brands=${result.brands}, fuelTypes=${result.fuelTypes}, percentiles=${result.percentiles}, dailyStatsFinalised=${result.dailyStatsFinalised}, dailyStatsCurrentDay=${result.dailyStatsCurrentDay}`,
  );
  return result;
}
