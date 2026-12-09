// ─── __tests__/credit.hold.test.ts ────────────────────────────────────────────
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  holdCredits,
  claimBatchVariantHold,
  confirmHeldCredits,
  releaseHeldCredits,
  CreditServiceDeps,
} from '../modules/credits/credit.service';

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
  for (const [k, cond] of Object.entries(filter)) {
    const val = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$gte' in cond && !(Number(val) >= Number(cond.$gte))) return false;
      if ('$gt' in cond) {
        const cmpA = val instanceof Date ? val.getTime() : Number(val);
        const cmpB = cond.$gt instanceof Date ? cond.$gt.getTime() : Number(cond.$gt);
        if (!(cmpA > cmpB)) return false;
      }
      if ('$ne' in cond) {
        if (Array.isArray(val) ? val.includes(cond.$ne) : val === cond.$ne) return false;
      }
      if ('$in' in cond && (!Array.isArray(cond.$in) || !cond.$in.includes(val))) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc: Record<string, any>, update: Record<string, any>): void {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) doc[k] = v;
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + Number(v);
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      if (!doc[k].includes(v)) doc[k].push(v);
    }
  }
}

function createInMemoryDeps(initialUser: Record<string, any>): {
  deps: CreditServiceDeps;
  usersStore: Record<string, any>[];
  reservationsStore: Record<string, any>[];
  usageLogsStore: Record<string, any>[];
} {
  const usersStore = [{ ...initialUser }];
  const reservationsStore: Record<string, any>[] = [];
  const usageLogsStore: Record<string, any>[] = [];

  const makeCollection = (store: Record<string, any>[]) => ({
    findOne: async (filter: Record<string, any>) => store.find(d => matchesFilter(d, filter)) || null,
    find: (filter: Record<string, any>) => ({
      toArray: async () => store.filter(d => matchesFilter(d, filter)),
    }),
    insertOne: async (doc: Record<string, any>) => {
      store.push({ ...doc });
      return { insertedId: doc.reservationId || 'id_1' };
    },
    updateOne: async (filter: Record<string, any>, update: Record<string, any>) => {
      const target = store.find(d => matchesFilter(d, filter));
      if (!target) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(target, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findOneAndUpdate: async (
      filter: Record<string, any>,
      update: Record<string, any>,
      opts?: { returnDocument?: 'before' | 'after' }
    ) => {
      const target = store.find(d => matchesFilter(d, filter));
      if (!target) return null;
      const snapshot = { ...target };
      applyUpdate(target, update);
      return opts?.returnDocument === 'before' ? snapshot : { ...target };
    },
  });

  const deps: CreditServiceDeps = {
    getUsersCollection: async () => makeCollection(usersStore) as any,
    getCreditReservationsCollection: async () => makeCollection(reservationsStore) as any,
    getUsageLogsCollection: async () => makeCollection(usageLogsStore) as any,
  };

  return { deps, usersStore, reservationsStore, usageLogsStore };
}

describe('Deferred Credit Settlement (credit.service.ts)', () => {
  it('holdCredits places a hold without deducting user credits and prevents concurrent overspend', async () => {
    const { deps, usersStore, reservationsStore } = createInMemoryDeps({
      figmaUserId: 'usr_1',
      credits: 2,
      topup_credits: 0,
    });

    const hold1 = await holdCredits('usr_1', 2, { action: 'generate_wireframe', layoutCount: 1 }, deps);
    assert.strictEqual(hold1.success, true);
    assert.ok(hold1.reservationId);
    assert.strictEqual(usersStore[0].credits, 2);
    assert.strictEqual(reservationsStore[0].status, 'held');

    // Second concurrent hold cannot overspend remaining available balance (2 - 2 = 0)
    const hold2 = await holdCredits('usr_1', 1, { action: 'generate_wireframe' }, deps);
    assert.strictEqual(hold2.success, false);
  });

  it('claimBatchVariantHold authorizes sibling variants B and C once per 3-layout batch', async () => {
    const { deps } = createInMemoryDeps({ figmaUserId: 'usr_pro', credits: 100, topup_credits: 0 });
    const hold = await holdCredits('usr_pro', 1, { layoutCount: 3 }, deps);
    assert.strictEqual(hold.success, true);

    assert.strictEqual(await claimBatchVariantHold('usr_pro', hold.reservationId, 'B', deps), true);
    assert.strictEqual(await claimBatchVariantHold('usr_pro', hold.reservationId, 'B', deps), false);
    assert.strictEqual(await claimBatchVariantHold('usr_pro', hold.reservationId, 'C', deps), true);
    assert.strictEqual(await claimBatchVariantHold('wrong_user', hold.reservationId, 'C', deps), false);
  });

  it('confirmHeldCredits deducts plan+topup split pool atomically and stays idempotent', async () => {
    const { deps, usersStore, reservationsStore } = createInMemoryDeps({
      figmaUserId: 'usr_split',
      credits: 1,
      topup_credits: 5,
    });

    const hold = await holdCredits('usr_split', 2, { action: 'generate_wireframe' }, deps);
    assert.strictEqual(hold.success, true);

    const confirm1 = await confirmHeldCredits('usr_split', hold.reservationId, deps);
    assert.strictEqual(confirm1.ok, true);
    assert.strictEqual(confirm1.costDeducted, 2);
    assert.strictEqual(confirm1.creditsLeft, 0);
    assert.strictEqual(confirm1.topup_creditsLeft, 4);
    assert.strictEqual(usersStore[0].credits, 0);
    assert.strictEqual(usersStore[0].topup_credits, 4);
    assert.strictEqual(reservationsStore[0].status, 'settled');

    // Repeating confirm is idempotent with 0 extra deduction
    const confirm2 = await confirmHeldCredits('usr_split', hold.reservationId, deps);
    assert.strictEqual(confirm2.ok, true);
    assert.strictEqual(confirm2.alreadySettled, true);
    assert.strictEqual(usersStore[0].topup_credits, 4);
  });

  it('releaseHeldCredits frees unconfirmed holds at 0 charge and refunds settled holds across pools', async () => {
    const { deps, usersStore } = createInMemoryDeps({
      figmaUserId: 'usr_rel',
      credits: 1,
      topup_credits: 3,
    });

    const hold1 = await holdCredits('usr_rel', 2, {}, deps);
    const rel1 = await releaseHeldCredits('usr_rel', hold1.reservationId, deps);
    assert.strictEqual(rel1.released, true);
    assert.strictEqual(rel1.refunded, false);
    assert.strictEqual(usersStore[0].credits, 1);
    assert.strictEqual(usersStore[0].topup_credits, 3);

    const hold2 = await holdCredits('usr_rel', 2, {}, deps);
    const conf = await confirmHeldCredits('usr_rel', hold2.reservationId, deps);
    assert.strictEqual(conf.ok, true);
    assert.strictEqual(usersStore[0].credits, 0);
    assert.strictEqual(usersStore[0].topup_credits, 2);

    const relSettled = await releaseHeldCredits('usr_rel', hold2.reservationId, deps);
    assert.strictEqual(relSettled.refunded, true);
    assert.strictEqual(usersStore[0].credits, 1);
    assert.strictEqual(usersStore[0].topup_credits, 3);
  });

  it('confirmHeldCredits deducts wholly from topup pool when monthly plan credits are 0', async () => {
    const { deps, usersStore } = createInMemoryDeps({
      figmaUserId: 'usr_topup_only',
      credits: 0,
      topup_credits: 5,
    });

    const hold = await holdCredits('usr_topup_only', 2, {}, deps);
    const conf = await confirmHeldCredits('usr_topup_only', hold.reservationId, deps);
    assert.strictEqual(conf.ok, true);
    assert.strictEqual(conf.pool, 'topup');
    assert.strictEqual(usersStore[0].credits, 0);
    assert.strictEqual(usersStore[0].topup_credits, 3);
  });
});
