/**
 * Moves people's historical recordings off public object storage onto this server's private store, keeping their keys (user/session/turn) and dates.
 * Run inside the app container:  docker exec -i -e MODE=copy|verify|retire -w /app battic-web node - < scripts/privatise-recordings.js
 *   copy    public bucket and old Vercel links -> /data/uploads, checksummed. Changes nothing public.
 *   verify  every copy still matches its source, and a signed link plays it (including a byte range). Changes nothing.
 *   retire  removes a public-bucket original ONLY after its copy is re-checked, then confirms the old public link is gone.
 * Prints counts, and a manifest (to stdout, never into the served folder). No links are printed.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { PrismaClient } = require("@prisma/client");
const { S3Client, ListObjectsV2Command, GetObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");

const MODE = process.env.MODE || "verify";
const ROOT = process.env.LOCAL_STORAGE_DIR || "/data/uploads";
const PERSONAL = /^(voice\/(?!lessons\/)|moments\/)[A-Za-z0-9_\-./]+$/;
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");
const s3 = new S3Client({ endpoint: process.env.S3_ENDPOINT, region: "auto", forcePathStyle: true, credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY } });
const secret = process.env.VOICE_SESSION_SECRET || process.env.CLERK_SECRET_KEY;
const signed = (key) => {
  const e = Math.floor(Date.now() / 1000) + 900;
  return `${process.env.NEXT_PUBLIC_APP_URL}/api/files/${key}?e=${e}&s=${crypto.createHmac("sha256", secret).update(`file-link:${key}:${e}`).digest("base64url")}`;
};

async function bucketItems() {
  const out = [];
  let token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: process.env.S3_BUCKET, ContinuationToken: token }));
    for (const o of r.Contents || []) {
      if (PERSONAL.test(o.Key) && !o.Key.includes("..")) out.push({ key: o.Key, source: "r2", size: o.Size, etag: o.ETag.replace(/"/g, ""), at: o.LastModified });
    }
    token = r.NextContinuationToken;
  } while (token);
  return out;
}

/** Recordings the database points at on the old Vercel storage. */
async function vercelItems(db) {
  const rows = await db.$queryRawUnsafe(`select "assistantAudioUrl" as t from "VoiceTurn" union all select "responseJson"::text from "VoiceTurn" union all select "startResponseJson"::text from "VoiceSession" union all select "endResponseJson"::text from "VoiceSession"`);
  const urls = new Set();
  for (const row of rows) for (const u of String(row.t || "").match(/https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/[^"\\\s]+/g) || []) urls.add(u);
  // Once the database points at the private copies, the copy run's manifest (PRIOR=/path inside the container) says what came from there.
  if (process.env.PRIOR && fs.existsSync(process.env.PRIOR)) {
    const prior = JSON.parse(fs.readFileSync(process.env.PRIOR, "utf8").split("MANIFEST ")[1]);
    for (const item of prior) if (item.from === "vercel") urls.add(`https://bzyjqxynkdf6bejz.public.blob.vercel-storage.com/${encodeURI(item.key)}`);
  }
  return [...urls].map((url) => ({ url, key: decodeURIComponent(new URL(url).pathname.slice(1)), source: "vercel" })).filter((i) => PERSONAL.test(i.key) && !i.key.includes(".."));
}

async function bytesOf(item) {
  if (item.source === "r2") {
    const r = await s3.send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: item.key }));
    return Buffer.from(await r.Body.transformToByteArray());
  }
  const r = await fetch(item.url);
  if (!r.ok) throw new Error(`source ${r.status}`);
  item.at = new Date(r.headers.get("last-modified") || Date.now());
  const data = Buffer.from(await r.arrayBuffer());
  const length = Number(r.headers.get("content-length") || data.length);
  if (length !== data.length) throw new Error("short read");
  return data;
}

(async () => {
  const db = new PrismaClient();
  const items = [...(await bucketItems()), ...(await vercelItems(db))];
  const count = { r2: 0, vercel: 0 };
  const bad = [];
  const manifest = [];
  let played = 0;
  let removed = 0;
  let stillPublic = 0;
  for (const item of items) {
    const file = path.join(ROOT, item.key);
    try {
      const source = await bytesOf(item);
      if (item.source === "r2" && !item.etag.includes("-") && md5(source) !== item.etag) throw new Error("download does not match its checksum");
      if (MODE === "copy" && !(fs.existsSync(file) && md5(fs.readFileSync(file)) === md5(source))) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, source);
        fs.utimesSync(file, new Date(item.at), new Date(item.at));
      }
      const held = fs.readFileSync(file);
      if (md5(held) !== md5(source) || held.length !== source.length) throw new Error("copy differs");
      count[item.source]++;
      manifest.push({ key: item.key, from: item.source, bytes: held.length, md5: md5(held), recorded: new Date(item.at).toISOString() });
      if (MODE === "verify" || MODE === "retire") {
        const url = signed(item.key);
        const whole = await fetch(url);
        const body = Buffer.from(await whole.arrayBuffer());
        const part = await fetch(url, { headers: { Range: "bytes=0-1" } });
        const bare = await fetch(url.split("?")[0]);
        if (whole.status !== 200 || md5(body) !== md5(held) || part.status !== 206 || bare.status !== 404) throw new Error(`playback ${whole.status}/${part.status}/${bare.status}`);
        played++;
      }
      if (MODE === "retire" && item.source === "r2") {
        await s3.send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: item.key }));
        removed++;
        const old = await fetch(`${process.env.S3_PUBLIC_BASE_URL.replace(/\/+$/, "")}/${item.key}?nocache=${Date.now()}`);
        const plain = await fetch(`${process.env.S3_PUBLIC_BASE_URL.replace(/\/+$/, "")}/${item.key}`);
        if (old.status === 200 || plain.status === 200) stillPublic++;
      }
    } catch (error) {
      bad.push({ source: item.source, why: String(error.message || error).slice(0, 80) });
    }
  }
  console.log(JSON.stringify({ mode: MODE, found: items.length, ok: count, playedBySignedLink: played, removedPublicOriginals: removed, oldLinksStillServing: stillPublic, problems: bad.length, firstProblems: bad.slice(0, 5) }));
  console.log("MANIFEST " + JSON.stringify(manifest));
  await db.$disconnect();
})();
