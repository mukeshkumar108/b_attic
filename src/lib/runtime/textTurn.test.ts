import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTurnPayload, endRuntimeConversation, MAX_HISTORY_MESSAGES, RuntimeUnavailableError, runtimeTextTurn } from "@/lib/runtime/textTurn";

const base = { userId: "u_1", conversationId: "conv-12345678", turnId: "t1", text: "my dog Biscuit hates the vacuum", history: [], flow: "daytime" as const, timezone: "Europe/London" };

afterEach(() => { delete process.env.COMPANION_RUNTIME_URL; delete process.env.COMPANION_RUNTIME_PRODUCT_KEY; });

describe("a typed turn to the shared Runtime", () => {
  it("names the bloom companion, the same person id as voice, and the flow constitution", () => {
    const p = buildTurnPayload(base);
    expect(p.companion_id).toBe("bloom");
    expect(p.trusted_user_context.user_id).toBe("u_1");
    expect(p.medium).toBe("mobile_text");
    expect(p.application_context.context_type).toBe("product-context-v1");
    expect(p.application_context.character_constitution.length).toBeGreaterThan(500);
  });

  it("keeps only the most recent messages and drops empty ones", () => {
    const history = Array.from({ length: 70 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: i === 3 ? "  " : `m${i}` }));
    const p = buildTurnPayload({ ...base, history });
    expect(p.canonical_history.length).toBe(MAX_HISTORY_MESSAGES);
    expect(p.canonical_history.at(-1)?.content).toBe("m69");
  });

  it("adds the per-person directive to the constitution", () => {
    const p = buildTurnPayload({ ...base, directive: "OPEN THREAD: the interview on Friday" });
    expect(p.application_context.character_constitution).toContain("OPEN THREAD: the interview on Friday");
  });

  it("refuses cleanly when the Runtime is not configured", async () => {
    await expect(runtimeTextTurn(base)).rejects.toBeInstanceOf(RuntimeUnavailableError);
  });

  it("sends the product key and returns the reply", async () => {
    process.env.COMPANION_RUNTIME_URL = "http://rt:8080/";
    process.env.COMPANION_RUNTIME_PRODUCT_KEY = "k".repeat(32);
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ assistant_message: " Hello. " }) });
    const out = await runtimeTextTurn(base, f as unknown as typeof fetch);
    expect(out.reply).toBe("Hello.");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("http://rt:8080/v1/turns");
    expect((init as RequestInit).headers).toMatchObject({ "X-Companion-Runtime-Key": "k".repeat(32) });
  });

  it("treats a failed or empty answer as unavailable", async () => {
    process.env.COMPANION_RUNTIME_URL = "http://rt:8080";
    process.env.COMPANION_RUNTIME_PRODUCT_KEY = "k".repeat(32);
    await expect(runtimeTextTurn(base, vi.fn().mockResolvedValue({ ok: false, status: 500 }) as unknown as typeof fetch)).rejects.toBeInstanceOf(RuntimeUnavailableError);
    await expect(runtimeTextTurn(base, vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as unknown as typeof fetch)).rejects.toBeInstanceOf(RuntimeUnavailableError);
  });

  it("ending a conversation never throws", async () => {
    process.env.COMPANION_RUNTIME_URL = "http://rt:8080";
    process.env.COMPANION_RUNTIME_PRODUCT_KEY = "k".repeat(32);
    await expect(endRuntimeConversation({ userId: "u", conversationId: "c", history: [] }, vi.fn().mockRejectedValue(new Error("down")) as unknown as typeof fetch)).resolves.toBeUndefined();
  });
});

describe("guided experiences", () => {
  it("the onboarding flow starts the welcome experience and is not sent twice", () => {
    const p = buildTurnPayload({ ...base, flow: "onboarding" as const });
    expect(p.trusted_user_context).toMatchObject({ guided_experience: "welcome" });
    const daytime = buildTurnPayload(base);
    expect(daytime.trusted_user_context).not.toHaveProperty("guided_experience");
    expect(p.application_context.character_constitution.length).toBeLessThan(daytime.application_context.character_constitution.length + 4000);
  });
});
