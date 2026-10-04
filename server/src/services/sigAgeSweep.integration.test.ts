import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';

// Mock config (real db) so we can set the window and disable the sweep.
const state = vi.hoisted(() => ({ sigMaxAgeDays: 7 }));
vi.mock('../config.js', async (importActual) => {
  const base = (await importActual<typeof import('../config.js')>()).config as Record<string, unknown>;
  return { config: new Proxy({}, { get: (_t, k: string) => (k === 'sigMaxAgeDays' ? state.sigMaxAgeDays : base[k]) }) };
});

import { ensureIntegrationDb, truncateAll, seedUser } from '../test/integrationDb.js';
import { db } from '../db.js';
import { sweepStaleSignatures } from './sigAgeSweep.js';

const dbReady = await ensureIntegrationDb();

// A plain map — NOT opted in to lazy wormhole removal, to prove this sweep
// runs everywhere.
async function seedMap(userId: number): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO maps (user_id, name) VALUES ($1, 'Age Map') RETURNING id`, [userId]);
  return rows[0].id;
}
async function seedSystem(mapId: string, name: string): Promise<string> {
  const id = crypto.randomUUID();
  await db.query(`INSERT INTO map_systems (id, map_id, name, system_class) VALUES ($1, $2, $3, 'C4')`, [id, mapId, name]);
  return id;
}
// A sig created a month ago and last seen (updated) `seenDaysAgo` days ago.
async function seedSig(systemId: string, sigId: string, seenDaysAgo: number, sigType = 'combat'): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO map_signatures (system_id, sig_id, sig_type, created_at, updated_at)
     VALUES ($1, $2, $3, NOW() - interval '30 days', NOW() - ($4 || ' days')::interval) RETURNING id`,
    [systemId, sigId, sigType, String(seenDaysAgo)]);
  return rows[0].id;
}
const sigExists = async (id: string): Promise<boolean> =>
  (await db.query(`SELECT 1 FROM map_signatures WHERE id = $1`, [id])).rows.length > 0;

describe.skipIf(!dbReady)('stale-signature sweep (integration)', () => {
  let ownerId: number;
  beforeEach(async () => {
    await truncateAll();
    state.sigMaxAgeDays = 7;
    ownerId = await seedUser({ characterId: 901 });
  });

  it('removes signatures not seen for longer than the window, whatever their type', async () => {
    const mapId = await seedMap(ownerId);
    const sys = await seedSystem(mapId, 'A');
    const combat   = await seedSig(sys, 'ABC-123', 8, 'combat');
    const wormhole = await seedSig(sys, 'DEF-456', 10, 'wormhole');
    const unknown  = await seedSig(sys, 'GHI-789', 30, 'unknown');

    expect(await sweepStaleSignatures()).toBe(3);

    expect(await sigExists(combat)).toBe(false);
    expect(await sigExists(wormhole)).toBe(false);
    expect(await sigExists(unknown)).toBe(false);
  });

  it('keeps a signature that was re-pasted recently even though it was created long ago', async () => {
    const mapId = await seedMap(ownerId);
    const sys = await seedSystem(mapId, 'A');
    const stillThere = await seedSig(sys, 'ABC-123', 1);   // created 30d ago, seen yesterday
    const borderline = await seedSig(sys, 'DEF-456', 6);   // seen 6d ago, inside a 7d window

    expect(await sweepStaleSignatures()).toBe(0);

    expect(await sigExists(stillThere)).toBe(true);
    expect(await sigExists(borderline)).toBe(true);
  });

  it('honours a different window', async () => {
    state.sigMaxAgeDays = 3;
    const mapId = await seedMap(ownerId);
    const sys = await seedSystem(mapId, 'A');
    const old   = await seedSig(sys, 'ABC-123', 4);
    const fresh = await seedSig(sys, 'DEF-456', 2);

    expect(await sweepStaleSignatures()).toBe(1);

    expect(await sigExists(old)).toBe(false);
    expect(await sigExists(fresh)).toBe(true);
  });

  it('is a no-op when SIG_MAX_AGE_DAYS is 0', async () => {
    state.sigMaxAgeDays = 0;
    const mapId = await seedMap(ownerId);
    const sys = await seedSystem(mapId, 'A');
    const ancient = await seedSig(sys, 'ABC-123', 200);

    expect(await sweepStaleSignatures()).toBe(0);
    expect(await sigExists(ancient)).toBe(true);
  });

  it('unlinks a connection that pointed at the removed sig instead of failing', async () => {
    const mapId = await seedMap(ownerId);
    const a = await seedSystem(mapId, 'A');
    const b = await seedSystem(mapId, 'B');
    const sig = await seedSig(a, 'ABC-123', 9, 'wormhole');
    const connId = crypto.randomUUID();
    await db.query(
      `INSERT INTO map_connections (id, map_id, source_id, target_id, connection_type, wh_type, source_signature_id)
       VALUES ($1, $2, $3, $4, 'standard', 'D382', $5)`,
      [connId, mapId, a, b, sig]);

    expect(await sweepStaleSignatures()).toBe(1);

    expect(await sigExists(sig)).toBe(false);
    const { rows } = await db.query<{ source_signature_id: string | null }>(
      `SELECT source_signature_id FROM map_connections WHERE id = $1`, [connId]);
    expect(rows).toHaveLength(1);                       // the line itself survives
    expect(rows[0].source_signature_id).toBeNull();     // FK is ON DELETE SET NULL
  });
});
