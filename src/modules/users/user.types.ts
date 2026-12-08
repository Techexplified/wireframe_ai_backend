// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/users/user.types.ts — User & Plan State Types
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   TypeScript interfaces for user subscription state
//   Covers: plan type, credits, subscription lifecycle, Dodo integration
//
// DISTINCTION: UserDoc vs. PlanState
//   
//   UserDoc (raw database document):
//     • Stored in MongoDB users collection
//     • Contains: all user fields (plan, firebaseUid, figmaUserId, credits, subscription_id, etc.)
//     • Defined in config/user.model.ts (avoids circular imports)
//     • Used internally by: database layer, admin queries
//   
//   PlanState (computed business view):
//     • Derived from UserDoc + PLAN_CONFIG (constants)
//     • Contains: high-level, user-facing plan info
//     • Computed by: auth.middleware.ts when loading user
//     • Attached to: req.planState (passed through all handlers)
//     • Used by: controllers, rate limit middleware, budget middleware
//     • Exposed to: client (in GET /api/subscription/status)
//   
//   Why separate?
//     • UserDoc: low-level, database-centric (exact fields, types)
//     • PlanState: high-level, business-centric (computed properties, derived values)
//     • Example: UserDoc has plan='pro', PlanState computes days_left=15 (based on subscription_ends_at)
//
// PLAN STATE (PlanState interface):
//   
//   Computed at: auth.middleware.ts loadOrCreateUser() function
//   Attached to: req.planState
//   Accessed by: all route handlers
//   Sent to: client in subscription/status endpoint
//   
//   Fields:
//   
//   plan (PlanId: 'free' | 'pro'):
//     • User's subscription tier
//     • 'free': default plan, limited credits, rate limits
//     • 'pro': paid plan, more credits, no rate limits
//     • Set by: auth.middleware when user is created (defaults to 'free')
//     • Changed by: webhook (subscription.update from Dodo)
//   
//   isActive (boolean):
//     • Whether user's subscription is currently active
//     • true = subscription is active (user can use pro features)
//     • false = subscription is inactive or canceled
//     • Computed: plan='pro' AND subscription_ends_at > now() AND !subscription_cancelled
//     • Used by: requireProMiddleware (gate pro-only endpoints)
//     • Example: user upgraded 3 months ago, isActive=true
//     • Example: user canceled 2 months ago, isActive=false (waits for billing cycle end)
//   
//   credits (integer):
//     • User's remaining plan credits from subscription
//     • Free plan: 50k tokens per day (from FREE_TRIAL_CREDITS)
//     • Pro plan: 500k tokens per day (from PLAN_CONFIG.pro.monthly_credits)
//     • Reset: monthly on billing date
//     • Source: UserDoc.plan_credits field in DB
//     • Can be 0 (if user used all monthly credits)
//     • Doesn't include topup credits (separate field)
//     • Example: user has 10k/500k pro credits left
//   
//   topup_credits (integer):
//     • User's additional credits from top-up purchases
//     • Purchased via POST /api/checkout/topup
//     • Never expire (permanent until consumed)
//     • Free plan: can't buy topup (no topup button shown)
//     • Pro plan: can buy topup packages (100, 500, 1000 credits)
//     • Source: UserDoc.topup_credits field in DB
//     • Example: user bought 200 topup credits
//   
//   days_left (integer):
//     • Days remaining until subscription ends
//     • Only meaningful if plan='pro' and isActive=true
//     • Computed: (subscription_ends_at - now()) / 86400 seconds
//     • Example: user subscribed 25 days ago, days_left=5 (30-day billing cycle)
//     • Used in: UI to show renewal date ("Plan renews in 5 days")
//     • If days_left < 3: show "Renews soon" warning
//     • If days_left <= 0: isActive=false (not anymore)
//   
//   subscription_ends_at (Date | null):
//     • ISO 8601 timestamp when current billing cycle ends
//     • null = no subscription (plan='free' or newly canceled)
//     • Example: '2024-02-15T23:59:59Z' (ends Feb 15)
//     • Set by: webhook (subscription.update from Dodo)
//     • Used by: PlanState computation (to calculate days_left)
//     • Used by: backend to expire user's plan (daily cleanup job)
//   
//   subscription_cancelled (boolean, optional):
//     • Whether user has canceled subscription
//     • true = user clicked "cancel subscription" (downgrade requested)
//     • false/undefined = subscription still active or not relevant
//     • Set by: webhook (subscription.cancel from Dodo)
//     • Lifecycle: user cancels → subscription_cancelled=true
//                 → system waits until subscription_ends_at
//                 → at subscription_ends_at: user.plan='free'
//     • Why wait? Dodo allows pro access until end of billing period
//     • Example: user cancels on Feb 1, subscription_ends_at=Feb 15
//                user stays pro until Feb 15, then downgraded to free
//   
//   dodo_subscription_id (string | null, optional):
//     • Subscription ID from Dodo Payments system
//     • null = user is free plan (no Dodo subscription)
//     • Set by: webhook (subscription.update from Dodo)
//     • Format: 'sub_abc123...' (Dodo's ID format)
//     • Used by: POST /api/subscription/cancel endpoint
//               (looks up subscription via this ID to cancel)
//     • Used by: POST /api/subscription/reactivate endpoint
//               (looks up subscription via this ID to reactivate)
//     • Never shown to client (internal only)
//   
//   last_payment_attempt (PaymentAttemptInfo | null, optional):
//     • Record of last payment attempt (successful or failed)
//     • null = no payment attempts
//     • Fields:
//       { timestamp: Date,
//         amount_usd: number,
//         status: 'success' | 'failed',
//         error_code?: string,
//         card_last4?: string }
//     • Updated by: webhook (payment.complete or payment.failed from Dodo)
//     • Used for: debugging payment issues ("Why didn't my subscription work?")
//     • Used for: analytics (track payment failure rate)
//     • Shown in admin dashboard (not to regular users)
//
// PLAN STATE LIFECYCLE (subscription flow):
//   
//   Step 1: New user signup
//     • User opens Figma plugin for first time
//     • auth.middleware creates UserDoc:
//       { firebaseUid, figmaUserId, plan: 'free', plan_credits: 50k, topup_credits: 0, ... }
//     • PlanState computed:
//       { plan: 'free', isActive: false, credits: 50k, topup_credits: 0, days_left: -1, ... }
//   
//   Step 2: User upgrades to pro
//     • User clicks "Upgrade" button in plugin
//     • Redirects to POST /api/checkout/init
//     • Server creates Dodo checkout session
//     • Client redirects to Dodo checkout URL
//     • User enters payment info, completes purchase
//     • Dodo sends webhook: POST /webhooks/dodo { event_type: 'subscription.update', ... }
//     • webhook.controller updates UserDoc:
//       { plan: 'pro', dodo_subscription_id: 'sub_123', subscription_ends_at: '2024-02-15T...', ... }
//     • PlanState recomputed:
//       { plan: 'pro', isActive: true, days_left: 30, ... }
//   
//   Step 3: User buys topup credits
//     • User is pro, has 10k/500k credits left, wants more
//     • User clicks "Buy Credits" button in plugin
//     • Redirects to POST /api/checkout/topup?credits=100
//     • Server creates Dodo checkout for topup package
//     • Dodo sends webhook: POST /webhooks/dodo { event_type: 'payment.complete', credits: 100 }
//     • webhook.controller updates UserDoc:
//       { topup_credits: topup_credits + 100 }
//     • PlanState recomputed:
//       { topup_credits: 100, ... }
//   
//   Step 4: Subscription renews (auto-billing)
//     • Day 30 of subscription (Feb 15)
//     • Dodo attempts to auto-charge user's card
//     • If successful: Dodo sends webhook { event_type: 'subscription.update' }
//       • subscription_ends_at updated to '2024-03-15T...'
//       • plan_credits reset to 500k
//       • topup_credits unchanged (permanent)
//     • If failed: Dodo sends webhook { event_type: 'payment.failed' }
//       • User's plan doesn't change (can keep using until subscription_ends_at)
//       • last_payment_attempt logged
//       • Dodo retries for ~7 days
//   
//   Step 5: User cancels subscription
//     • User clicks "Cancel Plan" in settings
//     • POST /api/subscription/cancel called
//     • Dodo marks subscription as canceled
//     • Dodo sends webhook { event_type: 'subscription.cancel' }
//     • webhook.controller updates UserDoc:
//       { subscription_cancelled: true }
//     • User stays pro until subscription_ends_at (Feb 15)
//     • PlanState: { plan: 'pro', isActive: true, subscription_cancelled: true }
//     • On Feb 16 (after subscription_ends_at):
//       • Daily cleanup job runs
//       • Finds UserDoc where plan='pro' AND subscription_ends_at < now
//       • Updates: plan='free', dodo_subscription_id=null
//       • PlanState: { plan: 'free', isActive: false, days_left: -1 }
//   
//   Step 6: User reactivates subscription
//     • User canceled on Feb 1, still pro until Feb 15
//     • User clicks "Reactivate" before Feb 15
//     • POST /api/subscription/reactivate called
//     • Dodo resumes subscription billing
//     • Dodo sends webhook { event_type: 'subscription.update' }
//     • webhook.controller updates UserDoc:
//       { subscription_cancelled: false, subscription_ends_at: '2024-03-15T...' }
//     • PlanState: { plan: 'pro', isActive: true, subscription_cancelled: false }
//     • Subscription continues as if never canceled
//
// COMPUTED PROPERTIES EXAMPLE:
//   
//   UserDoc in MongoDB:
//     {
//       firebaseUid: 'user_123',
//       figmaUserId: 'figma_456',
//       plan: 'pro',
//       plan_credits: 250000,
//       topup_credits: 100,
//       dodo_subscription_id: 'sub_789',
//       subscription_ends_at: ISODate('2024-02-15T23:59:59Z'),
//       subscription_cancelled: false,
//       last_payment_attempt: {
//         timestamp: ISODate('2024-01-15T12:34:56Z'),
//         amount_usd: 19.99,
//         status: 'success'
//       }
//     }
//   
//   PlanState computed (at 2024-01-20T00:00:00Z):
//     {
//       plan: 'pro',
//       isActive: true,  // pro AND !cancelled AND ends_at > now
//       credits: 250000,
//       topup_credits: 100,
//       days_left: 26,   // (2024-02-15 - 2024-01-20) / 86400
//       subscription_ends_at: Date('2024-02-15T23:59:59Z'),
//       subscription_cancelled: false,
//       dodo_subscription_id: 'sub_789',
//       last_payment_attempt: { ... }
//     }
//   
//   Used by:
//     • authMiddleware: attaches to req.planState
//     • subscriptionController: returns in GET /status response
//     • aiRateLimitMiddleware: checks plan to determine rate limit
//     • requireProMiddleware: checks isActive to gate pro endpoints
//     • aiBudgetMiddleware: checks credits to determine per-request cap
//

import { PlanId } from '../../config/constants';
import { PaymentAttemptInfo } from '../../config/user.model';
export type { UserDoc } from '../../config/database';

export interface PlanState {
  plan: PlanId;
  isActive: boolean;
  credits: number;
  topup_credits: number;
  days_left: number;
  subscription_ends_at: Date | null;
  subscription_cancelled?: boolean;
  dodo_subscription_id?: string | null;
  last_payment_attempt?: PaymentAttemptInfo | null;
}
