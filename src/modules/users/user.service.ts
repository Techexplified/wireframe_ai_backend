// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/users/user.service.ts — User Lifecycle & Plan State Management
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Single source of truth for user plan state
//   Manages: user creation, plan activation, plan expiration, credit logic
//   Called by: auth.middleware (on every request), webhook.controller (on payment events)
//   Implements: Shared Guard pattern for consistent authorization across routes
//
// SHARED GUARD PATTERN:
//   
//   What is it?
//     • Every authenticated HTTP request calls getActivePlanState
//     • Returns: current user's plan, credits, subscription status
//     • Used by: all routes to decide what user can do
//     • Ensures: consistent authorization (no route has different view of plan)
//   
//   Why this matters:
//     • Problem: subscription expired, but user still in cache → "pro for free"
//     • Solution: getActivePlanState on every request (checks current time)
//     • Result: if subscription_ends_at < now, auto-downgrade to free
//     • No manual cleanup jobs needed (evaluated on-demand)
//   
//   Call sites:
//     • auth.middleware: calls getActivePlanState after JWT verification
//     • Returns: req.planState (used by all downstream routes)
//     • Effect: req.planState always reflects current plan state
//
// KEY CONCEPTS:
//   
//   Plan = subscription tier: 'free' | 'pro'
//     • Free: 0 credits/month, limited features
//     • Pro: 500k credits/month + auto-renewal
//   
//   Credits = monthly allocation: only pro users get these
//     • Set on subscription activation (500k for pro)
//     • Reset monthly (auto via webhook on subscription.update)
//     • Expire at end of month (not carried forward)
//   
//   Topup_Credits = purchased credits: any user can buy these
//     • Never expire (persist indefinitely, BUG-H-03 fix)
//     • Deducted after plan_credits (use free allocation first)
//     • Can buy more at any time
//   
//   Subscription_Ends_At = plan expiration date
//     • Set when plan activated (now + 30 days)
//     • Updated on each renewal (webhook sets new date)
//     • If < now: plan expired → runOnceExpire downgrades to free
//   
//   Dodo_Subscription_Id = Dodo's internal subscription ID
//     • Set by: subscription.update webhook
//     • Used by: POST /cancel and /reactivate endpoints
//     • For managing: subscription renewal and cancellation
//
// GETACTIVEPLANSTATE FLOW (THE SHARED GUARD):
//   
//   Step 1: Load or create user
//     • Query: users.findOne({ figmaUserId })
//     • If not found: call findOrCreate (new user)
//     • New user gets: plan='free', credits=FREE_TRIAL_CREDITS (50k), topup=0
//   
//   Step 2: Expiry check (one-way door)
//     • Check: plan !== 'free' AND subscription_ends_at < now
//     • If true: call runOnceExpire (downgrades to free)
//     • Effect: irreversible (user must pay again to reactivate)
//     • Timing: runs on-demand (next HTTP request after expiry)
//   
//   Step 3: Free trial cap check
//     • Check: plan === 'free' AND credits > FREE_TRIAL_CREDITS
//     • If true: cap credits at FREE_TRIAL_CREDITS (shouldn't happen, but safety)
//     • Reason: prevent credit inflation via bug
//   
//   Step 4: Compute planState (user's view of their subscription)
//     • Extract: all relevant fields from user doc
//     • Compute: days_left (from subscription_ends_at)
//     • Compute: last_payment_attempt (with 5-minute window)
//     • Return: planState object (used by all routes)
//   
//   Output:
//     • { user, planState }
//     • user: full MongoDB document (for detailed operations)
//     • planState: simplified view (for authorization)
//   
//   Why called on every request?
//     • Fix ②: subscription expiry must be checked on every request
//     • Example: user pro until Jan 31 11:59 PM
//       - Jan 31 10:00 PM: /generate → plan='pro' (still active)
//       - Feb 1 00:00 AM: /generate → plan='free' (just expired)
//     • Without check: user wouldn't know plan expired until next login
//
// FINDORCREATE LOGIC:
//   
//   Purpose: atomically create user if doesn't exist
//   Input: figmaUserId, name (optional)
//   Output: created or existing user
//   
//   Atomic operation:
//     • MongoDB upsert: $setOnInsert (only if inserting)
//     • $set: always apply (name update)
//     • Result: exactly one document with figmaUserId
//   
//   New user fields:
//     • plan: 'free' (must be free, no subscription)
//     • credits: FREE_TRIAL_CREDITS (50k, one-time grant, Fix ⑧)
//     • topup_credits: 0 (no purchases yet)
//     • subscription_started_at: null (no subscription)
//     • subscription_ends_at: null (no expiry)
//     • dodo_subscription_id: null (not linked to Dodo)
//     • createdAt: now (audit trail)
//   
//   Why upsert?
//     • Problem: concurrent requests from same user
//     • Example: two HTTP requests, same figmaUserId, arrive simultaneously
//     • Old approach: both see no user, both insert → duplicate
//     • Upsert: only one insert succeeds, both see same user
//     • Result: idempotent (no duplicates)
//   
//   Fix ⑧: trial credits granted once
//     • $setOnInsert: only applied on first creation
//     • Subsequent calls: $set only (don't re-grant credits)
//     • Result: user gets 50k credits once, not every request
//
// RUNONCEEXPIRE LOGIC (one-way door):
//   
//   Purpose: downgrade expired pro to free
//   Called when: subscription_ends_at < now
//   Effect: irreversible (user must repurchase)
//   
//   Downgrade fields:
//     • plan: 'free' (no longer pro)
//     • credits: 0 (monthly allocation gone)
//     • topup_credits: KEPT (BUG-H-03 fix: don't expire topup)
//     • subscription_ended_at: null (clear expiry)
//     • subscription_started_at: null (clear start)
//     • subscription_cancelled: false (reset flag)
//     • dodo_subscription_id: null (un-link from Dodo)
//   
//   Why topup_credits kept?
//     • BUG-H-03 fix: topup credits never expire
//     • User paid for these: should keep them
//     • Plan credits: monthly allocation (can't carry forward)
//     • Topup credits: one-time purchase (keep indefinitely)
//     • Result: user keeps purchased credits even after plan expires
//   
//   When called:
//     • getActivePlanState: automatic on next request after expiry
//     • expirePass: manual (for testing or admin)
//     • Idempotent: safe to call multiple times
//   
//   No re-grant logic:
//     • Old plan: 500k credits (now gone)
//     • If subscription renewed: new webhook grants new 500k
//     • No auto-refill (must pay to re-activate)
//
// ACTIVATEPLAN LOGIC (called by webhook on subscription.update):
//   
//   Purpose: grant user pro access + credits
//   Input: figmaUserId, planId, dodoSubscriptionId (optional)
//   Called by: webhook.controller on subscription.update webhook
//   
//   Precondition: user must pre-exist (ghost user guard)
//     • Query: users.findOne({ figmaUserId })
//     • If not found: throw error (don't upsert)
//     • Why? Prevent malicious webhook from creating fake users
//   
//   Activation fields:
//     • plan: 'pro' (upgrade to pro)
//     • credits: config.credits (500k for pro)
//     • subscription_started_at: now (audit trail)
//     • subscription_ends_at: now + 30 days (expiry)
//     • subscription_cancelled: false (active auto-renewal)
//     • dodo_subscription_id: from webhook (link to Dodo)
//   
//   Topup_credits: UNCHANGED
//     • Reason: mid-cycle upgrade shouldn't lose purchased credits
//     • Example: user has 5k topup, upgrades → still has 5k topup
//   
//   Mid-cycle upgrade rule:
//     • Old pass: 10 days left, 50k credits (forfeited)
//     • New pass: 30 days, 500k credits (fresh start)
//     • Old credits: lost (not prorated, one-time pass model)
//     • Why? Prevents: "buy on day 29, get 29 days at no extra cost"
//   
//   Ghost user guard:
//     • Before: webhook could create new users via upsert
//     • Problem: malicious webhook with random figmaUserId
//     • Fix: activatePlan requires user to pre-exist
//     • Result: only real users (who logged in) can activate
//   
//   Error handling:
//     • If user not found: log error + throw
//     • Webhook handler: catches error, returns 500 (Dodo retries)
//     • Next retry: might succeed if user logs in and creates account
//
// REVOKEFAILEDPAYMENTPASS LOGIC:
//   
//   Purpose: revoke unearned pro access (payment failed)
//   Scenario: webhook says "payment failed" after giving pro access
//   
//   Example flow:
//     1. User clicks "Upgrade to Pro"
//     2. Dodo sends: subscription.update (user now pro)
//     3. webhook.controller: calls activatePlan (user gets pro)
//     4. Dodo sends: payment.failed (card declined)
//     5. webhook.controller: calls revokeFailedPaymentPass
//     6. Result: user downgraded to free, trial credits restored
//   
//   Downgrade logic:
//     • plan: 'free' (no longer pro)
//     • credits: restoreToTrialCredits (50k, not 0)
//     • Why not 0? Prevent: "payment failed, now have no credits at all"
//     • Restore formula:
//       - If user had lots of credits: restore to FREE_TRIAL_CREDITS (50k)
//       - If user had few credits: keep what they had (min 0)
//       - Example: user had 10k before upgrade, payment fails
//         → restore to max(10k, FREE_TRIAL_CREDITS) = 50k
//   
//   Result: user not punished for payment failure
//
// EXPIREPASS PUBLIC ALIAS:
//   
//   Export: expirePass = runOnceExpire
//   Purpose: public API for manual expiration
//   Used by: admin tools, test cleanup, emergency downgrades
//
// USER SCHEMA (UserDoc):
//   
//   {
//     figmaUserId: string,                    // Figma user ID (primary key)
//     name?: string,                          // User's display name
//     plan: 'free' | 'pro',                   // Current plan
//     credits: number,                        // Monthly allocation (plan_credits)
//     topup_credits: number,                  // Purchased credits (non-expiring)
//     subscription_started_at?: Date | null,  // When plan activated
//     subscription_ends_at?: Date | null,     // When plan expires
//     subscription_cancelled?: boolean,       // Scheduled to cancel at period end?
//     dodo_subscription_id?: string | null,   // Dodo's subscription ID
//     last_payment_attempt?: {
//       payment_id?: string,
//       status: 'failed' | 'succeeded',
//       error_code?: string,
//       error_message?: string,
//       failed_at?: Date,
//     },
//     firebaseUid?: string,                   // Firebase UID (for auth binding)
//     createdAt: Date,                        // When user created
//     updatedAt: Date,                        // Last modification
//   }
//
// PLANSTATE SCHEMA (computed view for routes):
//   
//   {
//     plan: 'free' | 'pro',                   // Current plan
//     isActive: boolean,                      // plan !== 'free'
//     credits: number,                        // Monthly allocation
//     topup_credits: number,                  // Purchased credits
//     days_left: number,                      // Until subscription_ends_at
//     subscription_ends_at: Date | null,      // Expiry date
//     subscription_cancelled: boolean,        // Cancel scheduled?
//     dodo_subscription_id: string | null,    // Dodo ID (for cancel/reactivate)
//     last_payment_attempt: object | null,    // Last payment result (5-min window)
//   }
//
// AUTHORIZATION FLOW (all routes):
//   
//   1. Firebase JWT → auth.middleware
//   2. auth.middleware → getActivePlanState(figmaUserId)
//   3. req.planState ← response
//   4. All downstream routes → use req.planState for authorization
//   5. Examples:
//      - /generate → check: planState.isActive (pro required)
//      - /subscription/cancel → check: planState.plan === 'pro'
//      - /checkout/topup → check: planState.isActive
//
// RACE CONDITION HANDLING:
//   
//   Scenario: two concurrent requests, same user, both call getActivePlanState
//   
//   Old approach (without upsert):
//     • Request 1: findOne → no user → insert user (credits=50k)
//     • Request 2: findOne → no user → insert user (credits=50k)
//     • Result: two users created (duplicate)
//   
//   Current approach (with upsert):
//     • Request 1: findOneAndUpdate(upsert: true) → insert user (credits=50k)
//     • Request 2: findOneAndUpdate(upsert: true) → already exists, return
//     • Result: one user, both requests see same credits
//   
//   Result: eventually consistent (both requests see correct user)
//
// TESTING SCENARIOS:
//   
//   Test 1: New user
//     • No user in DB
//     • getActivePlanState → creates user with FREE_TRIAL_CREDITS
//     • Result: { plan: 'free', credits: 50000, isActive: false }
//   
//   Test 2: Pro user still active
//     • subscription_ends_at = tomorrow
//     • getActivePlanState → no expiry check triggered
//     • Result: { plan: 'pro', credits: 500000, isActive: true }
//   
//   Test 3: Pro user just expired
//     • subscription_ends_at = yesterday
//     • getActivePlanState → triggers runOnceExpire
//     • Result: { plan: 'free', credits: 0, topup: 5000 (kept) }
//   
//   Test 4: Payment failed → revoke pro
//     • User pro with 500k credits
//     • revokeFailedPaymentPass → downgrade
//     • Result: { plan: 'free', credits: 50000, isActive: false }
//
// FIXES APPLIED:
//   
//   Fix ①: getActivePlanState runs expiry check on EVERY request
//     • Issue: user stayed pro indefinitely (expiry not checked)
//     • Fix: added expiry check in getActivePlanState
//     • Location: line 42-48
//   
//   Fix ②: subscription expiry triggers automatic downgrade
//     • Issue: manual cleanup jobs (unreliable, scheduled)
//     • Fix: on-demand check (evaluate every request)
//     • Location: runOnceExpire call (automatic via getActivePlanState)
//   
//   Fix ⑧: new user trial credits granted once
//     • Issue: findOrCreate called multiple times, credits re-granted each time
//     • Fix: use upsert with $setOnInsert (only on first creation)
//     • Location: findOrCreate upsert operation
//   
//   Fix BUG-H-03: topup_credits never expire (kept after downgrade)
//     • Issue: topup credits lost when subscription expired
//     • Fix: runOnceExpire doesn't clear topup_credits
//     • Location: runOnceExpire, skips topup_credits in $set
//

import { WithId } from 'mongodb';
import { getUsersCollection } from '../../config/database';
import { FREE_TRIAL_CREDITS, PLAN_CONFIG, PlanId } from '../../config/constants';
import { PlanState, UserDoc } from './user.types';
import { logger } from '../../utils/logger';

export { PlanState, UserDoc };

// Convenience alias — MongoDB always returns _id alongside our fields
type UserWithId = WithId<UserDoc>;

// ─── getActivePlanState — THE Shared Guard ────────────────────────────────────
//
// Fix ②: Called on EVERY authenticated request, not just plugin load.
// Fix ①: If plan is expired, runs runOnceExpire() — one-way door to free.
// Never refills credits. Never re-activates a pass without a new payment.
// Saves/updates name and figmaUserId if name is provided.

export async function getActivePlanState(figmaUserId: string, name?: string): Promise<{
  user: UserWithId;
  planState: PlanState;
}> {
  const users = await getUsersCollection();

  let user: UserWithId | null = await users.findOne({ figmaUserId });

  // New user: create with free plan + trial credits + username [⑧]
  if (!user) {
    user = await findOrCreate(figmaUserId, name);
  } else if (name && user.name !== name) {
    // Existing user: update stored username if it changed in Figma
    const updated = await users.findOneAndUpdate(
      { figmaUserId },
      { $set: { name, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (updated) user = updated;
  }

  // Expiry check: if plan is not free and subscription has ended [①②]
  const now = new Date();
  if (
    user.plan !== 'free' &&
    user.subscription_ends_at !== null &&
    user.subscription_ends_at < now
  ) {
    user = await runOnceExpire(figmaUserId);
  }

  // Free trial cap check
  if (user.plan === 'free' && user.credits > FREE_TRIAL_CREDITS) {
    const updated = await users.findOneAndUpdate(
      { figmaUserId },
      { $set: { credits: FREE_TRIAL_CREDITS, updatedAt: now } },
      { returnDocument: 'after' }
    );
    if (updated) user = updated;
  }

  // Build the plan state response (pass recent failure if within 5-minute window)
  const endsAt   = user.subscription_ends_at ?? null;
  const daysLeft = endsAt
    ? Math.max(0, Math.ceil((endsAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
    : 0;

  let lastPaymentAttempt = user.last_payment_attempt ?? null;
  if (lastPaymentAttempt?.failed_at) {
    const ageMs = now.getTime() - new Date(lastPaymentAttempt.failed_at).getTime();
    if (ageMs > 5 * 60 * 1000) {
      lastPaymentAttempt = null;
    }
  }

  const planState: PlanState = {
    plan:                  user.plan,
    isActive:              user.plan !== 'free',
    credits:               user.credits,
    topup_credits:         user.topup_credits,
    days_left:             daysLeft,
    subscription_ends_at:  endsAt,
    subscription_cancelled: user.subscription_cancelled ?? false,
    dodo_subscription_id:  user.dodo_subscription_id ?? null,
    last_payment_attempt:  lastPaymentAttempt,
  };

  return { user, planState };
}

// ─── findOrCreate ─────────────────────────────────────────────────────────────
//
// Fix ⑧: New users get FREE_TRIAL_CREDITS — one-time grant.
// Upsert ensures this is atomic (no duplicate users from concurrent requests).

export async function findOrCreate(figmaUserId: string, name?: string): Promise<UserWithId> {
  const users = await getUsersCollection();
  const now   = new Date();

  const result = await users.findOneAndUpdate(
    { figmaUserId },
    {
      $setOnInsert: {
        plan:                    'free' as PlanId,
        credits:                 FREE_TRIAL_CREDITS,
        topup_credits:           0,
        subscription_started_at: null,
        subscription_ends_at:    null,
        dodo_subscription_id:    null,
        subscription_cancelled:  false,
        createdAt:               now,
      },
      $set: {
        name:      name || 'Figma User',
        updatedAt: now,
      },
    },
    { upsert: true, returnDocument: 'after' }
  );

  if (!result) {
    throw new Error('findOrCreate: failed to upsert user');
  }

  return result;
}

// ─── runOnceExpire — one-way door ①② ─────────────────────────────────────────
//
// Wipes plan, credits, and topup_credits (per user policy decision).
// Called from getActivePlanState when subscription_ends_at < now.
// Safe to call multiple times (idempotent).

async function runOnceExpire(figmaUserId: string): Promise<UserWithId> {
  const users = await getUsersCollection();

  logger.info(`[user.service] Expiring pass for ${figmaUserId}`);

  const updated = await users.findOneAndUpdate(
    { figmaUserId },
    {
      $set: {
        plan:                    'free' as PlanId,
        credits:                 0,
        // BUG-H-03 fix: topup_credits are non-expiring and roll over indefinitely
        subscription_ends_at:    null,
        subscription_started_at: null,
        subscription_cancelled:  false,
        dodo_subscription_id:    null,
        updatedAt:               new Date(),
      },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    throw new Error('runOnceExpire: user not found');
  }

  return updated;
}

// ─── revokeFailedPaymentPass — revokes unearned Pro status after payment failure ─

export async function revokeFailedPaymentPass(figmaUserId: string): Promise<UserWithId> {
  const users = await getUsersCollection();
  const existing = await users.findOne({ figmaUserId });
  const trialCredits = FREE_TRIAL_CREDITS;
  const resetCredits = existing && existing.credits >= 100 ? trialCredits : Math.min(existing?.credits ?? 0, trialCredits);

  logger.info(`[user.service] Revoking unearned/failed pass for ${figmaUserId} — restoring ${resetCredits} trial credits`);

  const updated = await users.findOneAndUpdate(
    { figmaUserId },
    {
      $set: {
        plan:                    'free' as PlanId,
        credits:                 resetCredits,
        subscription_ends_at:    null,
        subscription_started_at: null,
        subscription_cancelled:  false,
        dodo_subscription_id:    null,
        updatedAt:               new Date(),
      },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    throw new Error('revokeFailedPaymentPass: user not found');
  }

  return updated;
}

// ─── activatePlan — called by webhook on payment.succeeded ───────────────────
//
// Mid-cycle upgrade rule:
//   - days_left forfeited (not prorated — one-time pass model)
//   - topup_credits: KEPT unchanged
//   - new pass starts NOW, full 30 days
//   - plan credits reset to plan's allocation
//
// Ghost User guard: NO upsert — user MUST pre-exist.

export async function activatePlan(
  figmaUserId: string,
  planId: PlanId,
  dodoSubscriptionId: string | null = null
): Promise<UserWithId> {
  const users  = await getUsersCollection();
  const config = PLAN_CONFIG[planId];
  const now    = new Date();
  const endsAt = new Date(now);
  endsAt.setDate(endsAt.getDate() + config.durationDays);

  logger.info(`[user.service] Activating plan '${planId}' for ${figmaUserId}${dodoSubscriptionId ? ` (sub: ${dodoSubscriptionId})` : ''}`);

  const updateFields: Record<string, unknown> = {
    plan:                    planId,
    credits:                 config.credits,
    subscription_started_at: now,
    subscription_ends_at:    endsAt,
    subscription_cancelled:  false,
    updatedAt:               now,
  };

  if (dodoSubscriptionId) {
    updateFields.dodo_subscription_id = dodoSubscriptionId;
  }

  const updated = await users.findOneAndUpdate(
    { figmaUserId }, // NO upsert — must pre-exist
    {
      $set: updateFields,
      $unset: { last_payment_attempt: '' },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    logger.error(
      `[user.service] activatePlan ALERT: User '${figmaUserId}' not found — possible forged webhook or race condition. Aborting activation.`
    );
    throw new Error(`activatePlan: user '${figmaUserId}' not found — cannot activate plan`);
  }

  return updated;
}

// ─── expirePass — public alias (e.g. for refund revocation / test tools) ─────

export async function expirePass(figmaUserId: string): Promise<UserWithId> {
  return runOnceExpire(figmaUserId);
}
