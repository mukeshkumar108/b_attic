import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

/**
 * Architecture ratchet (Runtime rule 10, "products consume shared intelligence"). A product repository holds purpose,
 * character, configuration, content and interface; understanding of the person, memory, attention and conversation
 * belong to the shared Runtime. These lists are the LEGACY sites that still call a model provider directly or keep
 * their own memory. They may only shrink: a new file that does either fails here. To add behaviour, call the Runtime
 * (src/lib/runtime/textTurn.ts) or declare an experience in the Runtime's product definition.
 */
const DIRECT_PROVIDER_ALLOWED = new Set([
  "src/lib/bluum/coaching.ts", // reflection scoring and safety gate (structured evaluators, not conversation)
  "src/lib/llm/openrouter.ts",
  "src/lib/voice/connectPrompt.ts", // prompt file loading helpers only
  "src/lib/voice/demoFlow.ts", // legacy push-to-talk flows, retired when clients move to the streaming and chat paths
  "src/lib/voice/firstReflectionDay0Flow.ts",
  "src/lib/voice/onboardingFlow.ts",
  "src/lib/voice/reflectionCoreFlow.ts",
  "src/lib/voice/service.ts",
]);

const OWN_MEMORY_ALLOWED = new Set([
  "src/app/api/bluum/summaries/route.ts",
  "src/app/api/bluum/voice/rate/route.ts",
  "src/app/api/bluum/voice/research/route.ts",
  "src/app/api/voice/memory/route.ts",
  "src/app/api/voice/session-report/route.ts",
  "src/lib/voice/personalise.ts",
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

const files = sourceFiles("src");
const using = (re: RegExp) => files.filter((f) => re.test(readFileSync(f, "utf8"))).sort();

describe("products consume shared intelligence", () => {
  it("no new file calls a model provider directly", () => {
    const found = using(/@\/lib\/llm\/openrouter|callOpenRouter/).filter((f) => !DIRECT_PROVIDER_ALLOWED.has(f));
    expect(found, "call the shared Runtime instead (src/lib/runtime/textTurn.ts)").toEqual([]);
  });

  it("no new file keeps its own memory of the person", () => {
    const found = using(/prisma\.userMemory|prisma\.userSummary/).filter((f) => !OWN_MEMORY_ALLOWED.has(f));
    expect(found, "memory is the Runtime's and Cortex's; send facts as trusted context").toEqual([]);
  });

  it("the legacy lists only contain files that still exist and still do it", () => {
    for (const f of DIRECT_PROVIDER_ALLOWED) expect(files, `${f} is gone: remove it from the list`).toContain(f);
    for (const f of OWN_MEMORY_ALLOWED) expect(files, `${f} is gone: remove it from the list`).toContain(f);
  });
});
