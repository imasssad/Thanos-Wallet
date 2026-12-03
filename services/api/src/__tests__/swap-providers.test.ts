import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';

// lib/db.ts and lib/jwt.ts read these at module load, and static imports are
// hoisted — so this has to hoist too (same pattern as auth.test.ts).
vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://test:test@localhost:5432/test';
  process.env.JWT_SECRET   = process.env.JWT_SECRET   ?? 'test_jwt_secret_at_least_32_chars_long_x';
  process.env.NODE_ENV     = 'test';
  process.env.REDIS_URL    = process.env.REDIS_URL    ?? 'redis://localhost:6379';
});

import { createApp } from '../app.js';

/** The flag the four clients read. Ignite must be off unless a deployment
 *  explicitly turns it on — an unset or unreadable value is not consent. */
describe('GET /swap-providers', () => {
  const saved = { ...process.env };
  beforeEach(() => { delete process.env.SWAP_PROVIDER_IGNITE; delete process.env.SWAP_PROVIDER_MULTX; });
  afterEach(() => { process.env = { ...saved }; });

  it('defaults Ignite off and MultX on', async () => {
    const res = await request(createApp()).get('/swap-providers');
    expect(res.status).toBe(200);
    expect(res.body.providers).toEqual({ multx: true, ignite: false });
  });

  it('turns Ignite on only for an explicit affirmative', async () => {
    for (const on of ['on', 'true', '1', 'YES']) {
      process.env.SWAP_PROVIDER_IGNITE = on;
      const res = await request(createApp()).get('/swap-providers');
      expect(res.body.providers.ignite).toBe(true);
    }
    for (const off of ['off', 'false', '0', 'no', 'maybe', '']) {
      process.env.SWAP_PROVIDER_IGNITE = off;
      const res = await request(createApp()).get('/swap-providers');
      expect(res.body.providers.ignite).toBe(false);
    }
  });

  it('can switch MultX off without touching Ignite', async () => {
    process.env.SWAP_PROVIDER_MULTX = 'off';
    const res = await request(createApp()).get('/swap-providers');
    expect(res.body.providers).toEqual({ multx: false, ignite: false });
  });
});
