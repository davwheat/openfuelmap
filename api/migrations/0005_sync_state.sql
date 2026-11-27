--  Open Fuel Map
--  Copyright (C) 2026  David Wheatley
--
--  This program is free software: you can redistribute it and/or modify
--  it under the terms of the GNU General Public License as published by
--  the Free Software Foundation, either version 3 of the License, or
--  (at your option) any later version.
--
--  This program is distributed in the hope that it will be useful,
--  but WITHOUT ANY WARRANTY; without even the implied warranty of
--  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
--  GNU General Public License for more details.
--
--  You should have received a copy of the GNU General Public License
--  along with this program.  If not, see <http://www.gnu.org/licenses/>.

-- Progress markers that have to commit in the same transaction as the rows
-- they describe. The daily stats marker lived in KV, where a failed write to
-- daily_price_stats and the marker could disagree about which days were done.
CREATE TABLE IF NOT EXISTS sync_state (
    key   TEXT NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

-- Carries existing progress over so that a populated table is not rebuilt from
-- the start. For each statistic, the marker candidate is the last day of the
-- first unbroken run of stored days; anything after a gap was written out of
-- order, such as a provisional row for the current day. That last day can
-- itself be provisional or, after a failed write, incomplete, so the marker is
-- placed one day before the earliest candidate. An empty table gets no marker
-- and is filled from the beginning.
INSERT OR IGNORE INTO sync_state (key, value)
SELECT 'daily_stats_finalised_through', DATE(MIN(run_end), '-1 day')
FROM (
    SELECT MIN(s.date) AS run_end
    FROM (SELECT DISTINCT stat, date FROM daily_price_stats) s
    WHERE NOT EXISTS (
        SELECT 1
        FROM daily_price_stats n
        WHERE n.stat = s.stat AND n.date = DATE(s.date, '+1 day')
    )
    GROUP BY s.stat
)
HAVING MIN(run_end) IS NOT NULL;
