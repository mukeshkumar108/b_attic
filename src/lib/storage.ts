/**
 * Object storage behind S3-compatible env vars, with local disk as the fallback.
 * Replaces @vercel/blob. API mirrors the subset that was used: put() and list().
 *
 * S3 mode (all required): S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_PUBLIC_BASE_URL
 *   (S3_REGION optional, default "auto" for Cloudflare R2). Objects are served from S3_PUBLIC_BASE_URL.
 * Local mode (default): files under LOCAL_STORAGE_DIR (default ./.data/uploads), served by /api/files/*,
 *   public URL base = LOCAL_STORAGE_PUBLIC_BASE_URL or NEXT_PUBLIC_APP_URL.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";

export interface StoredObject {
  url: string;
  pathname: string;
}

export interface ListedObject extends StoredObject {
  uploadedAt: Date;
}

type PutBody = Blob | ArrayBuffer | Uint8Array | Buffer | string;

function s3Config() {
  const endpoint = process.env.S3_ENDPOINT?.trim();
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim();
  const publicBase = process.env.S3_PUBLIC_BASE_URL?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey || !publicBase) {
    return null;
  }
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    publicBase: publicBase.replace(/\/+$/, ""),
    region: process.env.S3_REGION?.trim() || "auto",
  };
}

let cachedClient: { key: string; client: S3Client } | null = null;
function s3Client(cfg: NonNullable<ReturnType<typeof s3Config>>): S3Client {
  const key = `${cfg.endpoint}|${cfg.bucket}|${cfg.accessKeyId}`;
  if (!cachedClient || cachedClient.key !== key) {
    cachedClient = {
      key,
      client: new S3Client({
        endpoint: cfg.endpoint,
        region: cfg.region,
        forcePathStyle: true,
        credentials: {
          accessKeyId: cfg.accessKeyId,
          secretAccessKey: cfg.secretAccessKey,
        },
      }),
    };
  }
  return cachedClient.client;
}

function localDir(): string {
  return path.resolve(process.env.LOCAL_STORAGE_DIR?.trim() || "./.data/uploads");
}

export function resolveLocalPath(pathname: string): string | null {
  const root = localDir();
  const full = path.resolve(root, pathname);
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

function localPublicBase(): string {
  const base =
    process.env.LOCAL_STORAGE_PUBLIC_BASE_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    "";
  return `${base.replace(/\/+$/, "")}/api/files`;
}

/**
 * What belongs to one person (their spoken sessions, their pictures) is never put in the public bucket. It is kept on
 * this server and handed out as a link that is signed and stops working. voice/lessons/ is shared content and stays public.
 */
export function isPrivate(key: string): boolean {
  return /^(voice\/(?!lessons\/)|moments\/)/.test(key);
}

export const PRIVATE_LINK_SECONDS = 3600;

function signature(key: string, expires: number): string {
  const secret = process.env.VOICE_SESSION_SECRET?.trim() || process.env.CLERK_SECRET_KEY?.trim();
  if (!secret) throw new Error("no secret to sign links with");
  return createHmac("sha256", secret).update(`file-link:${key}:${expires}`).digest("base64url");
}

export function signedPath(key: string, now = Date.now()): string {
  const expires = Math.floor(now / 1000) + PRIVATE_LINK_SECONDS;
  return `${key}?e=${expires}&s=${signature(key, expires)}`;
}

export function linkIsValid(key: string, expires: string | null, given: string | null, now = Date.now()): boolean {
  const until = Number(expires);
  if (!given || !Number.isInteger(until) || until * 1000 < now) return false;
  const wanted = Buffer.from(signature(key, until));
  const got = Buffer.from(given);
  return wanted.length === got.length && timingSafeEqual(wanted, got);
}

/**
 * Stored records keep a person's file as a plain, unsigned link (which opens nothing). Every time one is handed out again it is signed afresh here.
 */
export function freshLinks<T>(value: T, now = Date.now()): T {
  const base = `${localPublicBase()}/`;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string" && v.startsWith(base)) {
      const key = v.slice(base.length).split("?")[0];
      return isPrivate(key) ? `${base}${signedPath(key, now)}` : v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

function withSuffix(pathname: string): string {
  const suffix = randomBytes(4).toString("hex");
  const dot = pathname.lastIndexOf(".");
  const slash = pathname.lastIndexOf("/");
  return dot > slash
    ? `${pathname.slice(0, dot)}-${suffix}${pathname.slice(dot)}`
    : `${pathname}-${suffix}`;
}

async function toBuffer(body: PutBody): Promise<Buffer> {
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return Buffer.from(body);
}

export async function put(
  pathname: string,
  body: PutBody,
  options: { access?: "public"; addRandomSuffix?: boolean; contentType?: string } = {}
): Promise<StoredObject> {
  const key = (options.addRandomSuffix ? withSuffix(pathname) : pathname).replace(/^\/+/, "");
  const data = await toBuffer(body);
  const cfg = isPrivate(key) ? null : s3Config();
  if (cfg) {
    await s3Client(cfg).send(
      new PutObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        Body: data,
        ContentType: options.contentType,
      })
    );
    return { url: `${cfg.publicBase}/${key}`, pathname: key };
  }
  const full = resolveLocalPath(key);
  if (!full) throw new Error("invalid storage path");
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
  return { url: `${localPublicBase()}/${isPrivate(key) ? signedPath(key) : key}`, pathname: key };
}

export async function list(options: {
  prefix?: string;
  cursor?: string;
  limit?: number;
}): Promise<{ blobs: ListedObject[]; hasMore: boolean; cursor?: string }> {
  const prefix = options.prefix ?? "";
  const cfg = s3Config();
  if (cfg) {
    const res = await s3Client(cfg).send(
      new ListObjectsV2Command({
        Bucket: cfg.bucket,
        Prefix: prefix,
        ContinuationToken: options.cursor,
        MaxKeys: options.limit ?? 1000,
      })
    );
    return {
      blobs: (res.Contents ?? []).flatMap((o) =>
        o.Key
          ? [{ pathname: o.Key, url: `${cfg.publicBase}/${o.Key}`, uploadedAt: o.LastModified ?? new Date(0) }]
          : []
      ),
      hasMore: Boolean(res.IsTruncated),
      cursor: res.NextContinuationToken,
    };
  }
  const root = localDir();
  const blobs: ListedObject[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else {
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (rel.startsWith(prefix)) {
          const st = await fs.stat(full);
          blobs.push({ pathname: rel, url: `${localPublicBase()}/${rel}`, uploadedAt: st.mtime });
        }
      }
    }
  }
  await walk(root);
  return { blobs, hasMore: false };
}
