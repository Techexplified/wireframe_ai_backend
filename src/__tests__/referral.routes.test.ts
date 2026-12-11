// ─── __tests__/referral.routes.test.ts ───────────────────────────────────────
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getOrCreateReferralCode,
  claimReferralCode,
  normalizeReferralCode,
  ReferralServiceDeps,
} from '../modules/referrals/referral.service';
import {
  getReferralCodeHandler,
  claimReferralCodeHandler,
} from '../modules/referrals/referral.controller';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/errors';

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(cond)) {
      if (!cond.some(sub => matchesFilter(doc, sub))) return false;
      continue;
    }
    const val = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$exists' in cond) {
        const exists = k in doc && doc[k] !== undefined;
        if (Boolean(cond.$exists) !== exists) return false;
      }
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
}

function createInMemoryDeps(initialUsers: Record<string, any>[]): {
  deps: ReferralServiceDeps;
  usersStore: Record<string, any>[];
  usageLogsStore: Record<string, any>[];
} {
  const usersStore = initialUsers.map(u => ({ ...u }));
  const usageLogsStore: Record<string, any>[] = [];

  const usersCol = {
    findOne: async (filter: Record<string, any>) => usersStore.find(u => matchesFilter(u, filter)) || null,
    findOneAndUpdate: async (
      filter: Record<string, any>,
      update: Record<string, any>,
      opts?: { returnDocument?: 'before' | 'after' }
    ) => {
      const target = usersStore.find(u => matchesFilter(u, filter));
      if (!target) return null;
      const before = { ...target };
      applyUpdate(target, update);
      return opts?.returnDocument === 'before' ? before : { ...target };
    },
  };

  const logsCol = {
    insertOne: async (doc: Record<string, any>) => {
      usageLogsStore.push({ ...doc });
      return { insertedId: 'log_' + usageLogsStore.length };
    },
  };

  const deps: ReferralServiceDeps = {
    getUsersCollection: async () => usersCol as any,
    getUsageLogsCollection: async () => logsCol as any,
  };

  return { deps, usersStore, usageLogsStore };
}

function createMockResponse() {
  let statusCode = 200;
  let body: any = null;
  const res: any = {
    status(code: number) { statusCode = code; return res; },
    json(data: any) { body = data; return res; },
  };
  return { res, getStatusCode: () => statusCode, getBody: () => body };
}

describe('Referral System (referral.service.ts & referral.controller.ts)', () => {
  it('normalizeReferralCode formats prefixed and bare alphanumeric codes consistently', () => {
    assert.strictEqual(normalizeReferralCode(' wf-ab12cd '), 'WF-AB12CD');
    assert.strictEqual(normalizeReferralCode('ab12cd'), 'WF-AB12CD');
    assert.strictEqual(normalizeReferralCode('   '), '');
  });

  it('getOrCreateReferralCode assigns a persistent WF-XXXXXX code and reuses it', async () => {
    const { deps } = createInMemoryDeps([
      { figmaUserId: 'usr_a', plan: 'free', credits: 3, topup_credits: 0 },
    ]);
    deps.generateCode = () => 'WF-K9M2P4';

    const first = await getOrCreateReferralCode('usr_a', deps);
    assert.strictEqual(first.referral_code, 'WF-K9M2P4');
    assert.strictEqual(first.referral_count, 0);
    assert.strictEqual(first.reward_credits, 1);

    deps.generateCode = () => 'WF-SHOULDNOT';
    const second = await getOrCreateReferralCode('usr_a', deps);
    assert.strictEqual(second.referral_code, 'WF-K9M2P4');
  });

  it('claimReferralCode rewards both claimer and referrer into topup_credits and blocks duplicate/self claims', async () => {
    const { deps, usersStore, usageLogsStore } = createInMemoryDeps([
      { figmaUserId: 'usr_ref', plan: 'free', credits: 3, topup_credits: 0, referral_code: 'WF-TEAM99', referral_count: 0 },
      { figmaUserId: 'usr_new', plan: 'free', credits: 3, topup_credits: 0, referred_by: null },
    ]);

    const res = await claimReferralCode('usr_new', 'team99', deps);
    assert.strictEqual(res.claimed, true);
    assert.strictEqual(res.reward_credits, 1);
    assert.strictEqual(res.topup_credits_left, 1);
    assert.strictEqual(res.total_credits, 4);
    assert.strictEqual(res.referrer_credited, true);

    const refUser = usersStore.find(u => u.figmaUserId === 'usr_ref')!;
    const newUser = usersStore.find(u => u.figmaUserId === 'usr_new')!;
    assert.strictEqual(refUser.topup_credits, 1);
    assert.strictEqual(refUser.referral_count, 1);
    assert.strictEqual(newUser.referred_by, 'usr_ref');
    assert.strictEqual(usageLogsStore.length, 2);

    // Duplicate claim blocked
    await assert.rejects(
      () => claimReferralCode('usr_new', 'WF-TEAM99', deps),
      (err: any) => err instanceof ConflictError && err.errorCode === 'referral_already_claimed'
    );

    // Self-referral blocked
    await assert.rejects(
      () => claimReferralCode('usr_ref', 'WF-TEAM99', deps),
      (err: any) => err instanceof BadRequestError && err.errorCode === 'self_referral'
    );

    // Invalid code blocked
    await assert.rejects(
      () => claimReferralCode('usr_ref', 'WF-NOPE11', deps),
      (err: any) => err instanceof NotFoundError && err.errorCode === 'invalid_referral_code'
    );
  });

  it('controller handlers validate inputs and return standardized responses', async () => {
    const { deps } = createInMemoryDeps([
      { figmaUserId: 'usr_1', plan: 'free', credits: 3, topup_credits: 0, referral_code: 'WF-CTRL01' },
      { figmaUserId: 'usr_2', plan: 'free', credits: 3, topup_credits: 0 },
    ]);

    const { res: resGet, getBody: getBodyGet } = createMockResponse();
    await getReferralCodeHandler({ figmaUserId: 'usr_1' } as any, resGet, deps);
    assert.strictEqual(getBodyGet().referral_code, 'WF-CTRL01');

    const { res: resBad } = createMockResponse();
    await assert.rejects(
      () => claimReferralCodeHandler({ figmaUserId: 'usr_2', body: {} } as any, resBad, deps),
      (err: any) => err instanceof BadRequestError && err.errorCode === 'invalid_referral_code'
    );

    const { res: resClaim, getBody: getBodyClaim } = createMockResponse();
    await claimReferralCodeHandler({ figmaUserId: 'usr_2', body: { code: 'WF-CTRL01' } } as any, resClaim, deps);
    assert.strictEqual(getBodyClaim().claimed, true);
    assert.strictEqual(getBodyClaim().total_credits, 4);
  });
});
