/**
 * Per-thread InstaBox VM sizing helpers.
 * - Supported sizes: 2cpu-4gb (default), 4cpu-8gb, 8cpu-16gb, 16cpu-32gb (hard cap).
 * - Parses inline `[vm:...]` directives from thread prompts/titles (for parent threads using
 *   `delegate_task` / `t3_thread_launch` or manual typing in any composer) and strips the tag
 *   before forwarding the prompt to the agent.
 */

export const ALLOWED_VM_SIZES = [
  "2cpu-4gb",
  "4cpu-8gb",
  "8cpu-16gb",
  "16cpu-32gb",
] as const;

export type AllowedVmSize = (typeof ALLOWED_VM_SIZES)[number];

export const DEFAULT_CAPPED_VM_SIZE: AllowedVmSize = "2cpu-4gb";
export const MAX_ALLOWED_VM_SIZE: AllowedVmSize = "16cpu-32gb";

const SIZE_ALIASES: Record<string, AllowedVmSize> = {
  "2cpu-4gb": "2cpu-4gb",
  "2/4": "2cpu-4gb",
  "2-4": "2cpu-4gb",
  "2c4g": "2cpu-4gb",
  small: "2cpu-4gb",
  s: "2cpu-4gb",
  default: "2cpu-4gb",
  "4cpu-8gb": "4cpu-8gb",
  "4/8": "4cpu-8gb",
  "4-8": "4cpu-8gb",
  "4c8g": "4cpu-8gb",
  medium: "4cpu-8gb",
  med: "4cpu-8gb",
  m: "4cpu-8gb",
  "8cpu-16gb": "8cpu-16gb",
  "8/16": "8cpu-16gb",
  "8-16": "8cpu-16gb",
  "8c16g": "8cpu-16gb",
  large: "8cpu-16gb",
  l: "8cpu-16gb",
  "16cpu-32gb": "16cpu-32gb",
  "16/32": "16cpu-32gb",
  "16-32": "16cpu-32gb",
  "16c32g": "16cpu-32gb",
  xlarge: "16cpu-32gb",
  xl: "16cpu-32gb",
  max: "16cpu-32gb",
  // Hard cap: anything larger clamps to 16cpu-32gb
  "32cpu-64gb": "16cpu-32gb",
  "32/64": "16cpu-32gb",
  "32-64": "16cpu-32gb",
  xxlarge: "16cpu-32gb",
  xxxlarge: "16cpu-32gb",
  xxl: "16cpu-32gb",
};

const VM_DIRECTIVE_RE = /\[vm\s*:\s*([a-z0-9/_-]+)\]/i;

/** Normalize a raw VM size token, clamping anything above 16cpu-32gb down to 16cpu-32gb. */
export function normalizeRequestedVmSize(raw: unknown): AllowedVmSize | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!key) return null;
  return SIZE_ALIASES[key] ?? null;
}

/** Clamp any configured/requested size string to the 16cpu-32gb cap; unknown non-empty strings pass through unchanged. */
export function clampVmSizeToCap(raw: string): string {
  const normalized = normalizeRequestedVmSize(raw);
  return normalized ?? raw;
}

/** Extract `[vm:<size>]` from text and return the cleaned text without the directive tag. */
export function extractVmSizeDirective(text: string): {
  size: AllowedVmSize | null;
  cleanedText: string;
} {
  const match = VM_DIRECTIVE_RE.exec(text);
  if (!match?.[1]) {
    return { size: null, cleanedText: text };
  }
  const size = normalizeRequestedVmSize(match[1]);
  if (!size) {
    return { size: null, cleanedText: text };
  }
  const before = text.slice(0, match.index);
  const after = text.slice(match.index + match[0].length);
  const cleanedText = `${before}${after}`
    .replace(/^[ \t]+\n/, "")
    .replace(/^\n+/, "")
    .replace(/^[ \t]+/, before.length === 0 ? "" : " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { size, cleanedText };
}

/**
 * Inspects a T3 launch/create payload (`orchestration.launchThread` or `thread.create`) for an
 * inline `[vm:...]` directive in `initialMessage.text`, `message.text`, `prompt`, `title`, or
 * `titleSeed`, returning the extracted size and a cleaned payload with the tag stripped from text.
 */
export function extractVmSizeFromPayload(payload: Record<string, unknown>): {
  size: AllowedVmSize | null;
  cleanedPayload: Record<string, unknown>;
} {
  let size: AllowedVmSize | null = null;
  const next: Record<string, unknown> = { ...payload };

  const inspectMessageObj = (key: "initialMessage" | "message") => {
    const val = next[key];
    if (val && typeof val === "object" && typeof (val as { text?: unknown }).text === "string") {
      const res = extractVmSizeDirective((val as { text: string }).text);
      if (res.size) {
        if (!size) size = res.size;
        next[key] = { ...(val as Record<string, unknown>), text: res.cleanedText };
      }
    }
  };

  inspectMessageObj("initialMessage");
  inspectMessageObj("message");

  if (typeof next.prompt === "string") {
    const res = extractVmSizeDirective(next.prompt);
    if (res.size) {
      if (!size) size = res.size;
      next.prompt = res.cleanedText;
    }
  }

  for (const titleKey of ["title", "titleSeed"] as const) {
    if (typeof next[titleKey] === "string") {
      const res = extractVmSizeDirective(next[titleKey] as string);
      if (res.size) {
        if (!size) size = res.size;
        next[titleKey] = res.cleanedText || next[titleKey];
      }
    }
  }

  return { size, cleanedPayload: next };
}
