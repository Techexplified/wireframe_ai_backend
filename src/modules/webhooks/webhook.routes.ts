// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/webhooks/webhook.routes.ts — Payment Webhook Handler
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Receives payment confirmations from Dodo Payments
//   No authentication (webhooks can't send JWT token)
//   Instead: HMAC signature verification (Dodo secret)
//
// ROUTE MAP (mounted at /webhooks):
//   POST /dodo — Dodo Payments webhook (subscription & payment events)
//
// WEBHOOK EVENTS:
//
//   subscription.update:
//     • User completed checkout at POST /api/checkout/init
//     • Dodo charged subscription fee
//     • User upgraded from free → pro plan
//     • Server updates: user.plan = "pro"
//
//   payment.complete:
//     • User completed checkout at POST /api/checkout/topup
//     • Dodo charged for credit top-up
//     • Server updates: user.topup_credits += amount
//
//   subscription.cancel:
//     • User clicked POST /api/subscription/cancel
//     • Dodo marked subscription as canceled
//     • At end of cycle: user.plan = "free"
//
//   payment.failed:
//     • Dodo attempted to charge but failed (card expired, NSF, etc.)
//     • No state change (user keeps current plan)
//     • Server logs for debugging
//
// WEBHOOK FLOW:
//   
//   1. User completes payment in Dodo (e.g., purchases pro plan)
//   2. Dodo calls POST /webhooks/dodo with:
//      {
//        "eventId": "dodo_evt_123",
//        "event_type": "subscription.update",
//        "user_id": "dodo_user_456",
//        "subscription_id": "sub_789",
//        "plan": "pro",
//        "timestamp": "2024-01-15T12:34:56Z",
//        "signature": "hmac_signature_here"
//      }
//   
//   3. webhook.controller.ts dodoWebhookHandler receives request
//   
//   4. Step 1: Verify HMAC signature
//      • Extract signature from request (header or body)
//      • Reconstruct HMAC with DODO_WEBHOOK_SECRET
//      • Compare: if mismatch, throw 403 Forbidden
//      • Prevents attackers from faking webhooks
//   
//   5. Step 2: Check idempotency
//      • Call markEventProcessed(eventId)
//      • If return false → already processed, return 200 OK
//      • If return true → proceed with processing
//   
//   6. Step 3: Process business logic
//      • Extract event_type from request
//      • subscription.update → user.plan = "pro", save to DB
//      • payment.complete → user.topup_credits += amount, save to DB
//      • payment.failed → log to logger, no DB change
//   
//   7. Step 4: Mark as completed
//      • Call completeEventProcessed(eventId)
//      • Updates status from 'processing' → 'completed'
//      • Prevents re-processing even if Dodo retries
//   
//   8. Return 200 OK
//      • Dodo receives 200 → assumes delivery successful
//      • Dodo stops retrying
//      • If we returned 500 → Dodo would retry for 7 days
//
// IDEMPOTENCY (why important):
//   
//   Scenario: User completes checkout, server processes webhook successfully
//   But network hiccup: Dodo doesn't receive our 200 OK response
//   Dodo thinks: "Server didn't acknowledge, must have failed"
//   Dodo retries webhook after 1 minute
//   
//   Without idempotency:
//     • Webhook processed twice
//     • User charged twice for same purchase
//     • Angry customer → support ticket → refund effort
//   
//   With idempotency (this file):
//     • First webhook: eventId doesn't exist → process, insert, status='processing'
//     • Webhook processing completes: status='completed'
//     • Dodo retries with same eventId
//     • Second webhook: eventId exists, status='completed' → skip processing, return 200
//     • User charged exactly once ✓
//   
//   This is handled by utils/idempotency.ts (see that file for full details)
//
// NO AUTH REQUIRED:
//   
//   Why no Firebase JWT?
//     • Webhook is server-to-server communication
//     • Dodo server can't get Firebase token (no plugin context)
//     • Instead: use Dodo as source of truth (Dodo API signed the request)
//   
//   Security via signature:
//     • Only Dodo knows DODO_WEBHOOK_SECRET (stored in env)
//     • Only Dodo can generate valid HMAC signature
//     • Even if attacker knows endpoint URL, can't forge signature
//     • Therefore: signature verification = authentication
//
// WEBHOOK RETRY LOGIC (Dodo's behavior):
//   
//   If server returns 200 OK:
//     • Dodo marks event as delivered
//     • Stops retrying
//   
//   If server returns 5xx (500, 502, 503):
//     • Dodo assumes server down
//     • Retries exponentially: 1 min, 5 min, 30 min, 2 hours, 24 hours, etc.
//     • Retries for ~7 days total
//     • Each retry includes same eventId (idempotent)
//   
//   If server returns 4xx (400, 401, 403, 404):
//     • Dodo assumes client error (webhook invalid, endpoint removed, etc.)
//     • Stops retrying immediately
//     • Logs error for manual investigation
//   
//   For this endpoint:
//     • 200 OK if signature valid + processed
//     • 403 Forbidden if signature invalid (stop retrying, investigate)
//     • 500 Internal if database error (retry later)
//
// REQUEST/RESPONSE EXAMPLES:
//   
//   POST /webhooks/dodo
//   Headers:
//     Content-Type: application/json
//     X-Dodo-Signature: sha256=abc123...  (HMAC signature)
//   
//   Request body:
//     {
//       "eventId": "dodo_evt_abc123xyz",
//       "event_type": "subscription.update",
//       "user_id": "dodo_user_456",
//       "subscription_id": "sub_789",
//       "plan": "pro",
//       "amount_usd": 19.99,
//       "billing_cycle_start": "2024-01-15T00:00:00Z",
//       "billing_cycle_end": "2024-02-15T00:00:00Z",
//       "timestamp": "2024-01-15T12:34:56Z"
//     }
//   
//   Response (200 OK):
//     {
//       "success": true,
//       "message": "Webhook processed",
//       "eventId": "dodo_evt_abc123xyz"
//     }
//   
//   ---
//   
//   POST /webhooks/dodo (duplicate)
//   Same request as above, but Dodo is retrying (network hiccup)
//   
//   Response (200 OK) — idempotent!
//     {
//       "success": true,
//       "message": "Webhook already processed",
//       "eventId": "dodo_evt_abc123xyz"
//     }
//   
//   ---
//   
//   POST /webhooks/dodo (invalid signature)
//   Headers:
//     X-Dodo-Signature: sha256=wrong_signature_here
//   
//   Response (403 Forbidden):
//     {
//       "error": "forbidden",
//       "message": "Invalid webhook signature"
//     }
//
// FIXES APPLIED:
//   
//   Fix SEC-C-01: Webhook signature validation
//     • Validates DODO_WEBHOOK_SECRET at startup (startup.validation.ts)
//     • Verifies every webhook request (webhook.controller.ts)
//     • Prevents attackers from faking payment confirmations
//   
//   Fix NEW-I-03: Webhook idempotency
//     • Marks event as processing before business logic
//     • Completes event after logic succeeds
//     • Prevents double-charging on Dodo retries
//
// DATABASE COLLECTIONS MODIFIED:
//   
//   processed_webhooks (idempotency):
//     • Insert { eventId, status: 'processing' }
//     • Update status to 'completed' after processing
//     • Checked on retry: if status='completed', skip re-processing
//   
//   users (plan state):
//     • subscription.update: user.plan = 'pro', user.subscription_id = sub_id
//     • payment.complete: user.topup_credits += amount
//     • payment.failed: no change, just log
//
// LOGGING:
//   
//   Every webhook request logged:
//     • Request ID for correlation
//     • User ID (extracted from webhook)
//     • Event type
//     • Signature verification result (valid/invalid)
//     • Processing result (success/error)
//   
//   Examples:
//     [req:uuid-123] webhook.controller dodoWebhookHandler: received subscription.update
//     [req:uuid-123] webhook.controller dodoWebhookHandler: signature valid
//     [req:uuid-123] webhook.controller dodoWebhookHandler: processing event
//     [req:uuid-123] webhook.controller dodoWebhookHandler: updated user.plan to pro
//     [req:uuid-123] webhook.controller dodoWebhookHandler: marked event completed
//     [req:uuid-123] webhook.controller dodoWebhookHandler: responded 200 OK
//
// ERROR SCENARIOS:
//   
//   Signature invalid:
//     • throw new ForbiddenError('Invalid webhook signature')
//     • error.middleware catches, returns 403
//     • Dodo stops retrying (recognizes client error)
//   
//   Database down:
//     • markEventProcessed throws
//     • webhook.controller catches, throws 500
//     • error.middleware returns 500
//     • Dodo retries after 1 minute (waits for recovery)
//   
//   User not found:
//     • Rare (Dodo should only send webhooks for users we know)
//     • Log error, still return 200 (can't fix via retry)
//     • Manual investigation needed
//   
//   Event processing throws:
//     • markEventFailed(eventId) called (mark as failed, safe for retry)
//     • throw error
//     • error.middleware returns 500
//     • Dodo retries after 1 minute

import { Router, Request, Response, NextFunction } from 'express';
import { dodoWebhookHandler } from './webhook.controller';

const router = Router();

router.post(
  '/dodo',
  (req: Request & { rawBody?: Buffer }, res: Response, next: NextFunction) => {
    dodoWebhookHandler(req, res).catch(next);
  }
);

export default router;
