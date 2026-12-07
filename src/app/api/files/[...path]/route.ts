/**
 * GET /api/files/<path> — serves objects kept on this server (src/lib/storage.ts).
 * A person's own files (isPrivate) are served only through a signed link that has not expired.
 * Byte ranges are honoured: phone audio players ask for them.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { isPrivate, linkIsValid, resolveLocalPath } from "@/lib/storage";

const TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".json": "application/json",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

export async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path: parts } = await ctx.params;
  const key = parts.join("/");
  const full = resolveLocalPath(key);
  // The rule is applied to where the file really is, so "static/../voice/..." gets no free pass.
  const real = full ? path.relative(resolveLocalPath("") as string, full).split(path.sep).join("/") : "";
  if (!full || real !== key) return new Response("Not found", { status: 404 });
  const secret = isPrivate(real);
  if (secret) {
    const query = new URL(req.url).searchParams;
    if (!linkIsValid(real, query.get("e"), query.get("s"))) return new Response("Not found", { status: 404 });
  }
  let data: Buffer;
  try {
    data = await fs.readFile(full);
  } catch {
    return new Response("Not found", { status: 404 });
  }
  const headers: Record<string, string> = {
    "Content-Type": TYPES[path.extname(full).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": secret ? "private, max-age=300" : "public, max-age=3600",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, data.length - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
    if (start >= data.length || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${data.length}` } });
    }
    return new Response(new Uint8Array(data.subarray(start, end + 1)), {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${data.length}` },
    });
  }
  return new Response(new Uint8Array(data), { headers });
}
