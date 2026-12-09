// ─── modules/credits/credit.service.ts — Atomic credit operations ─────────────
//
// Fixes applied:
//   CREDIT-C-01: reserveCredits now writes a CreditReservationDoc — the server
//                stores the exact cost and pool. Refunds require the reservationId
//                and look up the amount — clients cannot inflate the refund.
//   CREDIT-M-02: refundCredits now uses findOneAndUpdate + checks matchedCount
//   CREDIT-H-01: logUsage now records pool + reservationId for ledger integrity
//   CREDIT-M-01: addTopUpCredits enforces a MAX_TOPUP_CREDITS ceiling (10,000)

import { getUsersCollection, getUsageLogsCollection, getCreditReservationsCollection } from '../../config/database';
import { CreditReservationResult } from './credit.types';
import { logger } from '../../utils/logger';
import crypto from 'crypto';

// Fix CREDIT-M-01: cap topup_credits at 10,000 to prevent overflow and unexpected platform cost
const MAX_TOPUP_CREDITS = 10_000;

// Reservation TTL — 10 minutes from creation (MongoDB TTL index uses expiresAt field)
const RESERVATION_TTL_MS = 10 * 60 * 1000;
// Deferred Hold TTL — 5 minutes (covers generation + Figma placement)
const HOLD_TTL_MS = 5 * 60 * 1000;

export interface CreditServiceDeps {
  getUsersCollection: typeof getUsersCollection;
  getCreditReservationsCollection: typeof getCreditReservationsCollection;
  getUsageLogsCollection: typeof getUsageLogsCollection;
}

const DEFAULT_CREDIT_DEPS: CreditServiceDeps = {
  getUsersCollection,
  getCreditReservationsCollection,
  getUsageLogsCollection,
};

export interface HoldOptions {
  action?: string;
  promptSnippet?: string;
  layoutCount?: 1 | 3;
}

export interface ConfirmResult {
  ok: boolean;
  alreadySettled?: boolean;
  costDeducted: number;
  pool: 'plan' | 'topup';
  creditsLeft: number;
  topup_creditsLeft: number;
}

export interface ReleaseResult {
  ok: boolean;
  released: boolean;
  refunded: boolean;
  creditsLeft: number;
  topup_creditsLeft: number;
}

async function deductCreditsFromUser(
  figmaUserId: string,
  cost: number,
  deps: CreditServiceDeps = DEFAULT_CREDIT_DEPS
): Promise<{
  success: boolean;
  pool: 'plan' | 'topup';
  planDeducted: number;
  topupDeducted: number;
  creditsLeft: number;
  topup_creditsLeft: number;
}> {
  const users = await deps.getUsersCollection();

  // Attempt 1: deduct wholly from plan pool
  const deductPlan = await users.findOneAndUpdate(
    { figmaUserId, credits: { $gte: cost } },
    { $inc: { credits: -cost } },
    { returnDocument: 'after' }
  );
  if (deductPlan) {
    return {
      success: true,
      pool: 'plan',
      planDeducted: cost,
      topupDeducted: 0,
      creditsLeft: deductPlan.credits,
      topup_creditsLeft: deductPlan.topup_credits,
    };
  }

  // Attempt 2: drain remaining plan credits first + remainder from topup (e.g. 1 plan + 1 topup = 2)
  const user = await users.findOne({ figmaUserId });
  if (user && user.credits > 0 && user.credits + user.topup_credits >= cost) {
    const planPart = user.credits;
    const topupPart = cost - planPart;
    const splitUpdated = await users.findOneAndUpdate(
      { figmaUserId, credits: planPart, topup_credits: { $gte: topupPart } },
      { $inc: { credits: -planPart, topup_credits: -topupPart } },
      { returnDocument: 'after' }
    );
    if (splitUpdated) {
      return {
        success: true,
        pool: 'topup',
        planDeducted: planPart,
        topupDeducted: topupPart,
        creditsLeft: splitUpdated.credits,
        topup_creditsLeft: splitUpdated.topup_credits,
      };
    }
  }

  // Attempt 3: deduct wholly from topup pool when plan credits are 0
  const deductTopup = await users.findOneAndUpdate(
    { figmaUserId, topup_credits: { $gte: cost } },
    { $inc: { topup_credits: -cost } },
    { returnDocument: 'after' }
  );
  if (deductTopup) {
    return {
      success: true,
      pool: 'topup',
      planDeducted: 0,
      topupDeducted: cost,
      creditsLeft: deductTopup.credits,
      topup_creditsLeft: deductTopup.topup_credits,
    };
  }

  return {
    success: false,
    pool: 'plan',
    planDeducted: 0,
    topupDeducted: 0,
    creditsLeft: user?.credits ?? 0,
    topup_creditsLeft: user?.topup_credits ?? 0,
  };
}

// ─── holdCredits — Deferred deduction hold (does NOT deduct balance yet) ──────

export async function holdCredits(
  figmaUserId: string,
  cost: number = 1,
  options: HoldOptions = {},
  deps: CreditServiceDeps = DEFAULT_CREDIT_DEPS
): Promise<CreditReservationResult> {
  const users = await deps.getUsersCollection();
  const reservations = await deps.getCreditReservationsCollection();

  const user = await users.findOne({ figmaUserId });
  if (!user) {
    return { success: false, held: true, creditsLeft: 0, topup_creditsLeft: 0, pool: 'deferred', reservationId: '' };
  }

  const now = new Date();
  const activeHolds = await reservations
    .find({ figmaUserId, status: 'held', expiresAt: { $gt: now } })
    .toArray();
  const heldTotal = activeHolds.reduce((sum, h) => sum + (h.cost || 0), 0);
  const available = (user.credits || 0) + (user.topup_credits || 0) - heldTotal;

  if (available < cost) {
    return {
      success: false,
      held: true,
      creditsLeft: user.credits,
      topup_creditsLeft: user.topup_credits,
      pool: 'deferred',
      reservationId: '',
    };
  }

  const reservationId = crypto.randomUUID();
  await reservations.insertOne({
    reservationId,
    figmaUserId,
    cost,
    pool: 'deferred',
    status: 'held',
    action: options.action || 'generate_wireframe',
    promptSnippet: options.promptSnippet?.slice(0, 80),
    layoutCount: options.layoutCount || 1,
    variantsUsed: [],
    reservedAt: now,
    expiresAt: new Date(now.getTime() + HOLD_TTL_MS),
  });

  return {
    success: true,
    held: true,
    creditsLeft: user.credits,
    topup_creditsLeft: user.topup_credits,
    pool: 'deferred',
    reservationId,
  };
}

// ─── claimBatchVariantHold — Authorizes B/C variants on an active 3-layout hold ─

export async function claimBatchVariantHold(
  figmaUserId: string,
  parentReservationId: string,
  variant: 'B' | 'C',
  deps: CreditServiceDeps = DEFAULT_CREDIT_DEPS
): Promise<boolean> {
  const reservations = await deps.getCreditReservationsCollection();
  const now = new Date();
  const claimed = await reservations.findOneAndUpdate(
    {
      reservationId: parentReservationId,
      figmaUserId,
      status: 'held',
      layoutCount: 3,
      expiresAt: { $gt: now },
      variantsUsed: { $ne: variant },
    },
    { $addToSet: { variantsUsed: variant } },
    { returnDocument: 'after' }
  );
  return Boolean(claimed);
}

// ─── confirmHeldCredits — Deducts held credits ONLY after canvas placement ─────

export async function confirmHeldCredits(
  figmaUserId: string,
  reservationId: string,
  deps: CreditServiceDeps = DEFAULT_CREDIT_DEPS
): Promise<ConfirmResult> {
  const users = await deps.getUsersCollection();
  const reservations = await deps.getCreditReservationsCollection();

  const existing = await reservations.findOne({ reservationId, figmaUserId });
  if (!existing) {
    const user = await users.findOne({ figmaUserId });
    return {
      ok: false,
      costDeducted: 0,
      pool: 'plan',
      creditsLeft: user?.credits ?? 0,
      topup_creditsLeft: user?.topup_credits ?? 0,
    };
  }

  if (existing.status === 'settled') {
    const user = await users.findOne({ figmaUserId });
    return {
      ok: true,
      alreadySettled: true,
      costDeducted: 0,
      pool: existing.pool === 'topup' ? 'topup' : 'plan',
      creditsLeft: user?.credits ?? 0,
      topup_creditsLeft: user?.topup_credits ?? 0,
    };
  }

  // Legacy 'pending' reservations already deducted upfront — settle cleanly
  if (existing.status === 'pending') {
    await reservations.updateOne({ reservationId, status: 'pending' }, { $set: { status: 'settled' } });
    const user = await users.findOne({ figmaUserId });
    return {
      ok: true,
      costDeducted: existing.cost,
      pool: existing.pool === 'topup' ? 'topup' : 'plan',
      creditsLeft: user?.credits ?? 0,
      topup_creditsLeft: user?.topup_credits ?? 0,
    };
  }

  // Atomically lock 'held' -> 'settling' to prevent double-charge on concurrent confirm calls
  const locked = await reservations.findOneAndUpdate(
    { reservationId, figmaUserId, status: 'held' },
    { $set: { status: 'settling' } },
    { returnDocument: 'after' }
  );

  if (!locked) {
    const user = await users.findOne({ figmaUserId });
    return {
      ok: false,
      costDeducted: 0,
      pool: 'plan',
      creditsLeft: user?.credits ?? 0,
      topup_creditsLeft: user?.topup_credits ?? 0,
    };
  }

  const deduction = await deductCreditsFromUser(figmaUserId, locked.cost, deps);
  if (!deduction.success) {
    await reservations.updateOne({ reservationId }, { $set: { status: 'released' } });
    return {
      ok: false,
      costDeducted: 0,
      pool: 'plan',
      creditsLeft: deduction.creditsLeft,
      topup_creditsLeft: deduction.topup_creditsLeft,
    };
  }

  await reservations.updateOne(
    { reservationId },
    {
      $set: {
        status: 'settled',
        pool: deduction.pool,
        planDeducted: deduction.planDeducted,
        topupDeducted: deduction.topupDeducted,
      },
    }
  );

  logUsage(
    figmaUserId,
    locked.action || 'generate_wireframe',
    locked.cost,
    deduction.pool,
    reservationId,
    locked.promptSnippet,
    deps
  ).catch((err) => logger.warn('[credit.service] logUsage error:', err));

  return {
    ok: true,
    costDeducted: locked.cost,
    pool: deduction.pool,
    creditsLeft: deduction.creditsLeft,
    topup_creditsLeft: deduction.topup_creditsLeft,
  };
}

// ─── releaseHeldCredits — Releases hold (0 charge) or refunds if settled ───────

export async function releaseHeldCredits(
  figmaUserId: string,
  reservationId: string,
  deps: CreditServiceDeps = DEFAULT_CREDIT_DEPS
): Promise<ReleaseResult> {
  const users = await deps.getUsersCollection();
  const reservations = await deps.getCreditReservationsCollection();

  const released = await reservations.findOneAndUpdate(
    { reservationId, figmaUserId, status: 'held' },
    { $set: { status: 'released' } },
    { returnDocument: 'after' }
  );

  if (released) {
    const user = await users.findOne({ figmaUserId });
    return {
      ok: true,
      released: true,
      refunded: false,
      creditsLeft: user?.credits ?? 0,
      topup_creditsLeft: user?.topup_credits ?? 0,
    };
  }

  const existing = await reservations.findOne({ reservationId, figmaUserId });
  if (existing && (existing.status === 'pending' || existing.status === 'settled')) {
    await refundCredits(figmaUserId, reservationId, existing.status === 'settled', deps);
    const user = await users.findOne({ figmaUserId });
    return {
      ok: true,
      released: false,
      refunded: true,
      creditsLeft: user?.credits ?? 0,
      topup_creditsLeft: user?.topup_credits ?? 0,
    };
  }

  const user = await users.findOne({ figmaUserId });
  return {
    ok: true,
    released: false,
    refunded: false,
    creditsLeft: user?.credits ?? 0,
    topup_creditsLeft: user?.topup_credits ?? 0,
  };
}

// ─── reserveCredits — Atomic immediate credit deduction (legacy/direct) ───────

export async function reserveCredits(
  figmaUserId: string,
  cost: number = 1
): Promise<CreditReservationResult> {
  const reservations = await getCreditReservationsCollection();
  const deduction = await deductCreditsFromUser(figmaUserId, cost);
  if (!deduction.success) {
    return { success: false, creditsLeft: 0, topup_creditsLeft: 0, pool: 'plan', reservationId: '' };
  }

  const reservationId = crypto.randomUUID();
  const now = new Date();
  await reservations.insertOne({
    reservationId,
    figmaUserId,
    cost,
    pool: deduction.pool,
    status: 'pending',
    planDeducted: deduction.planDeducted,
    topupDeducted: deduction.topupDeducted,
    reservedAt: now,
    expiresAt: new Date(now.getTime() + RESERVATION_TTL_MS),
  });

  return {
    success: true,
    creditsLeft: deduction.creditsLeft,
    topup_creditsLeft: deduction.topup_creditsLeft,
    pool: deduction.pool,
    reservationId,
  };
}

// ─── refundCredits — Fix CREDIT-C-01: refund amount comes from the reservation ──
//
// The client provides only the reservationId. The server looks up the exact cost
// and pool from the reservation document. Clients cannot inflate the refund.

export async function refundCredits(
  figmaUserId: string,
  reservationId: string,
  allowSettled: boolean = false,
  deps: CreditServiceDeps = DEFAULT_CREDIT_DEPS
): Promise<void> {
  const users        = await deps.getUsersCollection();
  const reservations = await deps.getCreditReservationsCollection();

  // If held, release without touching user credits
  const held = await reservations.findOneAndUpdate(
    { reservationId, figmaUserId, status: 'held' },
    { $set: { status: 'released' } },
    { returnDocument: 'after' }
  );
  if (held) {
    logger.info(`[credit.service] Released held reservation ${reservationId} for ${figmaUserId}`);
    return;
  }

  const allowedStatuses = allowSettled ? ['pending', 'settled'] : ['pending'];
  const reservation = await reservations.findOneAndUpdate(
    { reservationId, figmaUserId, status: { $in: allowedStatuses as any } },
    { $set: { status: 'refunded' } },
    { returnDocument: 'before' }
  );

  if (!reservation) {
    logger.warn(`[credit.service] refundCredits: reservation ${reservationId} not found or already processed for user ${figmaUserId}`);
    return;
  }

  const incUpdate: Record<string, number> = {};
  if (typeof reservation.planDeducted === 'number' || typeof reservation.topupDeducted === 'number') {
    if (reservation.planDeducted) incUpdate.credits = reservation.planDeducted;
    if (reservation.topupDeducted) incUpdate.topup_credits = reservation.topupDeducted;
  } else {
    const field = reservation.pool === 'topup' ? 'topup_credits' : 'credits';
    incUpdate[field] = reservation.cost;
  }

  if (Object.keys(incUpdate).length > 0) {
    const updated = await users.findOneAndUpdate(
      { figmaUserId },
      { $inc: incUpdate },
      { returnDocument: 'after' }
    );
    if (!updated) {
      logger.error(`[credit.service] refundCredits: user ${figmaUserId} not found during refund of reservation ${reservationId}`);
      return;
    }
  }

  logger.info(`[credit.service] Refunded ${reservation.cost} credits (${reservation.pool} pool) to ${figmaUserId} via reservation ${reservationId}`);
}

// ─── settleReservation — called after successful generation ────────────────────
// Marks the reservation as settled so it can't be refunded after the fact.

export async function settleReservation(reservationId: string): Promise<void> {
  const reservations = await getCreditReservationsCollection();
  await reservations.updateOne({ reservationId }, { $set: { status: 'settled' } });
}

// ─── addTopUpCredits — called by webhook on topup payment.succeeded ───────────

export async function addTopUpCredits(
  figmaUserId: string,
  creditsToAdd: number
): Promise<{ topup_credits: number }> {
  const users = await getUsersCollection();

  const incAmount = Math.max(0, creditsToAdd);

  // Atomic increment with ceiling clamp & clear previous failure
  let updated = await users.findOneAndUpdate(
    { figmaUserId },
    {
      $inc: { topup_credits: incAmount },
      $unset: { last_payment_attempt: '' },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    logger.error(`[credit.service] addTopUpCredits: User '${figmaUserId}' not found`);
    throw new Error(`addTopUpCredits: user '${figmaUserId}' not found — cannot add credits`);
  }

  if (updated.topup_credits > MAX_TOPUP_CREDITS) {
    logger.warn(`[credit.service] addTopUpCredits: clamping topup_credits at ${MAX_TOPUP_CREDITS} for ${figmaUserId}`);
    const clamped = await users.findOneAndUpdate(
      { figmaUserId },
      { $set: { topup_credits: MAX_TOPUP_CREDITS } },
      { returnDocument: 'after' }
    );
    if (clamped) updated = clamped;
  }

  return { topup_credits: updated.topup_credits };
}

// ─── logUsage — write to usage_logs collection ───────────────────────────────
// Fix CREDIT-H-01: Now records pool + reservationId for full ledger traceability.

export async function logUsage(
  figmaUserId:   string,
  action:        string,
  creditsUsed:   number,
  pool:          'plan' | 'topup',
  reservationId: string,
  promptSnippet?: string,
  deps: CreditServiceDeps = DEFAULT_CREDIT_DEPS
): Promise<void> {
  try {
    const logs = await deps.getUsageLogsCollection();
    await logs.insertOne({
      figmaUserId,
      action,
      creditsUsed,
      pool,
      reservationId,
      promptSnippet: promptSnippet?.slice(0, 80),
      timestamp:     new Date(),
    });
  } catch (err) {
    logger.warn('[credit.service] logUsage failed:', err);
  }
}
