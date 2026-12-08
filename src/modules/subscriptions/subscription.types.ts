// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/subscriptions/subscription.types.ts — Subscription Status Contract Types
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   TypeScript contract defining the subscription status payload returned to the Figma plugin.
//
// CONTRACT FIELDS:
//   • plan: Current active plan tier ("free" | "pro")
//   • isActive: Boolean indicating if subscription or trial is valid and not expired
//   • credits: Monthly allocated credits
//   • topup_credits: Non-expiring purchased credit balance
//   • total_credits: Combined usable credit pool (credits + topup_credits)
//   • days_left: Remaining days until subscription renewal or trial expiry
//   • subscription_cancelled: True if auto-renewal was turned off by user
//   • show_upgrade / show_topup / show_renew: UI guidance flags for client modal state
//   • last_payment_attempt: Last Dodo payment outcome metadata (used for instant user feedback)

export interface SubscriptionStatusResponse {
  plan: string;
  isActive: boolean;
  credits: number;
  topup_credits: number;
  total_credits: number;
  days_left: number;
  subscription_ends_at: string | null;
  subscription_cancelled: boolean;
  show_upgrade: boolean;
  show_topup: boolean;
  show_renew: boolean;
  is_trial: boolean;
  last_payment_attempt?: {
    payment_id?: string;
    status: 'failed' | 'succeeded';
    error_code?: string;
    error_message?: string;
    failed_at?: string;
  } | null;
}
