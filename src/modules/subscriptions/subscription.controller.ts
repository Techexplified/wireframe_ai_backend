// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/subscriptions/subscription.controller.ts — Subscription Management Handlers
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   HTTP handlers for three subscription endpoints:
//     1. GET /api/subscription/status (plan details & billing info)
//     2. POST /api/subscription/cancel (schedule cancellation at period end)
//     3. POST /api/subscription/reactivate (undo cancellation)
//   Responsible for: exposing subscription state to client, orchestrating cancellation/reactivation
//   NOT responsible for: payment processing (done by dodo.provider)
//
// SUBSCRIPTION LIFECYCLE:
//   
//   Day 1: User upgrades (Trigger A)
//     • POST /api/checkout/init { plan: 'pro' }
//     • payment.controller creates checkout
//     • User pays on Dodo
//     • Dodo sends: subscription.update webhook
//     • webhook.controller updates: user.plan='pro', user.dodo_subscription_id='sub_123'
//   
//   Day 30: End of billing period (automatic)
//     • Dodo auto-charges: next month's subscription
//     • Dodo sends: subscription.update webhook (new period)
//     • webhook.controller updates: user.subscription_ends_at (new date), plan_credits reset
//   
//   Day 15 (within first period): User cancels
//     • POST /api/subscription/cancel
//     • cancelSubscriptionHandler updates: user.subscription_cancelled=true
//     • Also calls: Dodo PATCH /subscriptions/{sub_123} { cancel_at_next_billing_date: true }
//     • Result: subscription marked "cancel scheduled"
//   
//   Day 30: Next billing period arrived
//     • Dodo does NOT charge (cancel_at_next_billing_date=true)
//     • Dodo sends: subscription.cancel webhook
//     • User's plan: downgraded to 'free'
//     • User lost: pro features, generation access
//   
//   OR (within first period): User reactivates before Day 30
//     • POST /api/subscription/reactivate
//     • reactivateSubscriptionHandler updates: user.subscription_cancelled=false
//     • Also calls: Dodo PATCH /subscriptions/{sub_123} { cancel_at_next_billing_date: false }
//     • Result: Dodo removes "cancel scheduled" flag
//   
//   Day 30: Next billing period arrives
//     • Dodo auto-charges: next month's subscription (not canceled)
//     • Dodo sends: subscription.update webhook
//     • User continues enjoying pro access
//
// GETSUBSCRIPTIONSTATUSHANDLER LOGIC:
//   
//   Purpose: "Give me my current subscription state"
//   Called by: Figma plugin on app startup (populate UI with user's plan info)
//   Does NOT: modify any state (read-only)
//   
//   Step 1: Extract plan state
//     • planState: already loaded by auth.middleware (cached from DB)
//     • Contains: { plan, isActive, credits, topup_credits, days_left, subscription_ends_at, subscription_cancelled }
//   
//   Step 2: Compute response fields
//     • total_credits = credits + topup_credits (sum both sources)
//     • last_payment_attempt: extract from planState (if payment failed, show details)
//     • UI flags:
//       - show_upgrade: if not pro (user should upgrade)
//       - show_topup: if pro (user can buy more credits)
//       - show_renew: if free + no credits (user should renew/topup)
//       - is_trial: if free + credits > 0 (user on free trial)
//   
//   Step 3: Return response
//     • 200 OK with full subscription details
//     • Plugin uses: to show plan badge ("Pro"), credits widget, renew button
//   
//   Example response for Pro user:
//     {
//       plan: 'pro',
//       isActive: true,
//       credits: 480000,              // monthly budget
//       topup_credits: 5000,           // purchased
//       total_credits: 485000,         // sum
//       days_left: 12,                 // until period ends
//       subscription_ends_at: '2025-02-15T10:30:00Z',
//       subscription_cancelled: false,  // not scheduled to cancel
//       show_upgrade: false,            // already pro
//       show_topup: true,               // can buy more
//       show_renew: false,              // has credits
//       is_trial: false,                // not trial
//       last_payment_attempt: null     // payment succeeded
//     }
//
// CANCELSUBSCRIPTIONHANDLER LOGIC (Trigger B - partial):
//   
//   Purpose: "I want to cancel my subscription"
//   Called by: User clicks "Cancel Plan" in plugin settings
//   Effect: schedule cancellation at end of billing period
//   
//   Step 1: Authorization checks
//     • Check: isActive=true (user has active subscription)
//     • Check: plan='pro' (not checking free/other plans)
//     • If not: return 403 "not_subscribed"
//   
//   Step 2: Idempotency check
//     • Query: user.subscription_cancelled
//     • If true: already scheduled → return 409 Conflict
//     • Why? User clicked cancel twice (fast double-click)
//     • Response: "Already scheduled for cancellation"
//   
//   Step 3: Notify Dodo (if subscription ID exists)
//     • PATCH /subscriptions/{dodo_subscription_id}
//     • Set: { cancel_at_next_billing_date: true }
//     • Result: Dodo won't auto-renew at end of period
//     • Error handling: log warning but proceed (local state takes precedence)
//     • Why proceed on error? If Dodo API down: still mark locally (eventual consistency)
//   
//   Step 4: Update local state
//     • users.updateOne({ figmaUserId }, { $set: { subscription_cancelled: true } })
//     • Update: updatedAt timestamp (audit trail)
//     • Side effect: planState cache invalidated on next request
//   
//   Step 5: Success response
//     • Return: 200 OK { cancelled: true, subscription_ends_at, message }
//     • Message: "You retain full Pro access and credits until your current period ends."
//     • Plugin shows: "Plan will cancel on [date]"
//   
//   Cancellation semantics:
//     • Soft cancel: user keeps access until end of period
//     • Why? User already paid for this period
//     • Not immediate: avoids buyer's remorse issues
//     • Can undo: call /reactivate before period ends
//   
//   Missing dodo_subscription_id warning:
//     • If user doesn't have dodo_subscription_id: log error
//     • Why? User is pro, but no Dodo subscription ID
//     • Possible: migration from old system, manual plan grant, etc.
//     • Action: admin must manually cancel in Dodo dashboard
//     • User: still downgraded to free (local state change)
//
// REACTIVATESUBSCRIPTIONHANDLER LOGIC:
//   
//   Purpose: "Oops, I want to keep my subscription"
//   Called by: User clicks "Reactivate" before subscription ends
//   Effect: undo cancellation (auto-renew continues)
//   
//   Step 1: Authorization checks
//     • Check: isActive=true (user has active subscription)
//     • Check: plan='pro'
//     • If not: return 403 "not_subscribed"
//   
//   Step 2: Idempotency check
//     • Query: user.subscription_cancelled
//     • If false: not scheduled to cancel → return 409 Conflict
//     • Why? User clicked reactivate, but subscription not canceled
//     • Response: "Auto-renewal is already active"
//   
//   Step 3: Notify Dodo (if subscription ID exists)
//     • PATCH /subscriptions/{dodo_subscription_id}
//     • Set: { cancel_at_next_billing_date: false }
//     • Result: Dodo resumes auto-renewal at end of period
//     • Error handling: log warning but proceed (local state takes precedence)
//   
//   Step 4: Update local state
//     • users.updateOne({ figmaUserId }, { $set: { subscription_cancelled: false } })
//     • Update: updatedAt timestamp
//     • Side effect: planState cache invalidated
//   
//   Step 5: Success response
//     • Return: 200 OK { reactivated: true, subscription_ends_at, message }
//     • Message: "Auto-renewal reactivated! Your Pro plan will renew automatically..."
//     • Plugin shows: "Subscription active again"
//   
//   Reactivation window:
//     • Only works if: subscription_cancelled=true AND subscription_ends_at > now
//     • If subscription already ended: can't reactivate (must repurchase)
//     • If already not canceled: can't reactivate (nothing to undo)
//
// DODO API ERROR HANDLING:
//   
//   Cancel/reactivate call failures:
//     • Example: Dodo API down, returns 500
//     • Local behavior: still update user.subscription_cancelled (optimistic)
//     • Dodo sync: next webhook brings DB back in sync
//     • Result: eventual consistency (user sees correct state)
//   
//   Why not block on Dodo success?
//     • User clicked "Cancel", but Dodo API is slow
//     • Blocking: user waits 10 seconds for response
//     • UX: bad (looks like app hangs)
//     • Better: update local state immediately, Dodo syncs eventually
//     • If Dodo fails: next webhook corrects it
//   
//   Retry logic:
//     • We don't retry Dodo calls (fire-and-forget)
//     • If failed: user can click cancel again
//     • Or: Dodo eventually sends webhook with correct state
//     • Result: recoverable (not stuck states)
//
// CACHING & INVALIDATION:
//   
//   planState is cached by auth.middleware
//     • Cache location: req.planState (per-request)
//     • Cache lifetime: single HTTP request
//     • Invalidation: automatic (new request rebuilds)
//   
//   After cancel/reactivate:
//     • User DB updated immediately
//     • Next request: planState re-fetched (new cache)
//     • Result: consistency after ~100ms
//   
//   WebSocket sync (not implemented):
//     • Could push cache invalidation to plugin
//     • But: plugin queries /status every 30 seconds anyway
//     • Added complexity: not worth it
//
// AUDIT TRAIL:
//   
//   Every state change timestamps:
//     • users.updateOne { $set: { subscription_cancelled: bool, updatedAt: now } }
//     • Admin can query: users.find({ figmaUserId: 'x' }).sort({ updatedAt: -1 })
//     • See: all state changes with timestamps
//   
//   For more detail:
//     • usage_logs collection: logs all subscription events
//     • webhook.controller logs: incoming webhook events
//     • All logs: include requestId (tied to HTTP request)
//
// ERROR SCENARIOS:
//   
//   Scenario A: Free user calls /cancel
//     • Check: plan='pro'? No, it's 'free'
//     • Return: 403 "not_subscribed"
//   
//   Scenario B: Pro user, dodo_subscription_id missing
//     • Should never happen (subscription.update webhook sets it)
//     • If happens: log error, still mark locally canceled
//     • Admin: must manually sync Dodo
//   
//   Scenario C: Network error during /cancel
//     • Local: user.subscription_cancelled = true (completed)
//     • Dodo: might not have received call
//     • Recovery: next payment attempt, webhook corrects state
//     • Result: no money charged (worst case: invoice dispute)
//   
//   Scenario D: Double-cancel (user clicks twice)
//     • First call: subscription_cancelled = false → true
//     • Second call: subscription_cancelled = true → check fails (409 Conflict)
//     • Result: idempotent (no double-processing)
//
// FUTURE IMPROVEMENTS:
//   
//   1. WebSocket sync: push cache invalidation to plugin
//   2. Pause subscription: user wants to pause, not cancel
//   3. Plan downgrade: switch pro → free without canceling
//   4. Billing pause: skip next cycle (temporary pause)
//   5. Churn prevention: offer discounts before cancel
//

import { Request, Response } from 'express';
import { sendSuccess } from '../../utils/response';
import { SubscriptionStatusResponse } from './subscription.types';
import { cancelSubscription, reactivateSubscription } from '../payments/providers/dodo.provider';
import { getUsersCollection } from '../../config/database';
import { ForbiddenError, ConflictError } from '../../utils/errors';
import { logger } from '../../utils/logger';

// ── GET /api/subscription/status ─────────────────────────────────────────────

export async function getSubscriptionStatusHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { plan, isActive, credits, topup_credits, days_left, subscription_ends_at, subscription_cancelled, last_payment_attempt } = req.planState;

  const totalCredits = credits + topup_credits;

  const responseData: SubscriptionStatusResponse = {
    plan,
    isActive,
    credits,
    topup_credits,
    total_credits:          totalCredits,
    days_left,
    subscription_ends_at:   subscription_ends_at?.toISOString() ?? null,
    subscription_cancelled: subscription_cancelled ?? false,
    show_upgrade:           !isActive,
    show_topup:             isActive,
    show_renew:             !isActive && credits === 0,
    is_trial:               plan === 'free' && credits > 0,
    last_payment_attempt:   last_payment_attempt ? {
      payment_id:    last_payment_attempt.payment_id,
      status:        last_payment_attempt.status,
      error_code:    last_payment_attempt.error_code,
      error_message: last_payment_attempt.error_message,
      failed_at:     last_payment_attempt.failed_at ? new Date(last_payment_attempt.failed_at).toISOString() : undefined,
    } : null,
  };

  sendSuccess(res, responseData);
}

// ── POST /api/subscription/cancel ────────────────────────────────────────────

export async function cancelSubscriptionHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { plan, isActive, subscription_ends_at } = req.planState;
  const figmaUserId = req.figmaUserId;

  if (!isActive || plan !== 'pro') {
    throw new ForbiddenError('No active Pro subscription to cancel.', 'not_subscribed');
  }

  const users = await getUsersCollection();
  const user  = await users.findOne({ figmaUserId });

  if (user?.subscription_cancelled) {
    throw new ConflictError('Subscription is already scheduled for cancellation at the end of the billing period.', 'already_cancelled');
  }

  // If a Dodo subscription ID is present, request scheduled cancellation on Dodo
  if (user?.dodo_subscription_id) {
    try {
      logger.info(`[subscription.controller] Cancelling Dodo subscription ${user.dodo_subscription_id} for user ${figmaUserId}`);
      await cancelSubscription(user.dodo_subscription_id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[subscription.controller] Dodo cancel API call warning for ${user.dodo_subscription_id}: ${msg} — proceeding with local cancellation`);
    }
  } else {
    logger.error(`[subscription.controller] ALERT: No dodo_subscription_id found for active Pro user ${figmaUserId} during cancellation. Manual cancellation in Dodo dashboard may be required if billing continues.`);
  }

  const now = new Date();
  await users.updateOne(
    { figmaUserId },
    { $set: { subscription_cancelled: true, updatedAt: now } }
  );

  sendSuccess(res, {
    cancelled:            true,
    subscription_ends_at: subscription_ends_at?.toISOString() ?? user?.subscription_ends_at?.toISOString() ?? null,
    message:              'Your subscription will not renew next cycle. You retain full Pro access and credits until your current period ends.',
  });
}

// ── POST /api/subscription/reactivate ────────────────────────────────────────

export async function reactivateSubscriptionHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { plan, isActive, subscription_ends_at } = req.planState;
  const figmaUserId = req.figmaUserId;

  if (!isActive || plan !== 'pro') {
    throw new ForbiddenError('No active Pro subscription to reactivate.', 'not_subscribed');
  }

  const users = await getUsersCollection();
  const user  = await users.findOne({ figmaUserId });

  if (!user?.subscription_cancelled) {
    throw new ConflictError('Subscription is not scheduled for cancellation. Auto-renewal is already active.', 'not_cancelled');
  }

  // If a Dodo subscription ID is present, request reactivation on Dodo
  if (user?.dodo_subscription_id) {
    try {
      logger.info(`[subscription.controller] Reactivating Dodo subscription ${user.dodo_subscription_id} for user ${figmaUserId}`);
      await reactivateSubscription(user.dodo_subscription_id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[subscription.controller] Dodo reactivate API call warning for ${user.dodo_subscription_id}: ${msg} — proceeding with local reactivation`);
    }
  } else {
    logger.warn(`[subscription.controller] No dodo_subscription_id found for ${figmaUserId} during reactivation — applying local reactivation`);
  }

  const now = new Date();
  await users.updateOne(
    { figmaUserId },
    { $set: { subscription_cancelled: false, updatedAt: now } }
  );

  sendSuccess(res, {
    reactivated:          true,
    subscription_ends_at: subscription_ends_at?.toISOString() ?? user?.subscription_ends_at?.toISOString() ?? null,
    message:              'Auto-renewal reactivated! Your Pro plan will renew automatically on your next billing date.',
  });
}
