// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/ai/ai.controller.ts — AI Generation Handler (Streaming + Credit Settlement)
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Express handler for POST /api/features/generate/start endpoint
//   Orchestrates: credit reservation → OpenRouter streaming → telemetry → credit settlement
//   Ensures: at-most-once credit charging, mid-stream refunds, client disconnect handling
//
// ENTRY POINT:
//   POST /api/features/generate/start
//   Middleware stack BEFORE this handler:
//     1. authMiddleware (attaches req.planState, req.figmaUserId)
//     2. aiRateLimitMiddleware (enforces free: 1/30s, pro: 3/10s)
//     3. aiQuotaMiddleware (enforces free: 50k/day, pro: 500k/day)
//     4. aiBudgetMiddleware (enforces per-request cap: free $0.10, pro $0.80)
//   So by the time startGenerationHandler is called:
//     • User is authenticated (figmaUserId set)
//     • User passed rate limit check
//     • User passed daily quota check
//     • Estimated cost fits per-request budget
//     • req._aiComplexity contains complexity scoring (score, tokenBudget)
//
// CREDIT RESERVATION FLOW (prevents double-charging):
//   
//   Problem:
//     • AI generation consumes variable tokens (actual = unknown until after completion)
//     • We estimate tokens upfront (complexity scoring), but estimate might be wrong
//     • If we deduct estimated credits upfront then find actual cost is lower: user overpaid
//     • If we deduct estimated credits upfront then find actual cost is higher: user underpaid
//   
//   Solution: Atomic Credit Reservation + Deferred Settlement
//     1. Reserve: Deduct estimated cost from user's balance (atomic transaction)
//        • DB insert: credit_reservations { reservationId, userId, amount: 5, status: 'reserved' }
//        • DB update: users.topup_credits -= 5 (or plan_credits)
//        • Prevents: user generating multiple times beyond their balance
//     2. Generate: Call OpenRouter API (streaming)
//        • OpenRouter streams HTML + token counts
//        • ai.telemetry.ts counts actual tokens as they flow
//     3. Settle: After stream ends, update with actual cost
//        • DB update: credit_reservations { status: 'completed', actual_cost: 4.8 }
//        • No further credit changes (actual cost already deducted)
//        • Prevents: double-charging (reserved amount already deducted)
//     4. Refund: If generation fails, add credits back
//        • Client calls POST /api/features/generate/refund { reservationId }
//        • DB update: credit_reservations { status: 'refunded' }
//        • DB update: users.topup_credits += 5 (restore)
//        • Prevents: lost credits on error
//
// FLOW OVERVIEW (startGenerationHandler):
//   
//   1. PARSE REQUEST
//      • Extract: prompt, device, style, fidelity, model, maxTokens from req.body
//      • Example: { prompt: "Dashboard", device: "desktop", style: "modern" }
//   
//   2. MODEL RESOLUTION
//      • Free users: always use DEFAULT_MODEL (gpt-5.6-luna)
//      • Pro users: use requested model or route based on complexity
//      • Compute cost: MODEL_CREDIT_COST[resolvedModelKey] (1-3 credits)
//   
//   3. VALIDATION
//      • Check: user has active plan (if free, fail if credits=0)
//      • Check: user has enough credits (credits + topup_credits >= cost)
//      • Check: prompt is non-empty string
//      • If any check fails: throw error (async caught by error.middleware)
//   
//   4. RESERVE CREDITS
//      • Call: reserveCredits(figmaUserId, cost)
//      • Returns: { success, reservationId, creditsLeft, pool }
//      • If fails: throw 403 (insufficient credits)
//      • If succeeds: credits are now frozen (reserved)
//   
//   5. PREPARE OPTIONS
//      • Build: GenerateOptions with prompt, device, style, _complexity, _plan
//      • Set: temperature = 0.3 (stable, not client-supplied 0.7)
//      • Set: _complexity = complexity scoring from middleware
//   
//   6. CALL OPENROUTER
//      • Call: callOpenRouterStream(opts, plan)
//      • OpenRouter API: POST https://openrouter.ai/api/v1/chat/completions
//      • Receive: stream (Transform) + telemetryPromise
//      • If fails: refund, throw 502
//   
//   7. SEND SSE HEADERS
//      • HTTP 200 OK
//      • Content-Type: text/event-stream (Server-Sent Events)
//      • Headers:
//        - X-Credits-Deducted: cost (what was reserved)
//        - X-Credit-Pool: 'topup' | 'plan' (which pool charged)
//        - X-Reservation-Id: UUID (client uses for refund)
//        - X-Model-Used: actual model name
//        - X-Credits-Left: updated balance
//   
//   8. SETUP DISCONNECT HANDLER
//      • res.on('close') fires if client closes connection mid-stream
//      • Example: user closes Figma plugin while generation in progress
//      • Action: cancel OpenRouter stream + refund via safeRefund()
//   
//   9. PIPE STREAM TO RESPONSE
//      • res.pipe(streamResult.stream)
//      • OpenRouter HTML chunks → Server-Sent Events → client
//      • Client receives: event: token, data: <html>...</html>
//   
//   10. ERROR HANDLER (stream.on('error'))
//       • If stream errors (network, OpenRouter error, etc.)
//       • Action: refund via safeRefund('stream_error')
//       • End response: res.end()
//   
//   11. COMPLETION HANDLER (stream.on('finish'))
//       • After stream ends (all HTML sent)
//       • Await: telemetryPromise (resolves with actual token counts)
//       • Compute: actual cost in USD
//       • Settle: mark reservation as completed
//       • Log: telemetry (model, tokens, cost, timing)
//       • Update: daily quota usage (incrementDailyTokenUsage)
//   
//   12. RESPONSE COMPLETE
//       • Client has full HTML wireframe
//       • Server has settled credits
//       • Analytics logged
//
// CRITICAL GUARDS (prevent credit loss):
//   
//   streamSettled flag (line 89):
//     • Tracks whether this stream has been handled (refund or settle)
//     • Prevents: double-refund if disconnect + error both fire
//     • Prevents: settle-after-refund (idempotent)
//   
//   safeRefund function (line 93):
//     • Checks streamSettled before refunding
//     • Logs reason ("client_disconnect", "stream_error", "OpenRouter call failed")
//     • Awaits refundCredits (adds credits back to user)
//     • Ignores refund errors (don't throw, just log)
//   
//   safeSettle function (line 99):
//     • Checks streamSettled before settling
//     • Awaits settleReservation (marks status='completed')
//     • Ignores settle errors (don't throw, just log)
//   
//   Stream error handler (line 165):
//     • fires if OpenRouter returns error or connection drops
//     • Calls safeRefund('stream_error')
//   
//   Disconnect handler (line 158):
//     • fires if res.on('close') (client closed connection)
//     • Cancels OpenRouter stream (stop receiving from API)
//     • Calls safeRefund('client_disconnect')
//
// MODEL RESOLUTION & COST CALCULATION:
//   
//   Why complex?
//     • Different models have different costs (gpt-5.6-luna more expensive than deepseek)
//     • Free users can't access expensive models
//     • Cost must be known BEFORE calling OpenRouter (to reserve credits)
//   
//   Steps:
//     1. Parse req.body.model (may be undefined, may be invalid)
//     2. If plan='free': force to DEFAULT_MODEL (gpt-5.6-luna)
//     3. If plan='pro': use requested model OR route based on complexity
//     4. Look up MODEL_MAP[modelKey] → OpenRouter model ID
//     5. Call resolveModel(modelId, complexity, plan) → returns OpenRouter ID
//     6. Find MODEL_CREDIT_COST[modelKey] → cost in credits (1-3)
//     7. Use cost for credit reservation
//   
//   Example (free user):
//     • Client sends: { model: "deepseek-v4-pro", ... }
//     • Handler: plan='free' → force DEFAULT_MODEL_KEY
//     • Resolves to: gpt-5.6-luna
//     • Cost: 1 credit
//   
//   Example (pro user, high complexity):
//     • Client sends: { model: undefined, ... } (no preference)
//     • Complexity score: 8 (complex wireframe)
//     • Handler: resolveModel(default, 8, 'pro') → might route to gpt-5.6-luna
//     • Cost: 2 credits
//
// STREAMING PROTOCOL (Server-Sent Events):
//   
//   Client:
//     EventSource es = new EventSource('/api/features/generate/start?...')
//     es.addEventListener('token', (event) => {
//       // event.data = '<div>...</div>' (HTML chunk)
//       appendToUI(event.data)
//     })
//   
//   Server:
//     res.write(":connection established\
//   \
//   ")  // Initial SSE ping
//     res.write("event: token\
//   data: <div>...</div>\
//   \
//   ")  // First chunk
//     res.write("event: token\
//   data: <p>More content</p>\
//   \
//   ")  // Next chunk
//     res.write("event: end\
//   data: {\\"status\\":\\"success\\"}\
//   \
//   ")  // Final event
//     res.end()  // Close connection
//   
//   ai.service.ts wraps OpenRouter stream to inject SSE formatting
//   ai.telemetry.ts counts tokens while transforming SSE
//
// ERROR HANDLING (always refund on error):
//   
//   1. OpenRouter API unavailable
//      • Catch: try-catch at line 126
//      • Action: safeRefund('OpenRouter call failed')
//      • Throw: 502 BadGatewayError
//      • Client receives: 502 + error message
//   
//   2. Stream error (network drops mid-generation)
//      • Catch: stream.on('error') handler line 165
//      • Action: safeRefund('stream_error')
//      • Client receives: partial HTML + connection closes
//      • Client calls: POST /api/features/generate/refund
//   
//   3. Client disconnect (user closes Figma)\
//      • Catch: res.on('close') handler line 158
//      • Action: cancel stream + safeRefund('client_disconnect')
//      • OpenRouter stream stopped (don't waste compute)
//      • Client calls: POST /api/features/generate/refund (optional)
//   
//   4. Invalid request (no prompt, bad device)
//      • Catch: validation at line 76
//      • Action: throw BadRequestError
//      • Client receives: 400 + error message
//      • Credits: not reserved (error before reservation)
//   
//   5. Insufficient credits (user has 0 credits, needs 2)
//      • Catch: validation at lines 52, 79
//      • Action: throw ForbiddenError
//      • Client receives: 403 + error message + showTopup=true
//      • Credits: not reserved (error before reservation)
//
// TELEMETRY & LOGGING:
//   
//   Pre-generation (line 110):
//     • logUsage(figmaUserId, 'generate_wireframe', cost, pool, reservationId, prompt[:80])
//     • Fires non-blocking (don't wait for result)
//     • Records: intent to generate, user, cost, prompt preview
//   
//   Post-generation (line 167):
//     • logAiRequest({
//         model, promptTokens, completionTokens, reasoningTokens, totalTokens,
//         estimatedCostUSD, finishReason, durationMs,
//         complexityScore, tokenBudget, timestamp
//       })
//     • Records: actual generation results
//     • Used for: analytics, model performance tracking, cost validation
//   
//   Daily quota update (line 177):
//     • incrementDailyTokenUsage(figmaUserId, totalTokens)
//     • Updates: daily_token_quotas collection
//     • Used by: aiQuotaMiddleware for next request
//   
//   Warning: output truncated (line 179)
//     • If finishReason='length': OpenRouter hit max_tokens
//     • Means: HTML generation was cut off mid-element
//     • Action: log warning (user might see broken HTML)
//   
//   Info: generation complete (line 182)
//     • Summary: model, credits, cost, tokens, timing
//     • Example: "Done — model: gpt-5.6-luna, credits: 2, usd: $0.012, tokens: 145+1234+0r, finish: stop, 2134ms"
//
// FIXES APPLIED:
//   
//   AI-H-01: Mid-stream errors always refund
//     • Issue: Stream error → credits lost (no refund)
//     • Fix: stream.on('error') → safeRefund('stream_error') always
//     • Location: line 165
//   
//   AI-H-03: Client disconnect cancels OpenRouter + refunds
//     • Issue: Client closes connection → OpenRouter keeps running (wastes compute)
//     • Issue: Stream frozen → credits lost (no refund)
//     • Fix: res.on('close') → cancelStream() + safeRefund('client_disconnect')
//     • Location: line 158
//   
//   CREDIT-C-01: Uses reservationId for all refunds
//     • Issue: Client could refund arbitrary amounts ("refund me 1000 credits")
//     • Fix: All refunds use reservationId → server looks up exact amount
//     • Location: line 155 (X-Reservation-Id header)
//   
//   C-01: Cost based on resolved model
//     • Issue: Free user requests expensive model → costs more
//     • Fix: Free users always use DEFAULT_MODEL (same cost)
//     • Location: line 42
//   
//   C-03: Uses DEFAULT_MODEL_KEY properly
//     • Issue: Inconsistent model key usage
//     • Fix: All references use DEFAULT_MODEL_KEY constant
//     • Location: line 42
//   
//   C-04: Passes reasoningTokens to cost calculation
//     • Issue: Cost calculation ignored reasoningTokens
//     • Fix: computeCostUSD(model, promptTokens, completionTokens, reasoningTokens)
//     • Location: line 169
//

import { Request, Response } from 'express';
import { holdCredits, claimBatchVariantHold, releaseHeldCredits } from '../credits/credit.service';
import { callOpenRouterStream, generateAiImage } from './ai.service';
import { logAiRequest, computeCostUSD } from './ai.telemetry';
import { incrementDailyTokenUsage } from './middleware/ai.quota.middleware';
import { resolveModel } from './ai.router';
import { GenerateOptions } from './ai.types';
import { ForbiddenError, BadRequestError, BadGatewayError } from '../../utils/errors';
import { logger } from '../../utils/logger';
import {
  MODEL_CREDIT_COST,
  CREDIT_COST_GENERATE,
  DEFAULT_MODEL_KEY,
  MODEL_MAP,
  DEFAULT_MODEL,
} from '../../config/constants';

// ── POST /api/features/generate/start & /chat/edit ───────────────────────────

export async function startGenerationHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { plan, isActive, credits, topup_credits } = req.planState;
  const figmaUserId = req.figmaUserId;

  const {
    prompt,
    device              = 'desktop',
    style               = 'minimal',
    fidelity            = 'high',
    model               = DEFAULT_MODEL_KEY,
    maxTokens,
    mode                = 'generate',
    layoutCount         = 1,
    layoutVariant       = 'single',
    parentReservationId,
    currentHtml,
    secondaryHtml,
    chatHistory,
    memoryRules,
  } = req.body as Partial<GenerateOptions>;

  // Pro gate for 3-layout batches
  if ((layoutCount === 3 || parentReservationId) && plan === 'free') {
    throw new ForbiddenError(
      'Generating 3 layouts at once is available on the Pro plan.',
      'plan_required'
    );
  }

  // Enforce free tier model restriction: Only GPT 5.6 Luna is available on free trial
  const requestedModel  = plan === 'free' ? DEFAULT_MODEL_KEY : model;
  const rawModel        = MODEL_MAP[requestedModel] ?? (requestedModel.includes('/') ? requestedModel : DEFAULT_MODEL);
  const resolvedModelId = resolveModel(rawModel, req._aiComplexity?.score ?? 0, plan);
  const resolvedModelKey = Object.entries(MODEL_MAP).find(([, v]) => v === resolvedModelId)?.[0] ?? requestedModel;
  const cost = MODEL_CREDIT_COST[resolvedModelKey] ?? CREDIT_COST_GENERATE;

  // Guard: plan access (allow non-expiring top-up credits even after plan expires)
  if (!isActive && credits === 0 && topup_credits === 0) {
    throw new ForbiddenError(
      'An active plan is required to generate wireframes. Please upgrade.',
      'plan_required'
    );
  }

  const isSiblingVariant = Boolean(parentReservationId);

  // Guard: pre-check credit balance (sibling variants B/C share the 1-credit batch hold)
  if (!isSiblingVariant && credits + topup_credits < cost) {
    throw new ForbiddenError(
      plan === 'free'
        ? 'No credits remaining. Please upgrade to a plan.'
        : `Not enough credits. ${modelDisplayName(resolvedModelKey)} costs ${cost} credit${cost > 1 ? 's' : ''} and you have ${credits + topup_credits} remaining.`,
      'insufficient_credits',
      isActive
    );
  }

  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new BadRequestError('prompt is required and must be a non-empty string', 'invalid_request');
  }

  let reservationId = '';
  if (isSiblingVariant && parentReservationId) {
    if (layoutVariant !== 'B' && layoutVariant !== 'C') {
      throw new BadRequestError('Invalid sibling layoutVariant; expected B or C.', 'invalid_request');
    }
    const claimed = await claimBatchVariantHold(figmaUserId, parentReservationId, layoutVariant);
    if (!claimed) {
      throw new ForbiddenError('Invalid or expired 3-layout batch reservation.', 'invalid_batch');
    }
    reservationId = parentReservationId;
  } else {
    const actionLabel = mode === 'chat' ? 'chat_refine' : mode === 'mix' ? 'mix_layouts' : 'generate_wireframe';
    const hold = await holdCredits(figmaUserId, cost, {
      action: actionLabel,
      promptSnippet: prompt.slice(0, 80),
      layoutCount: layoutCount === 3 ? 3 : 1,
    });
    if (!hold.success) {
      throw new ForbiddenError(
        plan === 'free'
          ? 'No credits remaining. Please upgrade to a plan.'
          : `Not enough credits. ${modelDisplayName(resolvedModelKey)} costs ${cost} credit${cost > 1 ? 's' : ''}.`,
        'insufficient_credits',
        isActive
      );
    }
    reservationId = hold.reservationId;
  }

  // Track whether stream aborted/released before finish; settlement happens later via /generate/confirm
  let streamFinished = false;
  let streamReleased = false;

  const safeRelease = async (reason: string) => {
    if (streamFinished || streamReleased) return;
    streamReleased = true;
    logger.info(`[ai.controller] Releasing hold ${reservationId} — reason: ${reason}`);
    await releaseHeldCredits(figmaUserId, reservationId).catch((e) =>
      logger.warn('[ai.controller] Release failed:', e)
    );
  };

  const opts: GenerateOptions = {
    prompt: prompt.trim(),
    device,
    style,
    fidelity,
    model,
    maxTokens,
    temperature:  0.3,   // Fix AI-M-01: override client-sent 0.7 — use stable server default
    mode,
    layoutCount:  layoutCount === 3 ? 3 : 1,
    layoutVariant,
    currentHtml,
    secondaryHtml,
    chatHistory,
    memoryRules,
    _complexity:  req._aiComplexity,
    _plan:        plan,
  };

  // Call OpenRouter — get telemetry-wrapped stream + cancel function
  let streamResult: Awaited<ReturnType<typeof callOpenRouterStream>>;
  try {
    streamResult = await callOpenRouterStream(opts, plan);
  } catch (err: unknown) {
    await safeRelease('OpenRouter call failed');
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error('[ai.controller] OpenRouter call failed:', errMsg);
    throw new BadGatewayError(errMsg, 'ai_error');
  }

  // Send SSE headers before any data — balance stays unchanged until /generate/confirm
  res.setHeader('Content-Type',         'text/event-stream');
  res.setHeader('Cache-Control',        'no-cache');
  res.setHeader('Connection',           'keep-alive');
  res.setHeader('X-Credit-Mode',        'deferred');
  res.setHeader('X-Credit-Cost',        String(isSiblingVariant ? 0 : cost));
  res.setHeader('X-Credits-Deducted',   '0');
  res.setHeader('X-Credit-Pool',        'deferred');
  res.setHeader('X-Reservation-Id',     reservationId);
  res.setHeader('X-Model-Used',         streamResult.model);
  res.setHeader('X-Complexity-Score',   String(streamResult.complexityScore));
  res.setHeader('X-Token-Budget',       String(streamResult.tokenBudget));
  res.setHeader('X-Credits-Left',       String(credits + topup_credits));
  res.flushHeaders();

  // Fix AI-H-03: Client disconnect → cancel OpenRouter stream + release hold
  res.on('close', async () => {
    if (!res.writableEnded && !streamFinished) {
      logger.info(`[ai.controller] Client disconnected mid-stream — cancelling and releasing hold for ${figmaUserId}`);
      if (streamResult.cancelStream) streamResult.cancelStream();
      await safeRelease('client_disconnect');
    }
  });

  // Pipe the SSE stream to the response
  streamResult.stream.pipe(res);

  // Fix AI-H-01: Stream error → always release hold via reservationId
  streamResult.stream.on('error', async (err: Error) => {
    logger.error('[ai.controller] Stream error:', err.message);
    await safeRelease('stream_error');
    if (!res.writableEnded) res.end();
  });

  // Stream complete — log telemetry; keep hold active until client calls /generate/confirm after canvas placement
  streamResult.stream.on('finish', async () => {
    streamFinished = true;
    if (!res.writableEnded) res.end();

    try {
      const telemetry = await streamResult.telemetryPromise;

      // Fix C-04: Pass reasoningTokens to computeCostUSD
      const realCostUSD = computeCostUSD(
        streamResult.model,
        telemetry.promptTokens,
        telemetry.completionTokens,
        telemetry.reasoningTokens
      );

      logAiRequest({
        figmaUserId,
        model:            streamResult.model,
        promptTokens:     telemetry.promptTokens,
        completionTokens: telemetry.completionTokens,
        reasoningTokens:  telemetry.reasoningTokens,
        totalTokens:      telemetry.totalTokens,
        estimatedCostUSD: realCostUSD,
        finishReason:     telemetry.finishReason,
        durationMs:       telemetry.durationMs,
        complexityScore:  streamResult.complexityScore,
        tokenBudget:      streamResult.tokenBudget,
        timestamp:        new Date(),
      }).catch((e) => logger.warn('[ai.controller] Telemetry log failed:', e));

      incrementDailyTokenUsage(figmaUserId, telemetry.totalTokens)
        .catch((e) => logger.warn('[ai.controller] Daily quota update failed:', e));

      if (telemetry.finishReason === 'length') {
        logger.warn(
          `[ai.controller] Truncated output — model: ${streamResult.model}, tokens: ${telemetry.totalTokens}/${streamResult.tokenBudget}, user: ${figmaUserId}`
        );
      }

      logger.info(
        `[ai.controller] Streamed (awaiting confirm) — model: ${streamResult.model}, hold: ${reservationId}, usd: $${realCostUSD.toFixed(5)}, tokens: ${telemetry.promptTokens}+${telemetry.completionTokens}+${telemetry.reasoningTokens}r, finish: ${telemetry.finishReason}, ${telemetry.durationMs}ms`
      );
    } catch (err) {
      logger.warn('[ai.controller] Post-stream processing error:', err);
    }
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const MODEL_DISPLAY_NAMES: Record<string, string> = {
  'gpt-5-6-luna':      'GPT-5.6 Luna',
  'deepseek-v4-pro':   'DeepSeek V4 Pro',
  'gemini-3-7':        'Gemini 3.7 Flash',
  'kimi-2-6':          'Kimi K2',
  'gpt-4o':            'GPT-4o',
};

function modelDisplayName(modelKey: string): string {
  return MODEL_DISPLAY_NAMES[modelKey] || modelKey;
}

// ── POST /api/features/image/generate ─────────────────────────────────────────
// Lightweight authenticated endpoint that turns an HTML <img> alt/prompt into
// an AI-generated raster image (base64 dataUrl) via OpenRouter. Includes a
// per-user 60s burst cap so generating multiple cards per wireframe never hits
// the 1-req/30s wireframe generation rate limiter.

const _imageBurstMap = new Map<string, number[]>();
const IMAGE_BURST_WINDOW_MS = 60_000;

export async function generateImageHandler(
  req: Request,
  res: Response
): Promise<void> {
  const figmaUserId = req.figmaUserId;
  const plan = req.planState?.plan || 'free';
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  const width  = typeof req.body?.width === 'number' ? req.body.width : undefined;
  const height = typeof req.body?.height === 'number' ? req.body.height : undefined;
  const context = typeof req.body?.context === 'string' ? req.body.context.trim() : undefined;

  if (!prompt) {
    throw new BadRequestError('prompt is required and must be a non-empty string', 'invalid_request');
  }

  // Per-user sliding window burst limit (free: 40/min, pro: 120/min)
  const now = Date.now();
  const limit = plan === 'pro' ? 120 : 40;
  const prev = (_imageBurstMap.get(figmaUserId) || []).filter(ts => now - ts < IMAGE_BURST_WINDOW_MS);
  if (prev.length >= limit) {
    res.status(429).json({
      success: false,
      error: 'rate_limit_exceeded',
      message: 'Too many image requests in one minute. Please wait a moment.',
    });
    return;
  }
  prev.push(now);
  _imageBurstMap.set(figmaUserId, prev);

  try {
    const img = await generateAiImage({ prompt, width, height, context });
    res.status(200).json({
      success: true,
      dataUrl: img.dataUrl,
      base64: img.base64,
      contentType: img.contentType,
      model: img.model,
      aspectRatio: img.aspectRatio,
      cached: img.cached,
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.warn(`[ai.controller] Image generation failed: ${errMsg}`);
    throw new BadGatewayError(errMsg, 'image_generation_failed');
  }
}
