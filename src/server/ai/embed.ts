import { eq, sql } from "drizzle-orm";
import { aiConfig, aiEnabled, aiEndpoint } from "./client.ts";
import type { Db } from "../db/client.ts";
import { merchantVectors, transactions } from "../db/schema.ts";

// Hosted model through 9Router (restricted key `kharcha`). One model per index; a change re-embeds every merchant.
const MODEL = "openrouter/qwen/qwen3-embedding-8b";
// Qwen3 embeddings: documents go in plain; queries carry an instruction.
const QUERY = "Instruct: Given a spending search term, find bank transaction merchants that match it\nQuery: ";

const DIMENSIONS = 768;

// Embeddings cost about $0.00001 a day, so they do not count against the daily cap; cap 0 (AI off) still stops them.
async function embed(db: Db, texts: string[], timeoutMs: number): Promise<Float32Array[] | null> {
  if (!aiEnabled() || !texts.length) return null;
  const ep = aiEndpoint();
  if (!ep) return null;
  const { base, key } = ep;
  try {
    if ((await aiConfig(db)).cap === 0) return null;
    const response = await fetch(`${base}/embeddings`, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: texts, dimensions: DIMENSIONS }),
    });
    if (!response.ok) return null;
    const data = ((await response.json()) as { data?: { embedding?: number[] }[] }).data;
    if (!data || data.length !== texts.length || data.some((d) => d.embedding?.length !== DIMENSIONS)) return null;
    return data.map((d) => Float32Array.from(d.embedding as number[]));
  } catch {
    return null;
  }
}

const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Embeds merchants that have no vector yet. Runs after each write and as job `embeddings` (backfill). */
export async function fillMissing(db: Db): Promise<{ embedded: number; missing: number }> {
  const missing = await db
    .selectDistinct({ merchant: transactions.merchant })
    .from(transactions)
    .where(
      sql`${transactions.deletedAt} IS NULL AND ${transactions.merchant} NOT IN (SELECT merchant FROM merchant_vectors WHERE model = ${MODEL})`,
    );
  for (let i = 0; i < missing.length; i += 64) {
    const names = missing.slice(i, i + 64).map((m) => m.merchant);
    const vectors = await embed(db, names, 60_000);
    if (!vectors) return { embedded: i, missing: missing.length };
    await db
      .insert(merchantVectors)
      .values(names.map((merchant, j) => ({ merchant, model: MODEL, vector: toBlob(vectors[j]) })))
      .onConflictDoUpdate({
        target: merchantVectors.merchant,
        set: { model: MODEL, vector: sql`excluded.vector`, createdAt: sql`(datetime('now'))` },
      });
  }
  return { embedded: missing.length, missing: missing.length };
}

// ponytail: scores on short merchant names sit low (Qwen3 0.4 to 0.65), so the cut is relative to the best hit.
// Tested 2026-11-10 on 15 merchants and 6 queries: Qwen3 with the instruction 5/6, embeddinggemma 3/6. Re-tune when the model changes.
export function pickMerchants(scored: { merchant: string; score: number }[], floor = 0.3, window = 0.1, max = 10): string[] {
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  const top = sorted[0]?.score ?? 0;
  return sorted
    .filter((s) => s.score >= floor && s.score >= top - window)
    .slice(0, max)
    .map((s) => s.merchant);
}

const recent = new Map<string, { at: number; result: Promise<string[]> }>();

// Fast mode waits this long at most: enough for a stored query vector, never enough for the network.
const FAST_WAIT_MS = 50;

/**
 * Adds the merchants that match the search by meaning. `fast` (Activity's first load of a word) does not wait
 * for the embeddings call: it answers `meaningPending` and the lookup goes on, so a second call can pick it up.
 */
export async function withMeaning<T extends { search?: string }>(
  db: Db,
  q: T,
  fast = false,
): Promise<T & { meaningMerchants?: string[]; meaningPending?: boolean }> {
  if (!q.search) return q as T & { meaningMerchants?: string[]; meaningPending?: boolean };
  const lookup = merchantsByMeaning(db, q.search);
  if (!fast) return { ...q, meaningMerchants: await lookup };
  // The timer is not cleared: 50 ms with nothing to do when it fires.
  const late = new Promise<undefined>((resolve) => {
    setTimeout(resolve, FAST_WAIT_MS);
  });
  const meaningMerchants = await Promise.race([lookup, late]);
  return meaningMerchants ? { ...q, meaningMerchants } : { ...q, meaningPending: true };
}

export function merchantsByMeaning(db: Db, search: string): Promise<string[]> {
  const key = search.trim().toLowerCase();
  const hit = recent.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.result;
  const result = lookup(db, key).catch(() => null);
  recent.set(key, { at: Date.now(), result: result.then((r) => r ?? []) });
  if (recent.size > 50) recent.delete(recent.keys().next().value as string);
  // A failed lookup is not cached: the next search tries 9Router again.
  void result.then((r) => {
    if (r === null) recent.delete(key);
  });
  return result.then((r) => r ?? []);
}

// Query vectors by search text. A vector depends only on the text and MODEL, so it never goes stale;
// the 60 s `recent` cache above still bounds how old the merchant list can be. About 3 KB each.
const queryVectors = new Map<string, Float32Array>();
const QUERY_VECTORS_MAX = 300;

async function queryVector(db: Db, text: string): Promise<Float32Array | undefined> {
  const hit = queryVectors.get(text);
  if (hit) {
    // AI switched off (env or cap 0) still stops meaning search, as an uncached call would.
    if (!aiEnabled() || (await aiConfig(db)).cap === 0) return undefined;
    // Move to the newest slot so the oldest unused text leaves first.
    queryVectors.delete(text);
    queryVectors.set(text, hit);
    return hit;
  }
  // Short timeout: a slow 9Router must not hold up plain text search.
  const [vector] = (await embed(db, [QUERY + text], 4_000)) ?? [];
  if (!vector) return undefined;
  queryVectors.set(text, vector);
  if (queryVectors.size > QUERY_VECTORS_MAX) queryVectors.delete(queryVectors.keys().next().value as string);
  return vector;
}

async function lookup(db: Db, search: string): Promise<string[] | null> {
  const text = search.trim();
  if (text.length < 3 || /^[\d\s.,₹-]+$/.test(text)) return [];
  const query = await queryVector(db, text);
  if (!query) return null;
  const rows = await db
    .select({ merchant: merchantVectors.merchant, vector: merchantVectors.vector })
    .from(merchantVectors)
    .where(eq(merchantVectors.model, MODEL));
  return pickMerchants(rows.map((r) => ({ merchant: r.merchant, score: cosine(query, fromBlob(r.vector)) })));
}
