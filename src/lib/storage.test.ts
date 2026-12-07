import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GET } from "@/app/api/files/[...path]/route";
import { freshLinks, isPrivate, put } from "@/lib/storage";

const read = (url: string, headers?: Record<string, string>) => {
  const parsed = new URL(url);
  const parts = parsed.pathname.replace("/api/files/", "").split("/");
  return GET(new Request(url, { headers }), { params: Promise.resolve({ path: parts }) });
};

describe("a person's recordings", () => {
  beforeAll(() => {
    process.env.LOCAL_STORAGE_DIR = mkdtempSync(path.join(tmpdir(), "store-"));
    process.env.NEXT_PUBLIC_APP_URL = "https://app.example";
    process.env.VOICE_SESSION_SECRET = "test-secret";
    // Even with a public bucket configured, a person's file does not go there.
    Object.assign(process.env, { S3_ENDPOINT: "https://s3.invalid", S3_BUCKET: "b", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s", S3_PUBLIC_BASE_URL: "https://pub.invalid" });
  });

  it("are private, while shared lesson audio is not", () => {
    expect(isPrivate("voice/user_1/session/turn-1.mp3")).toBe(true);
    expect(isPrivate("moments/user_1/1.jpg")).toBe(true);
    expect(isPrivate("voice/lessons/one.mp3")).toBe(false);
    expect(isPrivate("static/hello.mp3")).toBe(false);
  });

  it("play only through the signed link, including by byte range", async () => {
    const stored = await put("voice/user_1/s/turn-1.mp3", "0123456789", { addRandomSuffix: true });
    expect(stored.url.startsWith("https://app.example/api/files/voice/user_1/")).toBe(true);
    const ok = await read(stored.url);
    expect([ok.status, await ok.text()]).toEqual([200, "0123456789"]);
    const part = await read(stored.url, { range: "bytes=2-4" });
    expect([part.status, await part.text(), part.headers.get("content-range")]).toEqual([206, "234", "bytes 2-4/10"]);
    expect((await read(stored.url.split("?")[0])).status).toBe(404);
    expect((await read(stored.url.replace(/s=.{4}/, "s=AAAA"))).status).toBe(404);
    expect((await read(stored.url.replace(/e=\d+/, "e=1000"))).status).toBe(404);
    const around = await GET(new Request("https://app.example/x"), { params: Promise.resolve({ path: ["static", "..", ...stored.pathname.split("/")] }) });
    expect(around.status).toBe(404);
  });

  it("are signed afresh whenever a stored reply is handed out again", async () => {
    const stored = await put("voice/user_1/s/turn-2.mp3", "abc");
    const kept = stored.url.split("?")[0];
    const again = freshLinks({ turn: { assistant: { audioUrl: kept, other: "https://elsewhere.example/x.mp3" } }, list: [kept] });
    expect((await read(again.turn.assistant.audioUrl)).status).toBe(200);
    expect(again.list[0]).toBe(again.turn.assistant.audioUrl);
    expect(again.turn.assistant.other).toBe("https://elsewhere.example/x.mp3");
    expect((await read(kept)).status).toBe(404);
  });
});
