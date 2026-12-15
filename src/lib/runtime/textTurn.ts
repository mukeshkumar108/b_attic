import { guidedExperienceFor, isModularFlow, loadFlowConstitution } from "@/lib/voice/connectPrompt";
import { SESSION_GUARDRAILS } from "@/lib/voice/directive";
import type { VoiceConnectFlow } from "@/lib/voice/connectToken";

/**
 * A typed conversation with Bluum, carried by the shared Companion Runtime: the same companion ("bloom"), the same person id
 * and the same flow constitution the streaming voice path uses, so what is understood about the person in a spoken session is
 * there in a text conversation later, and the other way round. The Runtime keeps the durable understanding (Cortex notes);
 * this module only shapes the request and reads the reply.
 */

export interface TextHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface RuntimeTextTurnInput {
  userId: string;
  conversationId: string;
  turnId: string;
  text: string;
  history: TextHistoryMessage[];
  flow: VoiceConnectFlow;
  timezone: string;
  displayName?: string | null;
  /** The per-person directive (open threads, habits) already built by `personalise`, or null. */
  directive?: string | null;
  now?: Date;
}

export const MAX_HISTORY_MESSAGES = 40;

/** The product's character constitution for a flow, exactly as the voice context route builds it. */
export function buildApplicationContext(flow: VoiceConnectFlow, displayName: string | null | undefined, directive: string | null | undefined) {
  const constitution = loadFlowConstitution(flow, { displayName });
  return {
    context_type: "product-context-v1",
    character_constitution: [constitution, isModularFlow(flow) ? null : SESSION_GUARDRAILS, directive].filter(Boolean).join("\n\n"),
  };
}

export function buildTurnPayload(input: RuntimeTextTurnInput) {
  const at = (input.now ?? new Date()).toISOString();
  const history = input.history
    .filter((m) => m.content.trim())
    .slice(-MAX_HISTORY_MESSAGES)
    .map((m, i) => ({ id: `${input.conversationId}-h${i}`, role: m.role, content: m.content, created_at: at }));
  return {
    contract_version: "v1",
    turn_id: input.turnId,
    conversation_id: input.conversationId,
    companion_id: "bloom",
    current_sanitized_message: input.text,
    message_parts: [{ type: "text", text: input.text }],
    canonical_history: history,
    trusted_user_context: {
      user_id: input.userId,
      timezone: input.timezone,
      medium: "mobile_text",
      ...(guidedExperienceFor(input.flow) ? { guided_experience: guidedExperienceFor(input.flow) } : {}),
    },
    medium: "mobile_text",
    application_context: buildApplicationContext(input.flow, input.displayName, input.directive),
  };
}

export class RuntimeUnavailableError extends Error {}

export async function runtimeTextTurn(input: RuntimeTextTurnInput, fetchImpl: typeof fetch = fetch): Promise<{ reply: string }> {
  const base = process.env.COMPANION_RUNTIME_URL?.trim().replace(/\/$/, "");
  const key = process.env.COMPANION_RUNTIME_PRODUCT_KEY?.trim();
  if (!base || !key) throw new RuntimeUnavailableError("The companion runtime is not configured.");
  const response = await fetchImpl(`${base}/v1/turns`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Companion-Runtime-Key": key },
    body: JSON.stringify(buildTurnPayload(input)),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new RuntimeUnavailableError(`The companion runtime answered ${response.status}.`);
  const body = (await response.json()) as { assistant_message?: unknown };
  const reply = typeof body.assistant_message === "string" ? body.assistant_message.trim() : "";
  if (!reply) throw new RuntimeUnavailableError("The companion runtime returned no reply.");
  return { reply };
}

/** Tell the Runtime a conversation is over so it consolidates what was said now rather than waiting for idle time. Best effort. */
export async function endRuntimeConversation(
  params: { userId: string; conversationId: string; history: TextHistoryMessage[] },
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const base = process.env.COMPANION_RUNTIME_URL?.trim().replace(/\/$/, "");
  const key = process.env.COMPANION_RUNTIME_PRODUCT_KEY?.trim();
  if (!base || !key) return;
  const at = new Date().toISOString();
  await fetchImpl(`${base}/v1/conversations/${encodeURIComponent(params.conversationId)}/end`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Companion-Runtime-Key": key },
    body: JSON.stringify({
      user_id: params.userId,
      companion_id: "bloom",
      canonical_history: params.history.map((m, i) => ({ id: `${params.conversationId}-e${i}`, role: m.role, content: m.content, created_at: at })),
    }),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined);
}
