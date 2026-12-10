// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/credits/credit.controller.ts — Credit Validation & Refund Handlers
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   HTTP handlers for two endpoints:
//     1. POST /api/features/generate/check (informational: can user afford?)
//     2. POST /api/features/generate/refund (refund failed generation)
//   NOT responsible for: credit reservation (done by ai.controller)
//
// TWO ENDPOINTS EXPLAINED:
//   
//   /check Endpoint (informational only)
//     • Called by: Figma plugin BEFORE starting generation
//     • Purpose: answer "can user afford this model?"
//     • Does NOT: deduct credits (Fix H-02)
//     • Why? User wants to know cost before committing
//     • Response: { can_afford: true/false, cost_required, credits_left }
//   
//   /refund Endpoint (emergency recovery)
//     • Called by: Figma plugin if generation fails
//     • Example: OpenRouter API timeouts
//     • Purpose: return credits to user (undo reservation)
//     • Does NOT: accept refund amount (Fix CREDIT-C-01)
//     • Why? Server looks up authoritative cost from reservation
//     • Security: clients cannot specify cost (prevents exploits)
//     • Response: { ok: true, refunded: true }
//
// FLOW DIAGRAM (user perspective):
//   
//   Figma Plugin UI:
//     ↓
//     [User clicks "Generate"] → POST /check { model: "gpt-5.6-luna" }
//     ↓
//     [Server responds: { can_afford: true, cost: 5 credits }]
//     ↓
//     [Plugin shows: "This will use 5 credits. Continue?"] ← User sees cost first!
//     ↓
//     [User clicks "Continue"] → POST /generate/start { model, ... }
//     ↓
//     [Server reserves: 5 credits, returns X-Reservation-Id]
//     ↓
//     [Plugin streams SVG from OpenRouter API for 30 seconds]
//     ↓
//     [Network error / timeout / user cancels stream]
//     ↓
//     [Plugin calls: POST /generate/refund { reservationId }]
//     ↓
//     [Server: looks up reservation, refunds 5 credits]
//     ↓
//     [Plugin shows: "Generation failed. Credits refunded."]
//     ↓
//     User can retry immediately
//
// CREDIT POOLS (which credits are deducted?):
//   
//   User has two sources of credits:
//     1. plan_credits (from subscription, expires monthly)
//     2. topup_credits (purchased separately, unlimited)
//   
//   Deduction order:
//     • Use plan_credits first (expires anyway)
//     • Use topup_credits second (user paid for these)
//   
//   Example:
//     • User: plan='pro' (100k plan_credits/month), topup_credits=5000
//     • Generation costs: 5 credits
//     • After: plan_credits=99,995, topup_credits=5000 (plan first)
//     • Next month: plan_credits reset to 100k, topup stays at 5000
//     • If topup used first: user's paid credits expire monthly (confusing)
//
// COST DETERMINATION:
//   
//   Problem: different users have different costs
//     • Free users: forced to use DEFAULT_MODEL (gpt-4-mini)
//     • Pro users: can choose any model (gemini-3.7, etc.)
//     • Model cost varies: gpt-4-mini costs 1 credit, gpt-5.6 costs 5 credits
//     • User can lie: "I'm choosing gpt-5.6" (but I'm free, so costs should be 1)
//   
//   Solution: resolveModel (ai.controller logic)
//     • Input: rawModel (what client requested), plan (free|pro)
//     • Output: resolvedModel (what server will actually use)
//     • Free user requests: gpt-5.6 → server uses DEFAULT_MODEL instead
//     • Result: cost is always correct (can't fake it)
//   
//   In /check endpoint:
//     1. Extract: plan from req.planState (already verified by auth.middleware)
//     2. Extract: modelKey from req.body
//     3. Call: resolveModel(modelKey, 0, plan) ← applies free user forcing
//     4. Look up: MODEL_CREDIT_COST[resolvedKey] ← authoritative cost
//     5. Return: cost to client
//   
//   In /refund endpoint:
//     • Cost lookup: done in credit.service (from reservation doc)
//     • Client never specifies cost (security)
//     • Server authoritative: always correct
//
// CHECKGENERATIONHANDLER LOGIC:
//   
//   Step 1: Extract request context
//     • planState: contains { plan, isActive, credits, topup_credits }
//     • Set by: auth.middleware (user context)
//     • Used for: authorization checks
//   
//   Step 2: Determine cost
//     • modelKey: from req.body (user's choice)
//     • rawModel: look up in MODEL_MAP
//     • resolvedModel: apply free user forcing
//     • cost: look up in MODEL_CREDIT_COST
//     • Example: free user requests gpt-5.6 → cost=1
//   
//   Step 3: Authorization check (can user afford?)
//     • If free + no credits: return 403 "plan_required"
//     • If not pro: return 403 "plan_required"
//     • (Free plan can't generate; must buy topup OR upgrade)
//   
//   Step 4: Sufficient credits check
//     • totalCredits = plan_credits + topup_credits
//     • If total < cost:
//       - Pro user: return 403 with specific message ("10 credits needed, you have 5")
//       - Free user: return 403 with upgrade message ("Upgrade to a plan")
//   
//   Step 5: Success response
//     • Return: 200 OK with full breakdown
//     • Include: credits_left, topup_credits_left, cost_required, resolved_model_key
//     • Plugin uses: to show user breakdown ("5 credits from plan, 0 from topup")
//   
//   Why not deduct credits here?
//     • User might cancel after seeing cost ("5 credits? That's expensive")
//     • Deduct only on actual generation start (/generate/start)
//     • /check is commitment-free (informational)
//
// REFUNDGENERATIONHANDLER LOGIC:
//   
//   Step 1: Validate input
//     • Extract: reservationId from req.body
//     • Check: reservationId is non-empty string
//     • If missing: return 400 "invalid_request"
//   
//   Step 2: Initiate refund
//     • Call: refundCredits(figmaUserId, reservationId)
//     • Responsibility: credit.service looks up reservation
//     • credit.service computes: amount to refund (authoritative)
//     • credit.service executes: updateOne on credit_reservations
//       - Set: status='failed' (FSM transition)
//       - Side effect: db.users sees credits restored
//   
//   Step 3: Success response
//     • Return: 200 OK { refunded: true }
//     • Dodo webhook: never involved (refund is internal)
//     • User's credits: immediately restored
//   
//   Why server-driven refund amount?
//     • Malicious plugin: "refund 1000 credits!" → server says no (checks reservation)
//     • Compromised plugin: can't give user free credits
//     • Bug in plugin: wrong math, claims user paid 100 credits but only paid 5
//       • Server: "I have 5 in the reservation, only refunding 5"
//   
//   Reservation lookup (security):
//     • credit_reservations collection:
//       { reservationId, figmaUserId, status: 'processing'|'completed'|'failed',
//         credit_amount, timestamp }
//     • On /refund: query (reservationId, figmaUserId)
//     • Verify: ownership (is this user's reservation?)
//     • Verify: status (if already completed, can't refund)
//     • Verify: amount (authoritative from reservation doc)
//     • Result: client provides only ID, server provides everything else
//
// AUTHORIZATION (who can call these endpoints?):
//   
//   /check endpoint:
//     • Any authenticated user (checked by auth.middleware)
//     • No rate limiting (informational only)
//     • Reason: cheap query, can call multiple times
//   
//   /refund endpoint:
//     • Any authenticated user
//     • Security: must own the reservation (figmaUserId checked)
//     • Rate limiting: none (rare operation)
//     • Reason: if user has bad reservation ID, query returns empty (safe)
//
// FIXES APPLIED:
//   
//   CREDIT-C-01: /generate/refund now requires reservationId only
//     • Issue: old code accepted amount + pool (client could specify refund)
//     • Security risk: "refund 1000 credits" → boom, unlimited refunds
//     • Fix: endpoint only accepts reservationId (no amount parameter)
//     • Implementation: refundCredits() looks up reservation for amount
//     • Result: impossible for client to inflate refund
//     • Location: line 62-76 (refundGenerationHandler)
//   
//   H-02: /generate/check is informational only (no credit deduction)
//     • Issue: old code reserved credits on /check (premature)
//     • Problem: if user cancels after /check, credits wasted
//     • Fix: /check is read-only (just answers: can you afford this?)
//     • Implementation: no DB writes in checkGenerationHandler
//     • Result: user can call /check multiple times, no cost
//     • Location: line 28-60 (checkGenerationHandler, no reservation logic)
//   
//   C-01: uses resolved model credit cost for free users
//     • Issue: old code used raw model cost (free users could fake pro models)
//     • Problem: free user requests gpt-5.6 (costs 5) → server forces DEFAULT_MODEL (costs 1)
//       But /check said cost=5 → mismatch!
//     • Fix: /check calls resolveModel (same logic as /generate/start)
//     • Implementation: modelKey → rawModel → resolvedModel (after forcing)
//     • Result: /check always matches actual cost
//     • Location: line 34-36 (resolveModel call with plan parameter)
//
// MODEL RESOLUTION EXPLAINED:
//   
//   resolveModel(rawModel, complexity, plan) returns:
//     • If plan='free': always DEFAULT_MODEL (force free users to budget model)
//     • If plan='pro': return model if valid, else DEFAULT_MODEL
//     • Complexity parameter: used for smart routing (more complex → smarter model)
//       But /check doesn't use complexity (use 0 as placeholder)
//   
//   Why separate from MODEL_PRICING?
//     • MODEL_PRICING: maps model_id → {credit_cost, usd_price}
//     • MODEL_CREDIT_COST: maps modelKey → credit_amount (for deduction)
//     • Distinction: same model has different costs per plan (free='1', pro='5')
//     • /check uses: MODEL_CREDIT_COST[resolvedKey] (authoritative for this plan)
//
// EXAMPLE FLOWS:
//   
//   Flow A: Pro user wants gpt-5.6
//     1. /check { model: 'gpt-5.6-luna' }
//     2. plan='pro' → resolvedModel='gpt-5.6-luna' (no forcing)
//     3. cost = MODEL_CREDIT_COST['gpt-5.6-luna'] = 5 credits
//     4. user has: plan_credits=100k, topup_credits=0 → total=100k
//     5. Response: { can_afford: true, cost: 5, credits_left: 100000 }
//     6. User clicks "Continue" → POST /generate/start
//     7. ai.controller reserves 5 credits
//     8. Stream generation for 30 seconds
//     9. Complete → settled 5 credits
//   
//   Flow B: Free user tries gpt-5.6
//     1. /check { model: 'gpt-5.6-luna' }
//     2. plan='free' → resolveModel forces DEFAULT_MODEL ('gpt-4-mini')
//     3. cost = MODEL_CREDIT_COST['gpt-4-mini'] = 1 credit
//     4. user has: plan_credits=0, topup_credits=20 → total=20
//     5. Response: { can_afford: true, cost: 1, topup_credits_left: 20 }
//     6. Plugin shows: "Using gpt-4-mini (only model available on free). Cost: 1 credit."
//     7. User clicks "Continue" → POST /generate/start
//     8. ai.controller reserves 1 credit (from topup)
//     9. Stream generation
//     10. Complete → settled 1 credit
//   
//   Flow C: Free user insufficient credits
//     1. /check { model: 'gpt-5.6-luna' }
//     2. plan='free' → resolveModel forces DEFAULT_MODEL
//     3. cost = 1 credit
//     4. user has: plan_credits=0, topup_credits=0 → total=0
//     5. Check fails: total < cost (0 < 1)
//     6. Response: 403 Forbidden { error: "No credits remaining. Please upgrade to a plan." }
//     7. Plugin shows error, user clicks "Upgrade"
//     8. User buys plan or topup
//   
//   Flow D: Generation fails, client requests refund
//     1. POST /generate/start → returns X-Reservation-Id: res_abc123
//     2. Stream generation → OpenRouter timeout after 5 seconds
//     3. POST /generate/refund { reservationId: 'res_abc123' }
//     4. credit.service looks up: credit_reservations[res_abc123]
//       Found: { status: 'processing', credit_amount: 5, figmaUserId: 'user_xyz' }
//     5. Verify: ownership (req.figmaUserId='user_xyz', matches)
//     6. Verify: not already refunded (status='processing', not 'failed')
//     7. Update: credit_reservations.updateOne(status='failed')
//     8. Side effect: user.credits restored (from reservation)
//     9. Response: { refunded: true }
//     10. Plugin shows: "Generation failed. 5 credits refunded."
//

import { Request, Response } from 'express';
import { refundCredits, confirmHeldCredits, releaseHeldCredits } from './credit.service';
import { resolveModel } from '../ai/ai.router';
import { RefundRequest, ConfirmRequest, ReleaseRequest } from './credit.types';
import { ForbiddenError, BadRequestError } from '../../utils/errors';
import { sendSuccess } from '../../utils/response';
import { logger } from '../../utils/logger';
import {
  MODEL_CREDIT_COST,
  CREDIT_COST_GENERATE,
  DEFAULT_MODEL_KEY,
  MODEL_MAP,
  DEFAULT_MODEL,
} from '../../config/constants';

// ── POST /api/features/generate/check ────────────────────────────────────────
//
// INFORMATIONAL ONLY — returns whether the user can afford the selected model.
// Does NOT deduct credits (Fix H-02).
// Uses resolved model cost so free users see the correct 1-credit cost (Fix C-01).

export async function checkGenerationHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { plan, isActive, credits, topup_credits } = req.planState;

  const modelKey        = (req.body?.model as string) || DEFAULT_MODEL_KEY;
  const rawModel        = MODEL_MAP[modelKey] ?? (modelKey.includes('/') ? modelKey : DEFAULT_MODEL);
  const resolvedModelId = resolveModel(rawModel, 0, plan);
  const resolvedKey     = Object.entries(MODEL_MAP).find(([, v]) => v === resolvedModelId)?.[0] ?? modelKey;
  const cost            = MODEL_CREDIT_COST[resolvedKey] ?? CREDIT_COST_GENERATE;

  if (!isActive && credits === 0 && topup_credits === 0) {
    throw new ForbiddenError('An active plan is required to generate wireframes.', 'plan_required');
  }

  const totalCredits = credits + topup_credits;
  if (totalCredits < cost) {
    const message = plan === 'free'
      ? 'No credits remaining. Please upgrade to a plan.'
      : `Not enough credits. This model costs ${cost} credits and you have ${totalCredits} remaining.`;
    throw new ForbiddenError(message, 'insufficient_credits', isActive);
  }

  sendSuccess(res, {
    ok:                 true,
    can_afford:         true,
    credits_left:       credits,
    topup_credits_left: topup_credits,
    total_credits_left: totalCredits,
    cost_required:      cost,
    resolved_model_key: resolvedKey,
  });
}

// ── POST /api/features/generate/refund ───────────────────────────────────────
//
// Fix CREDIT-C-01: Accepts only reservationId. Server looks up authoritative cost + pool.
// Clients cannot specify cost or pool — completely server-driven refund amount.

export async function refundGenerationHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { reservationId } = req.body as RefundRequest;

  if (!reservationId || typeof reservationId !== 'string' || !reservationId.trim()) {
    throw new BadRequestError('reservationId is required', 'invalid_request');
  }

  await refundCredits(req.figmaUserId, reservationId.trim(), true);
  logger.info(`[credit.controller] Refund processed for reservation ${reservationId} — user ${req.figmaUserId}`);
  sendSuccess(res, { ok: true, refunded: true });
}

// ── POST /api/features/generate/confirm ──────────────────────────────────────
//
// Deferred settlement: deducts held credits ONLY after Figma canvas placement succeeds.

export async function confirmGenerationHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { reservationId } = req.body as ConfirmRequest;

  if (!reservationId || typeof reservationId !== 'string' || !reservationId.trim()) {
    throw new BadRequestError('reservationId is required', 'invalid_request');
  }

  const result = await confirmHeldCredits(req.figmaUserId, reservationId.trim());
  if (!result.ok) {
    throw new ForbiddenError('Could not settle credit hold — insufficient credits or expired hold.', 'insufficient_credits');
  }

  logger.info(
    `[credit.controller] Confirmed hold ${reservationId} (${result.costDeducted} credit(s), ${result.pool}) — user ${req.figmaUserId}`
  );

  sendSuccess(res, {
    ok:                 true,
    settled:            true,
    already_settled:    Boolean(result.alreadySettled),
    cost_deducted:      result.costDeducted,
    pool:               result.pool,
    credits_left:       result.creditsLeft,
    topup_credits_left: result.topup_creditsLeft,
    total_credits_left: result.creditsLeft + result.topup_creditsLeft,
  });
}

// ── POST /api/features/generate/release ──────────────────────────────────────
//
// Releases a pending credit hold when cancelled, timed out, or failed on canvas (0 charge).

export async function releaseGenerationHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { reservationId } = req.body as ReleaseRequest;

  if (!reservationId || typeof reservationId !== 'string' || !reservationId.trim()) {
    throw new BadRequestError('reservationId is required', 'invalid_request');
  }

  const result = await releaseHeldCredits(req.figmaUserId, reservationId.trim());
  logger.info(`[credit.controller] Released hold ${reservationId} — user ${req.figmaUserId}`);

  sendSuccess(res, {
    ok:                 true,
    released:           result.released,
    refunded:           result.refunded,
    credits_left:       result.creditsLeft,
    topup_credits_left: result.topup_creditsLeft,
    total_credits_left: result.creditsLeft + result.topup_creditsLeft,
  });
}
