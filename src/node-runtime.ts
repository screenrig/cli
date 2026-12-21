// The first release of each supported line with Node's December 2026 security fixes.
export const NODE_RUNTIME_REQUIREMENT = "Node.js 22.24.0+, 24.24.0+, or 26.15.0+ (excluding 23.x and 25.x)";

export function nodeRuntimeSupported(version: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  const minimum = ({ 22: [24, 0], 24: [24, 0], 26: [15, 0] } as Record<number, [number, number]>)[major];
  return major > 26 || !!minimum && (minor > minimum[0] || minor === minimum[0] && patch >= minimum[1]);
}
