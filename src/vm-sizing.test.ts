import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshMistralOidcIfNeeded } from "./provider-sessions.ts";
import {
  clampVmSizeToCap,
  extractVmSizeDirective,
  extractVmSizeFromPayload,
  normalizeRequestedVmSize,
} from "./vm-sizing.ts";

describe("vm-sizing", () => {
  test("normalizes canonical sizes, shorthands, and caps >16cpu-32gb at 16cpu-32gb", () => {
    expect(normalizeRequestedVmSize("2cpu-4gb")).toBe("2cpu-4gb");
    expect(normalizeRequestedVmSize("2/4")).toBe("2cpu-4gb");
    expect(normalizeRequestedVmSize("small")).toBe("2cpu-4gb");
    expect(normalizeRequestedVmSize("default")).toBe("2cpu-4gb");
    expect(normalizeRequestedVmSize("4/8")).toBe("4cpu-8gb");
    expect(normalizeRequestedVmSize("medium")).toBe("4cpu-8gb");
    expect(normalizeRequestedVmSize("8/16")).toBe("8cpu-16gb");
    expect(normalizeRequestedVmSize("large")).toBe("8cpu-16gb");
    expect(normalizeRequestedVmSize("16cpu-32gb")).toBe("16cpu-32gb");
    expect(normalizeRequestedVmSize("16/32")).toBe("16cpu-32gb");
    expect(normalizeRequestedVmSize("32cpu-64gb")).toBe("16cpu-32gb");
    expect(normalizeRequestedVmSize("xxlarge")).toBe("16cpu-32gb");
    expect(normalizeRequestedVmSize("bogus")).toBeNull();
    expect(clampVmSizeToCap("32cpu-64gb")).toBe("16cpu-32gb");
  });

  test("extracts and strips [vm:...] directive cleanly", () => {
    expect(extractVmSizeDirective("[vm:8cpu-16gb] Build and test the repo")).toEqual({
      size: "8cpu-16gb",
      cleanedText: "Build and test the repo",
    });
    expect(extractVmSizeDirective("[vm:16/32]\nRun full browser suite")).toEqual({
      size: "16cpu-32gb",
      cleanedText: "Run full browser suite",
    });
    expect(extractVmSizeDirective("Regular prompt without directive")).toEqual({
      size: null,
      cleanedText: "Regular prompt without directive",
    });
  });

  test("extracts and strips directive from orchestration launch payload", () => {
    const res = extractVmSizeFromPayload({
      threadId: "t1",
      initialMessage: { text: "[vm:8/16] Compile Rust workspace", attachments: [] },
    });
    expect(res.size).toBe("8cpu-16gb");
    expect((res.cleanedPayload.initialMessage as { text: string }).text).toBe(
      "Compile Rust workspace",
    );
  });
});

describe("refreshMistralOidcIfNeeded", () => {
  test("deduplicates concurrent refreshes and rotates stored oidc_tokens.json atomically", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "sentinel-mistral-test-"));
    try {
      const credDir = join(stateDir, "credentials", "acpRegistry_mistral_vibe");
      mkdirSync(credDir, { recursive: true });
      const filePath = join(credDir, "oidc_tokens.json");
      const nowSec = Math.floor(Date.now() / 1000);
      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          entries: {
            "cli-oidc:v1:tokens:fallback": JSON.stringify({
              version: 1,
              issuer: "https://auth.example.test",
              client_id: "test-client",
              audience: "https://api.mistral.ai",
              access_token: "old-access",
              refresh_token: "old-refresh",
              id_token: "old-id",
              expires_at: nowSec + 1800,
              id_token_expires_at: nowSec + 60, // expiring soon!
            }),
          },
        }),
      );

      let tokenCalls = 0;
      const fakeFetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return Response.json({ token_endpoint: "https://auth.example.test/oauth2/token" });
        }
        tokenCalls++;
        await new Promise((r) => setTimeout(r, 25));
        const fakeIdPayload = Buffer.from(JSON.stringify({ exp: nowSec + 900 })).toString("base64url");
        return Response.json({
          access_token: "new-access",
          refresh_token: "new-refresh",
          id_token: `hdr.${fakeIdPayload}.sig`,
          expires_in: 3600,
        });
      }) as typeof fetch;

      const [r1, r2, r3] = await Promise.all([
        refreshMistralOidcIfNeeded(stateDir, { fetchFn: fakeFetch }),
        refreshMistralOidcIfNeeded(stateDir, { fetchFn: fakeFetch }),
        refreshMistralOidcIfNeeded(stateDir, { fetchFn: fakeFetch }),
      ]);

      expect(tokenCalls).toBe(1);
      expect(r1[0]?.status).toBe("refreshed");
      expect(r2[0]?.status).toBe("refreshed");
      expect(r3[0]?.status).toBe("refreshed");

      const updatedEnvelope = JSON.parse(readFileSync(filePath, "utf8")) as {
        entries: Record<string, string>;
      };
      const updatedTokens = JSON.parse(updatedEnvelope.entries["cli-oidc:v1:tokens:fallback"]) as {
        access_token: string;
        refresh_token: string;
        id_token_expires_at: number;
      };
      expect(updatedTokens.access_token).toBe("new-access");
      expect(updatedTokens.refresh_token).toBe("new-refresh");
      expect(updatedTokens.id_token_expires_at).toBe(nowSec + 900);

      // Next call sees fresh tokens and skips HTTP call
      const r4 = await refreshMistralOidcIfNeeded(stateDir, { fetchFn: fakeFetch });
      expect(tokenCalls).toBe(1);
      expect(r4[0]?.status).toBe("fresh");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
