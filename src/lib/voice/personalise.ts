import { prisma } from "@/lib/prisma";
import { buildDirective } from "@/lib/voice/directive";
import { asMemoryState, expireThreads } from "@/lib/voice/memory";

/**
 * What we know about this person, as a short block for the prompt. A thread that is surfaced here is marked
 * followed_up so it is only offered once. Never blocks the call: any failure just means no personalisation.
 */
export async function personalise(
  userId: string,
  conversationId: string,
  timezone: string,
  flow: string,
  person: { name?: string | null; pronouns?: string | null }
): Promise<string | null> {
  try {
    const row = await prisma.userMemory.findUnique({ where: { userId } });
    const now = new Date();
    const memory = expireThreads(asMemoryState(row as never), now);
    const reports = await prisma.voiceSessionReport.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { createdAt: true, profile: true, voiceFeatures: true },
    });
    const directive = buildDirective(
      memory,
      reports.map((r) => ({ createdAt: r.createdAt, profile: r.profile as never, voiceFeatures: r.voiceFeatures as never })),
      now,
      timezone,
      flow,
      person
    );
    if (!directive) return null;
    if (!row) return directive.text;
    const surfaced = new Set(directive.surfacedThreadIds);
    const next = {
      ...memory,
      openThreads: memory.openThreads.map((t) => (surfaced.has(t.id) ? { ...t, status: "followed_up" as const } : t)),
      style: { ...memory.style, lastDirective: { conversationId, ruleVersion: directive.ruleVersion, applied: directive.applied, at: now.toISOString() } },
    };
    await prisma.userMemory.update({ where: { userId }, data: { openThreads: next.openThreads as never, style: next.style as never } });
    return directive.text;
  } catch (err) {
    console.error("voice context personalisation failed:", err);
    return null;
  }
}
