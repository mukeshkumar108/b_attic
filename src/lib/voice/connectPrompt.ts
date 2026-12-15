import { fillTemplate, loadPromptMdStrict } from "@/lib/llm/openrouter";
import { getFirstReflectionPromptBindingFromTrack } from "@/lib/voice/promptRegistry";
import type { VoiceConnectFlow } from "@/lib/voice/connectToken";

/** Flows built from shared modules (kernel + product + the flow's own text + rules). The earlier flows below keep their single prompt files. */
export const MODULAR_FLOWS = ["onboarding", "morning", "daytime", "evening", "ten_things"] as const;
export type ModularFlow = (typeof MODULAR_FLOWS)[number];
export const isModularFlow = (flow: string): flow is ModularFlow => (MODULAR_FLOWS as readonly string[]).includes(flow);

const MODULE_DIR = "src/lib/llm/prompts/modules";
const moduleText = (name: string) => loadPromptMdStrict(`${MODULE_DIR}/${name}.md`).trim();

/**
 * Flows whose arc the shared Runtime carries as a guided experience (declared in the Runtime's Bloom definition, see Runtime
 * records R-016). The app only says which experience to start; the stages, transitions and progress are the Runtime's, so a
 * spoken start and a typed continuation are one experience. For these flows the flow's own module is not sent (the arc would
 * be carried twice).
 */
export const GUIDED_EXPERIENCE_FOR_FLOW: Partial<Record<string, string>> = { onboarding: "welcome" };
export const guidedExperienceFor = (flow: string): string | null => GUIDED_EXPERIENCE_FOR_FLOW[flow] ?? null;

export function composeModularPrompt(flow: ModularFlow): string {
  const own = guidedExperienceFor(flow) ? [] : [moduleText(flow)];
  return [moduleText("kernel"), moduleText("product"), ...own, moduleText("rules")].join("\n\n");
}

const IDENTITY_KERNEL_PATH = "src/lib/llm/prompts/voice_identity_kernel_v1.md";
const DEMO_MAIN_PATH = "src/lib/llm/prompts/voice_demo_main_v1.md";

/**
 * The flow prompts were written for the push-to-talk pipeline, which parsed a `REPLY:` line and a `STATE:` JSON block out
 * of every answer. In a streaming call everything the model writes is spoken, so a model that follows that format would
 * read "REPLY" and the JSON aloud (and the app would show it). Nothing in the streaming path reads those fields, so the
 * section is dropped when the prompt is sent; the prompt files themselves stay as they are.
 */
export function stripOutputContract(markdown: string): string {
  return markdown.replace(/^## OUTPUT FORMAT[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m, "").replace(/\n{3,}/g, "\n\n");
}

/**
 * The existing Bluum flow prompt for a streaming session, with the old output contract removed. The Runtime receives it as
 * the product's character constitution; the phone never supplies instruction text.
 */
export function loadFlowConstitution(
  flow: VoiceConnectFlow,
  params: { displayName?: string | null } = {}
): string {
  if (isModularFlow(flow)) return composeModularPrompt(flow);
  switch (flow) {
    case "first_reflection_day0":
      return stripOutputContract(loadPromptMdStrict(getFirstReflectionPromptBindingFromTrack("day0").templatePath));
    case "first_reflection_core":
      return stripOutputContract(loadPromptMdStrict(getFirstReflectionPromptBindingFromTrack("core").templatePath));
    case "voice_demo": {
      // The demo template is a per-turn prompt; fill the turn-specific slots empty for a session.
      const template = loadPromptMdStrict(DEMO_MAIN_PATH);
      return fillTemplate(template, {
        IDENTITY_KERNEL: loadPromptMdStrict(IDENTITY_KERNEL_PATH),
        MODE: "pre_activity",
        TRANSCRIPT: "",
        HISTORY: "",
        ACTIVITY_RESULT: "",
        NAME: params.displayName?.trim() || "",
      });
    }
  }
}
