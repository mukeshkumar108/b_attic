import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { claimsFromBearer } from "@/lib/voice/connectToken";
import { guidedExperienceFor, isModularFlow, loadFlowConstitution } from "@/lib/voice/connectPrompt";
import { SESSION_GUARDRAILS } from "@/lib/voice/directive";
import { personalise } from "@/lib/voice/personalise";

/**
 * Called by the voice server when a call connects (bearer = the connect token). Returns the
 * session's product context: the unchanged flow prompt as the Runtime's application_context.
 * Bluum has no chat history to join yet, so history and routing state start empty.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.VOICE_SESSION_SECRET?.trim();
  const claims = secret ? claimsFromBearer(request.headers.get("authorization"), secret) : null;
  if (!claims) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const user = await prisma.user.findUnique({ where: { id: claims.uid } });
  if (!user) {
    return NextResponse.json({ error: "user_not_found" }, { status: 404 });
  }

  const constitution = loadFlowConstitution(claims.flow, {
    displayName: (user as { displayName?: string | null }).displayName,
  });
  const directive = await personalise(claims.uid, claims.cid, claims.tz, claims.flow, {
    name: (user as { displayName?: string | null }).displayName,
    pronouns: (user as { pronouns?: string | null }).pronouns,
  });

  return NextResponse.json({
    history: [],
    session_routing: {},
    // The host's facts about this call; the voice server hands them to the Runtime as trusted context.
    trusted_context: guidedExperienceFor(claims.flow) ? { guided_experience: guidedExperienceFor(claims.flow) } : {},
    application_context: {
      context_type: "product-context-v1",
      character_constitution: [constitution, isModularFlow(claims.flow) ? null : SESSION_GUARDRAILS, directive].filter(Boolean).join("\n\n"),
    },
  });
}
