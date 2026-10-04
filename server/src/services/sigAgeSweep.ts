import { db } from '../db.js';
import { config } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { publishToMap } from './mapEvents.js';

const log = createLogger('sigAgeSweep');

// Run hourly: the window is measured in days, so anything finer is wasted work.
const SWEEP_INTERVAL_MS = 60 * 60_000;
// First pass a couple of minutes after boot so startup isn't competing with it.
const FIRST_PASS_DELAY_MS = 120_000;

interface StaleRow { id: string; systemId: string; mapId: string }

/**
 * Delete every signature nobody has seen for SIG_MAX_AGE_DAYS, on every map.
 *
 * `updated_at` is the "last seen" stamp, not `created_at`: a paste PATCHes each
 * sig it matches even when there is nothing to change (SignaturePane's
 * processPaste → updateSignature sets updated_at = NOW()), a manual edit does
 * too, and a new row starts at NOW(). So a site that is still in the system's
 * scan results keeps renewing itself every time somebody pastes, and only one
 * that has dropped out of every paste for the whole window ages out. That is
 * the difference between "old" and "stale" — the lazy WH sweep handles the
 * former for wormholes; this one handles the latter for every type.
 *
 * Not opt-in per map: unlike wormhole removal (which severs connections and so
 * has map-level consequences the owner chose), dropping a week-dead combat or
 * data site is pure housekeeping. A wormhole sig that does age out here just
 * loses its row — the connection's signature link is ON DELETE SET NULL, and the
 * orphan quarantine in whSweep decides what the missing sig means for the line.
 *
 * Returns the number of signatures removed.
 */
export async function sweepStaleSignatures(): Promise<number> {
  const days = config.sigMaxAgeDays;
  if (days <= 0) return 0;

  let rows: StaleRow[];
  try {
    const res = await db.query<StaleRow>(
      `DELETE FROM map_signatures s
        USING map_systems sys
        WHERE sys.id = s.system_id
          AND s.updated_at < NOW() - ($1 || ' days')::interval
        RETURNING s.id, s.system_id AS "systemId", sys.map_id AS "mapId"`,
      [String(days)],
    );
    rows = res.rows;
  } catch (err) {
    log.warn(`stale-signature sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
  if (rows.length === 0) return 0;

  const byMap = new Map<string, { systems: Set<string>; count: number }>();
  for (const r of rows) {
    const entry = byMap.get(r.mapId) ?? { systems: new Set<string>(), count: 0 };
    entry.systems.add(r.systemId);
    entry.count += 1;
    byMap.set(r.mapId, entry);
  }

  for (const [mapId, { systems, count }] of byMap) {
    // Same bookkeeping as a user delete: the map changed (updated_at, NOT
    // last_active_at — housekeeping must not count as someone using the map).
    await db.query(`UPDATE maps SET updated_at = NOW() WHERE id = $1`, [mapId]).catch(() => {});
    // Server-originated → actor null so every connected client re-reads the
    // system's sig list (none will match their own CLIENT_ID).
    for (const systemId of systems) publishToMap(mapId, { type: 'sig.changed', actor: null, systemId });
    log.info(`map ${mapId}: removed ${count} signature(s) not seen for ${days}+ day(s) across ${systems.size} system(s)`);
  }
  return rows.length;
}

/**
 * Start the periodic stale-signature sweep. Window is config.sigMaxAgeDays
 * (env SIG_MAX_AGE_DAYS, default 7); 0 disables it.
 */
export function startSigAgeSweeper(): void {
  const days = config.sigMaxAgeDays;
  if (days <= 0) { log.info('stale-signature sweep disabled (SIG_MAX_AGE_DAYS=0)'); return; }
  log.info(`stale-signature sweep enabled (signatures not seen for ${days} day(s) are removed; checked hourly)`);
  setTimeout(() => { void sweepStaleSignatures(); }, FIRST_PASS_DELAY_MS);
  setInterval(() => { void sweepStaleSignatures(); }, SWEEP_INTERVAL_MS);
}
