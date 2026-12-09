// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/ai/ai.types.ts — AI Generation Types
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   TypeScript interfaces for AI generation workflow
//   Covers generation request, complexity scoring, stream telemetry, and OpenRouter integration
//
// TYPE HIERARCHY:
//   
//   Client sends: GenerateOptions
//                 ↓
//   Middleware computes: ComplexityResult (appends to _complexity field)
//                 ↓
//   Service processes: GenerateOptions + ComplexityResult
//                 ↓
//   OpenRouter API called: returns Stream + telemetry
//                 ↓
//   Stream piped to: Express response (Server-Sent Events)
//                 ↓
//   Final result: StreamTelemetry (token counts, timing, finish reason)
//
// GENERATION REQUEST (GenerateOptions):
//   
//   Field breakdown:
//   
//   prompt (string, required):
//     • User's wireframe description
//     • Example: "Dashboard with sidebar, 3 cards showing metrics"
//     • Length: typically 20-200 characters
//     • Used to complexity score (longer = more complex)
//     • Passed directly to OpenRouter in system prompt
//   
//   device (string, required):
//     • Target device: "desktop" | "tablet" | "mobile"
//     • Affects layout instructions in system prompt
//     • Affects complexity scoring (mobile = fewer columns)
//     • Desktop typically higher complexity than mobile
//   
//   style (string, required):
//     • Design aesthetic: "modern" | "minimal" | "glassmorphism" | "dark" | etc.
//     • Passed to OpenRouter in system prompt
//     • Affects token consumption (some styles need more detail)
//   
//   fidelity (string, optional, default "medium"):
//     • Output quality: "low" | "medium" | "high"
//     • Affects max_tokens budget in OpenRouter call
//     • Affects complexity scoring (high fidelity = larger token budget)
//   
//   model (string, optional, default from constants.ts):
//     • Which AI model to use: "gpt-5.6-luna" | "deepseek-v4-pro" | "gemini-3.7"
//     • If not provided, ai.service.ts routes based on complexity and plan
//     • Free plan: uses cheaper model (deepseek)
//     • Pro plan: uses better model (gpt-5.6-luna) or user's selection
//   
//   maxTokens (number, optional):
//     • Caller's hard limit on output length
//     • Overrides computed tokenBudget from complexity
//     • Used if caller wants stricter limit (e.g., "keep it short")
//   
//   temperature (number, optional, default 0.7):
//     • Randomness: 0.0 (deterministic) to 1.0 (creative)
//     • Affects HTML variety (0 = always same output, 1 = always different)
//     • 0.7 = good balance (creative but consistent)
//   
//   _complexity (ComplexityResult, optional, internal):
//     • PRE-COMPUTED by aiBudgetMiddleware
//     • Contains complexity score, token budget, section count
//     • Set BEFORE hitting ai.controller
//     • Avoids duplicate complexity scoring (middleware scored it already)
//     • Marked with underscore to signal: internal field, don't set in client request
//   
//   _plan (string, optional, internal):
//     • User's subscription plan ("free" | "pro")
//     • Set by authMiddleware or aiBudgetMiddleware
//     • Used in ai.service.ts for model routing
//     • Marked with underscore to signal: internal field
//
// COMPLEXITY SCORING (ComplexityResult):
//   
//   Computed by ai.complexity.ts middleware
//   Runs BEFORE budget check (estimates if request is too expensive)
//   
//   Fields:
//   
//   score (1-10 integer):
//     • Estimated complexity of generated wireframe
//     • 1 = single component (button, input field)
//     • 3 = simple layout (hero + footer)
//     • 5 = moderate layout (sidebar + content)
//     • 7 = complex layout (multi-section dashboard)
//     • 10 = highly complex (e-commerce with many components)
//     • Used to: prevent users requesting excessively complex designs
//   
//   sectionCount (integer):
//     • Estimated number of major sections in wireframe
//     • Example: "Dashboard with sidebar" = 2 sections
//     • Example: "E-commerce product page with reviews" = 5+ sections
//     • More sections = higher complexity
//   
//   promptLength (integer):
//     • Character count of user's prompt
//     • Longer prompts = more detail = more tokens needed
//     • Used to: predict token consumption
//   
//   device (string):
//     • Echoes user's device choice (for logging)
//     • Desktop prompts typically higher complexity than mobile
//   
//   tokenBudget (integer):
//     • Recommended max_tokens for this request
//     • Computed as: baseTokens + (complexity * tokensPerComplexityLevel)
//     • Example: score=5 → tokenBudget=1500
//     • Example: score=8 → tokenBudget=2500
//     • Passed to aiBudgetMiddleware to check against per-request cap
//     • Passed to ai.controller to set OpenRouter max_tokens
//
// STREAM TELEMETRY (StreamTelemetry):
//   
//   Computed AFTER generation completes (from OpenRouter response)
//   Filled by ai.telemetry.ts (intercepts stream end)
//   Used for: credit settlement, quality analytics, cost tracking
//   
//   Fields:
//   
//   promptTokens (integer):
//     • Tokens consumed by system prompt + user input
//     • Example: system="You are...", user="Dashboard" → ~50 tokens
//   
//   completionTokens (integer):
//     • Tokens generated by model (HTML output)
//     • Example: complex wireframe → ~1200 tokens
//   
//   reasoningTokens (integer):
//     • Tokens used for reasoning (if model has reasoning phase)
//     • Typical models: 0 (no reasoning)
//     • DeepSeek R1: may use 50-200 tokens for reasoning
//   
//   totalTokens (integer):
//     • Sum: promptTokens + completionTokens + reasoningTokens
//     • This is what gets counted against daily quota
//     • This is what gets charged as credits
//   
//   finishReason (enum):
//     • "stop" = model finished normally (completed wireframe)
//     • "length" = max_tokens hit (output truncated)
//     • "content_filter" = model refused (safety filter triggered)
//     • "error" = OpenRouter error (shouldn't happen, but possible)
//     • "unknown" = couldn't determine (shouldn't happen)
//   
//   durationMs (integer):
//     • Wall-clock time from OpenRouter API call to completion
//     • Example: gpt-5.6-luna → ~2000ms
//     • Example: deepseek-v4-pro → ~3000ms
//     • Used for: performance monitoring, SLA tracking
//   
//   model (string):
//     • Which model actually generated (may differ from request if routed)
//     • Example: user requested "gpt-5.6-luna", but routed to "deepseek" for cost
//     • Used for: analytics (which models used, which perform best)
//   
//   complexityScore (integer, 1-10):
//     • The complexity score estimated pre-request
//     • Echoed back in telemetry for comparison with actual tokens
//     • Used for: validate scoring accuracy (estimate vs. actual)
//   
//   tokenBudget (integer):
//     • The token budget estimated pre-request
//     • Echoed back in telemetry
//     • Comparison: tokenBudget=1500 vs. totalTokens=1234 (accuracy: 82%)
//     • Used for: improve future complexity scoring
//
// OPENROUTER STREAM RESULT (OpenRouterStreamResult):
//   
//   Returned by openRouter API call
//   Contains: stream + telemetry promise
//   Allows: client receives HTML while telemetry is still collecting
//   
//   Fields:
//   
//   stream (Transform stream):
//     • Node.js Transform stream wrapping OpenRouter response
//     • Passes through OpenRouter tokens
//     • Counts tokens as they flow (intercepts all data)
//     • Maintains compatibility with Express res.pipe()
//     • Client sees: Server-Sent Events with HTML chunks
//   
//   telemetryPromise (Promise<StreamTelemetry>):
//     • Resolves AFTER stream ends (all tokens received)
//     • Resolves with: total tokens, timing, finish reason
//     • Used by ai.controller to: settle credit reservation
//     • If stream is piped to Express res:
//       - Client starts receiving HTML immediately
//       - telemetryPromise resolves in background
//       - After resolve: credits deducted, analytics logged
//   
//   modelUsed (string, optional):
//     • Actual model used by OpenRouter
//     • May differ from request if routed/scaled
//
// FLOW EXAMPLE (entire generation):
//   
//   1. Client POSTs /api/features/generate/start
//      {
//        prompt: "Dashboard with sidebar and cards",
//        device: "desktop",
//        style: "modern"
//      }
//   
//   2. ai.complexity.ts middleware:
//      • Analyzes prompt length (30 chars)
//      • Analyzes device (desktop = higher complexity)
//      • Computes: score=6, sectionCount=3, tokenBudget=1800
//      • Appends: _complexity = { score: 6, sectionCount: 3, tokenBudget: 1800 }
//   
//   3. aiBudgetMiddleware:
//      • Checks: tokenBudget (1800) <= per-request cap ($0.80 equivalent)
//      • If OK: proceed. If not: throw 402 Payment Required
//   
//   4. ai.controller.ts startGenerationHandler:
//      • Reserves 6 credits (based on complexity score)
//      • Calls ai.service.generateWithStream(opts)
//   
//   5. ai.service.ts:
//      • Routes model: user didn't specify → pick gpt-5.6-luna (pro plan)
//      • Calls OpenRouter API with:
//        - model: "openrouter/auto" or specific model
//        - max_tokens: opts._complexity.tokenBudget (1800)
//        - system prompt: "You generate HTML wireframes..."
//        - user message: "Dashboard with sidebar..."
//      • OpenRouter returns stream + usage
//   
//   6. ai.telemetry.ts:
//      • Wraps stream in Transform (token counting)
//      • Passes through HTML chunks
//      • After stream ends: computes totalTokens, finishReason
//      • Returns telemetryPromise
//   
//   7. ai.controller pipes stream to Express response:
//      • HTTP 200 OK
//      • Content-Type: text/event-stream
//      • SSE data: {type: "token", content: "<html>..."}
//   
//   8. ai.controller awaits telemetryPromise:
//      • Gets actual token count (1234 tokens)
//      • Settles credit reservation: 6 → 1.2 (based on actual cost)
//      • Refunds: 6 - 1.2 = 4.8 credits (rounded up to 5)
//   
//   9. Credit updated, analytics logged, request complete

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface MemoryRule {
  label: string;
  value: string;
}

export interface GenerateOptions {
  prompt: string;
  device: string;
  style: string;
  fidelity?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  mode?: 'generate' | 'chat' | 'mix';
  layoutCount?: 1 | 3;
  layoutVariant?: 'single' | 'A' | 'B' | 'C';
  parentReservationId?: string;
  currentHtml?: string;
  secondaryHtml?: string;
  chatHistory?: ChatTurn[];
  memoryRules?: MemoryRule[];
  /** Pre-computed by aiBudgetMiddleware — avoids double-scoring in the service */
  _complexity?: ComplexityResult;
  /** Plan string passed through for model routing */
  _plan?: string;
}

// ─── Complexity Scoring ───────────────────────────────────────────────────────

export interface ComplexityResult {
  score: number;        // 1 (single component) to 10 (full multi-section layout)
  sectionCount: number;
  promptLength: number;
  device: string;
  tokenBudget: number;  // recommended max_tokens for this request
}

// ─── Stream Telemetry ─────────────────────────────────────────────────────────

export interface StreamTelemetry {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  finishReason: 'stop' | 'length' | 'content_filter' | 'error' | 'unknown';
  durationMs: number;
  model: string;
  complexityScore: number;
  tokenBudget: number;
}

// ─── OpenRouter Stream Result ─────────────────────────────────────────────────

import { Transform } from 'stream';

export interface OpenRouterStreamResult {
  /** Telemetry-intercepting passthrough stream — pipe this to Express res */
  stream: Transform;
  /** Resolves with telemetry after the stream fully ends */
  telemetryPromise: Promise<StreamTelemetry>;
  /** Actual OpenRouter model used (may differ from user selection after routing) */
  model: string;
  complexityScore: number;
  tokenBudget: number;
  /** Fix AI-H-03: Aborts the active upstream OpenRouter request if client disconnects */
  cancelStream?: () => void;
}
