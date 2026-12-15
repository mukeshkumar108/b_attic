import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AuthError } from "@/lib/auth/requireUser";
import { requireVoiceUser } from "@/lib/auth/requireVoiceUser";
import { voiceErrorResponse } from "@/lib/voice/errors";
import { VOICE_CONNECT_FLOWS } from "@/lib/voice/connectToken";
import { personalise } from "@/lib/voice/personalise";
import { endRuntimeConversation, RuntimeUnavailableError, runtimeTextTurn } from "@/lib/runtime/textTurn";

/**
 * POST /api/bluum/chat: one typed turn of an ordinary conversation with Bluum, answered by the shared Runtime with the same
 * understanding of the person as the spoken sessions. The app keeps the conversation (it sends the recent messages back each turn);
 * `end: true` closes it so the Runtime consolidates it straight away.
 */
const schema = z.object({
  conversationId: z.string().min(8).max(100),
  text: z.string().max(8000).default(""),
  flow: z.enum(VOICE_CONNECT_FLOWS).default("daytime"),
  timezone: z.string().min(1).max(64).optional().nullable(),
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(8000) })).max(80).default([]),
  end: z.boolean().default(false),
});

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  try {
    const { user } = await requireVoiceUser(request);
    const parsed = schema.safeParse(await request.json());
    if (!parsed.success) return voiceErrorResponse(400, "validation_error", parsed.error.issues[0].message, false);
    const { conversationId, flow, history, end } = parsed.data;
    const text = parsed.data.text.trim();

    if (end) {
      await endRuntimeConversation({ userId: user.id, conversationId, history });
      return NextResponse.json({ ended: true });
    }
    if (!text) return voiceErrorResponse(400, "validation_error", "text is required.", false);

    const person = user as { timezone?: string | null; displayName?: string | null; pronouns?: string | null };
    const timezone = parsed.data.timezone && validTimezone(parsed.data.timezone) ? parsed.data.timezone : person.timezone || "UTC";
    const directive = await personalise(user.id, conversationId, timezone, flow, { name: person.displayName, pronouns: person.pronouns });
    const { reply } = await runtimeTextTurn({
      userId: user.id,
      conversationId,
      turnId: `${conversationId}-${randomUUID()}`,
      text,
      history,
      flow,
      timezone,
      displayName: person.displayName,
      directive,
    });
    return NextResponse.json({ reply });
  } catch (err) {
    if (err instanceof AuthError) return voiceErrorResponse(err.statusCode, "unauthorized", err.message, false);
    if (err instanceof RuntimeUnavailableError) return voiceErrorResponse(503, "llm_provider_error", "Bluum could not answer just now. Try again.", true);
    console.error("POST /api/bluum/chat error:", err);
    return voiceErrorResponse(500, "internal_error", "Internal server error", true);
  }
}
