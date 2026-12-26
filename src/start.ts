import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";
import { canRead } from "./server/auth";

// Render-time dates (this month, today, pace) must match the phone's IST clock, or hydration
// disagrees around midnight. The server runs in UTC, so pin Node's zone before any request.
if (typeof process !== "undefined") process.env.TZ ||= "Asia/Kolkata";

// A custom start instance replaces TanStack's default, so CSRF must be listed explicitly.
const csrf = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });

// Reachable without a session: the login flow, plus endpoints with their own guard
// (ingest, mini poll and jobs: bearer token; all of these and health are also 404 on the public Caddy site).
const PUBLIC = new Set(["/login", "/api/login", "/api/logout", "/api/ingest", "/api/health", "/api/mini/poll"]);
const isPublic = (path: string) => PUBLIC.has(path) || path.startsWith("/api/jobs/");

const auth = createMiddleware().server(async ({ request, pathname, handlerType, next }) => {
  if (canRead(request)) return next();
  if (handlerType === "router" && isPublic(pathname)) return next();
  if (handlerType === "serverFn") return new Response(SIGN_IN_AGAIN, { status: 401 });
  return new Response(null, {
    status: 302,
    headers: { Location: loginHref(pathname + new URL(request.url).search), "Cache-Control": "no-store" },
  });
});

// Server-function responses carry finance data; keep them out of browser and proxy caches.
const noStore = createMiddleware().server(async ({ next, handlerType }) => {
  const result = await next();
  if (handlerType === "serverFn") result.response.headers.set("Cache-Control", "no-store");
  return result;
});

// Pages and server-function replies are text that shrinks about 10x (Activity: 248 KB to 17 KB).
// Traefik compresses on the public host; the tailnet path has no proxy that does, so compress here.
// A reply that already has an encoding is left alone, so the public host never compresses twice.
// Stream types (text/event-stream, x-ndjson) are left out: CompressionStream holds small chunks back.
const COMPRESSIBLE = /^(?:text\/(?!event-stream)|application\/(?:json|javascript|manifest\+json)|image\/svg\+xml)/;
// "gzip" in Accept-Encoding, but not "gzip;q=0", which refuses it.
const ACCEPTS_GZIP = /(?:^|,)\s*gzip\s*(?!;\s*q=0(?:\.0*)?\s*(?:,|$))(?:;|,|$)/i;
const gzip = createMiddleware().server(async ({ request, next }) => {
  const result = await next();
  const { response } = result;
  if (
    !response.body ||
    request.method === "HEAD" ||
    response.headers.has("Content-Encoding") ||
    response.headers.has("Content-Range") ||
    !COMPRESSIBLE.test(response.headers.get("Content-Type") ?? "") ||
    !ACCEPTS_GZIP.test(request.headers.get("Accept-Encoding") ?? "")
  )
    return result;
  const headers = new Headers(response.headers);
  headers.set("Content-Encoding", "gzip");
  headers.append("Vary", "Accept-Encoding");
  headers.delete("Content-Length");
  return new Response(response.body.pipeThrough(new CompressionStream("gzip")), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});

export const SIGN_IN_AGAIN = "Sign in again.";

// Browser side: an expired session makes every server function 401. Retrying cannot fix
// that, so leave for the login page and come back to the same screen afterwards.
export const loginHref = (path: string) => `/login?next=${encodeURIComponent(path)}`;
const expired = createMiddleware({ type: "function" }).client(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error instanceof Error && error.message === SIGN_IN_AGAIN && typeof window !== "undefined" && location.pathname !== "/login") {
      window.location.assign(loginHref(location.pathname + location.search));
    }
    throw error;
  }
});

export const startInstance = createStart(() => ({ requestMiddleware: [gzip, csrf, auth, noStore], functionMiddleware: [expired] }));
