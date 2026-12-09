import { usageError } from "./problems.js";

/** ApplicationName is limited after trimming, in Unicode scalar values. */
export function normalizeApplicationName(value: string): string {
  const name = value.trim();
  const scalars = [...name];
  if (scalars.length > 120 || /\p{Cc}/u.test(value) || scalars.some((char) => {
    const code = char.codePointAt(0)!;
    return code >= 0xd800 && code <= 0xdfff;
  })) {
    throw usageError("--name must be at most 120 Unicode characters and must not contain control characters or invalid Unicode.");
  }
  return name;
}
