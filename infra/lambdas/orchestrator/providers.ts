// Model providers and the guarded call path (01 REQ-802, REQ-803; 03 §2.3 C; owner decision: Bedrock only today).
// The same priced models can run directly or behind the session server. `openai` and `anthropic` are named so configuration can list them
// later, but selecting them fails with an explicit "not configured" error.
//
// Every model call goes through ModelGateway.call(), which reserves the worst-case cost with the BudgetGuard
// BEFORE the provider is touched and settles the actual cost afterwards. There is no other path to a provider.
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { BudgetGuard, type Micros, type RefusalReason, type Reservation } from "./budget.ts";
import type { SessionAgent } from "./session.ts";
import type { Price, SubPass } from "./policy.ts";

export const KNOWN_PROVIDERS = ["bedrock", "openai", "anthropic"] as const;
// Session transport is selected separately and replaces the whole direct provider list.
export type ProviderName = (typeof KNOWN_PROVIDERS)[number] | "session";

export interface ModelRequest {
  agent?: SessionAgent;
  system: string;
  user: string;
  maxTokens: number;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ModelResponse {
  text: string;
  usage: ModelUsage | null;
  costMicros?: Micros;
  stopReason: string;
}

export interface ModelProvider {
  readonly name: ProviderName;
  readonly model: string;
  readonly sessionLimits?: { overhead: number; output: number };
  complete(req: ModelRequest): Promise<ModelResponse>;
}

export class ProviderNotConfiguredError extends Error {
  constructor(name: string) {
    super(`provider ${JSON.stringify(name)} is not configured (only "bedrock" is implemented)`);
    this.name = "ProviderNotConfiguredError";
  }
}

// ---------------------------------------------------------------- Bedrock (Converse)

/** The subset of the Bedrock Runtime Converse request/response this adapter uses (@aws-sdk/client-bedrock-runtime). */
export interface ConverseInput {
  modelId: string;
  system: { text: string }[];
  messages: { role: "user"; content: { text: string }[] }[];
  // maxTokens only: current Claude models on Bedrock reject sampling parameters (temperature, topP, topK) with a
  // ValidationException, so the type does not allow them. No toolConfig, no thinking, no assistant prefill either.
  inferenceConfig: { maxTokens: number };
}

export interface ConverseOutput {
  output?: { message?: { role?: string; content?: { text?: string }[] } };
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number };
}

export interface ConverseClient {
  converse(input: ConverseInput): Promise<ConverseOutput>;
}

export class BedrockProvider implements ModelProvider {
  readonly name = "bedrock" as const;
  constructor(private readonly client: ConverseClient, readonly model: string) {}

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const out = await this.client.converse({
      modelId: this.model,
      system: [{ text: req.system }],
      messages: [{ role: "user", content: [{ text: req.user }] }],
      // No tools are ever passed: the model can't fetch URLs or act; it only returns text we parse (03 §2.3 C).
      inferenceConfig: { maxTokens: req.maxTokens },
    });
    const text = (out.output?.message?.content ?? []).map((c) => c.text ?? "").join("");
    const u = out.usage;
    const n = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.ceil(v) : 0);
    const usage = u && typeof u.inputTokens === "number" && typeof u.outputTokens === "number"
      ? { inputTokens: n(u.inputTokens), outputTokens: n(u.outputTokens), cacheReadTokens: n(u.cacheReadInputTokens), cacheWriteTokens: n(u.cacheWriteInputTokens) }
      : null;
    return { text, usage, stopReason: out.stopReason ?? "unknown" };
  }
}

/**
 * True when the provider refused the request before running the model, so nothing was billed: an AWS SDK client
 * fault (HTTP 4xx such as ValidationException, AccessDeniedException, ResourceNotFoundException, ThrottlingException).
 * Anything else (5xx, timeout, network) is unknown and stays booked at the worst case.
 */
export function rejectedBeforeInference(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const o = e as { $fault?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const status = o.$metadata?.httpStatusCode;
  if (typeof status === "number") return status >= 400 && status < 500;
  return o.$fault === "client";
}

export interface ProviderDeps {
  bedrock?: () => ConverseClient;
}

/** Build the configured providers in order. Unknown or unimplemented names throw (fail closed at start-up). */
export function makeProviders(names: string[], bedrockModelId: string, deps: ProviderDeps): ModelProvider[] {
  if (names.length === 0) throw new Error("ORCHESTRATOR_PROVIDERS: at least one provider is required");
  return names.map((n) => {
    if (n === "bedrock") {
      if (!deps.bedrock) throw new ProviderNotConfiguredError("bedrock");
      return new BedrockProvider(deps.bedrock(), bedrockModelId);
    }
    if (n === "openai" || n === "anthropic") throw new ProviderNotConfiguredError(n);
    throw new Error(`ORCHESTRATOR_PROVIDERS: unknown provider ${JSON.stringify(n)}`);
  });
}

// ---------------------------------------------------------------- pricing

export const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/**
 * Upper bound on input tokens: every token covers at least one byte of UTF-8 text, so bytes + a fixed overhead for
 * the provider's message framing is a safe ceiling without calling a tokenizer.
 */
export function maxInputTokens(req: ModelRequest, overheadTokens: number): number {
  return utf8Bytes(req.system) + utf8Bytes(req.user) + overheadTokens;
}

/** Worst case in µUSD: max input tokens × the dearest input-side price + max_tokens × output price. */
export function worstCaseMicros(req: ModelRequest, price: Price, overheadTokens: number, provider?: ModelProvider): Micros {
  const inPrice = Math.max(price.input, price.cache_read, price.cache_write);
  const limits = provider?.sessionLimits;
  return Math.ceil(maxInputTokens(req, Math.max(overheadTokens, limits?.overhead ?? 0)) * inPrice
    + Math.max(req.maxTokens, limits?.output ?? 0) * price.output);
}

/** USD per million tokens = µUSD per token, so the products are already µUSD. */
export function actualMicros(u: ModelUsage, price: Price): Micros {
  return Math.ceil(u.inputTokens * price.input + u.outputTokens * price.output + u.cacheReadTokens * price.cache_read + u.cacheWriteTokens * price.cache_write);
}

// ---------------------------------------------------------------- guarded gateway

export type CallOutcome =
  | { ok: true; text: string; reserved: Micros; actual: Micros }
  | { ok: false; reason: RefusalReason | "no-price" | "sub-pass-budget" | "provider-error"; reserved: Micros; actual: Micros };

export interface CallRecord {
  call_id: string;
  sub_pass: SubPass;
  role: "reader" | "planner";
  provider: string;
  model: string;
  reserved_micros: Micros;
  actual_micros: Micros;
  outcome: string;
}

export class ModelGateway {
  readonly calls: CallRecord[] = [];
  private seq = 0;
  private readonly subSpent = new Map<SubPass, Micros>();

  constructor(
    private readonly guard: BudgetGuard,
    private readonly runId: string,
    private readonly prices: Record<string, Price>,
    private readonly overheadTokens: number,
    /** Share of the per-run ceiling each sub-pass may commit (REQ-812 partitioning, applied to spend). */
    private readonly shares: Record<SubPass, number>,
    /** Structured warnings (e.g. `budget.settle_failed`); silent by default. */
    private readonly warn: (msg: string, fields: Record<string, unknown>) => void = () => {},
  ) {}

  priceFor(p: ModelProvider): Price | undefined {
    return this.prices[`${p.name === "session" ? "bedrock" : p.name}:${p.model}`];
  }

  /** Largest worst-case cost the sub-pass may still reserve. */
  remainingFor(subPass: SubPass): Micros {
    const cap = Math.floor(this.guard.limits.runCeiling * (this.shares[subPass] ?? 0));
    return Math.max(0, cap - (this.subSpent.get(subPass) ?? 0));
  }

  get totalActual(): Micros {
    return this.calls.reduce((a, c) => a + c.actual_micros, 0);
  }

  call(provider: ModelProvider, subPass: SubPass, role: "reader" | "planner", req: ModelRequest): Promise<CallOutcome> {
    return Effect.runPromise(Effect.gen({ self: this }, function* (): Effect.gen.Return<CallOutcome, unknown> {
      const callId = `${String(++this.seq).padStart(3, "0")}-${subPass}-${role}`;
      const rec = (reserved: Micros, actual: Micros, outcome: string) =>
        this.calls.push({ call_id: callId, sub_pass: subPass, role, provider: provider.name, model: provider.model, reserved_micros: reserved, actual_micros: actual, outcome });
      const refuse = (reason: RefusalReason | "no-price" | "sub-pass-budget"): CallOutcome => {
        rec(0, 0, `refused:${reason}`);
        return { ok: false, reason, reserved: 0, actual: 0 };
      };
      const price = this.priceFor(provider);
      if (!price) return refuse("no-price");
      const worst = worstCaseMicros(req, price, this.overheadTokens, provider);
      if (worst > this.remainingFor(subPass)) return refuse("sub-pass-budget");

      const r = yield* Effect.tryPromise({ try: () => this.guard.reserve(this.runId, callId, worst), catch: (e) => e });
      if (!r.ok) return refuse(r.reason);
      this.subSpent.set(subPass, (this.subSpent.get(subPass) ?? 0) + worst);

      // Only provider failures determine billing. Ledger failures must escape without another settlement.
      const response = yield* Effect.result(Effect.tryPromise({ try: () => provider.complete(provider.name === "session" ? { ...req, agent: req.agent ?? role } : req), catch: (e) => e }));
      const actual = Result.isFailure(response)
        ? (rejectedBeforeInference(response.failure) ? 0 : worst)
        : Math.max(response.success.costMicros ?? 0, response.success.usage ? actualMicros(response.success.usage, price) : worst);
      yield* Effect.tryPromise({ try: () => this.settle(r.reservation, actual, subPass, provider), catch: (e) => e });
      if (Result.isFailure(response)) {
        rec(worst, actual, actual === 0 ? "provider-error:rejected" : "provider-error");
        return { ok: false, reason: "provider-error", reserved: worst, actual };
      }
      if (provider.name === "session" && actual > worst) {
        rec(worst, actual, "provider-error:overrun");
        return { ok: false, reason: "provider-error", reserved: worst, actual };
      }
      rec(worst, actual, actual > worst ? "ok:overrun" : "ok");
      return { ok: true, text: response.success.text, reserved: worst, actual };
    }));
  }

  private async settle(r: Reservation, actual: Micros, subPass: SubPass, provider: ModelProvider): Promise<void> {
    const settled = await this.guard.settle(r, actual);
    switch (settled.outcome) {
      case "settled":
      case "already-settled":
        this.subSpent.set(subPass, (this.subSpent.get(subPass) ?? 0) - r.amount + actual);
        return;
      case "failed":
        // The ledger still holds the worst-case reservation, so the sub-pass keeps counting it too.
        this.warn("budget.settle_failed", {
          run: r.runId, call: r.callId, sub_pass: subPass, provider: provider.name, model: provider.model,
          reserved_micros: r.amount, actual_micros: actual,
        });
        return;
    }
  }
}
