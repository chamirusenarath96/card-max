/**
 * The shared AI module must run from the crawler runtime (tsx, no Next.js).
 * Spec: specs/features/100-model-router-ai-gateway.md (AC14)
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(process.cwd(), "src", "lib", "ai");

describe("src/lib/ai imports (AC14)", () => {
  const files = readdirSync(DIR).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f));

  it("finds the module's source files", () => {
    expect(files).toEqual(expect.arrayContaining(["client.ts", "tasks.ts", "errors.ts", "embeddingProfile.ts"]));
  });

  it.each(files)("%s imports nothing from next/* or @/ aliases", (file) => {
    const src = readFileSync(join(DIR, file), "utf8");
    expect(src).not.toMatch(/from\s+["']next(\/|["'])/);
    expect(src).not.toMatch(/import\(\s*["']next(\/|["'])/);
    // `@/` path aliases are not resolved by the crawler's tsx runtime.
    expect(src).not.toMatch(/from\s+["']@\//);
  });
});
