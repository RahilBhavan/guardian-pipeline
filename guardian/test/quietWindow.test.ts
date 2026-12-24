import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PublicClient } from 'viem';
import { isQuietWindow } from '../src/fetcher.js';
import type { VaultState } from '../src/types.js';

const VAULT = '0x00000000000000000000000000000000000000ab';
const prior = { blockNumber: 100n, blockTimestamp: 1_000, lastAccrualTime: 900n } as VaultState;

/** State as seen at the prior block (100) and at the window end. */
function chain(end: { lastAccrualTime: bigint; totalCollateral: bigint }): PublicClient {
  return {
    readContract: async ({ functionName, blockNumber }: { functionName: keyof typeof end; blockNumber: bigint }) =>
      blockNumber === 100n ? { lastAccrualTime: 900n, totalCollateral: 50n }[functionName] : end[functionName],
  } as unknown as PublicClient;
}

test('unchanged accrual time and collateral: quiet, scan skipped', async () => {
  assert.equal(await isQuietWindow(chain({ lastAccrualTime: 900n, totalCollateral: 50n }), VAULT, prior, 200n), true);
});

test('any accruing call (deposit, borrow, liquidate) forces the scan', async () => {
  assert.equal(await isQuietWindow(chain({ lastAccrualTime: 1_001n, totalCollateral: 50n }), VAULT, prior, 200n), false);
});

test('depositCollateral does not accrue, so a collateral change alone forces the scan', async () => {
  assert.equal(await isQuietWindow(chain({ lastAccrualTime: 900n, totalCollateral: 51n }), VAULT, prior, 200n), false);
});

test('no checkpoint, or an accrual in the checkpoint block second, forces the scan', async () => {
  const still = chain({ lastAccrualTime: 1_000n, totalCollateral: 50n });
  assert.equal(await isQuietWindow(still, VAULT, null, 200n), false);
  assert.equal(await isQuietWindow(still, VAULT, { ...prior, lastAccrualTime: 1_000n }, 200n), false);
});
