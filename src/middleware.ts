import { NextRequest, NextResponse } from "next/server";
import { auth } from "../auth";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

/**
 * Rate limiting is only enabled when both Upstash env vars are set (spec 015:
 * "omit them to skip rate limiting"). Without them the Upstash client does not
 * throw immediately — it retries with backoff for ~4 s before failing — which
 * added ~4 s to every /api/offers call in local dev and in the CI E2E job.
 */
function buildLimiters(): Record<string, Ratelimit> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return {};

  const redis = new Redis({ url, token });
  return {
    "/api/offers": new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(60, "60 s"),
      prefix: "rl:offers",
    }),
    "/api/search": new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(20, "60 s"),
      prefix: "rl:search",
    }),
  };
}

const limiters = buildLimiters();

export default auth(async (request: NextRequest & { auth: unknown }) => {
  const path = request.nextUrl.pathname;

  // Protect /admin routes — redirect to /login if not authenticated
  if (path.startsWith("/admin")) {
    if (!request.auth) {
      const loginUrl = new URL("/login", request.url);
      return NextResponse.redirect(loginUrl);
    }
    return NextResponse.next();
  }

  // Rate limiting for API routes
  const limiter = limiters[path];
  if (!limiter) return NextResponse.next();

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "anonymous";

  try {
    const { success, limit, remaining, reset } = await limiter.limit(ip);

    const headers = new Headers();
    headers.set("X-RateLimit-Limit", String(limit));
    headers.set("X-RateLimit-Remaining", String(remaining));
    headers.set("X-RateLimit-Reset", String(reset));

    if (!success) {
      const retryAfter = Math.ceil((reset - Date.now()) / 1000);
      headers.set("Retry-After", String(retryAfter));
      return NextResponse.json(
        { error: "Too many requests", retryAfter },
        { status: 429, headers },
      );
    }

    const response = NextResponse.next();
    headers.forEach((v, k) => response.headers.set(k, v));
    return response;
  } catch {
    console.warn("[middleware] Rate limit check failed — allowing request");
    return NextResponse.next();
  }
});

export const config = {
  matcher: ["/admin/:path*", "/api/offers", "/api/search"],
};
