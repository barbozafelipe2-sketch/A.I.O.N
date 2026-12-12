import type { ServerConfig } from "../config/env.js";

/**
 * Capability reporting (Blueprint 1.0, cap. 20.6.5 + F01-T12): a capability
 * that is not homologated is reported UNAVAILABLE — never presented as real.
 * Fase 01 ships NO cognitive endpoint: every model slot is a candidate
 * pending Fase 00 homologation.
 */

export interface CapabilityReport {
  name: string;
  status: "AVAILABLE" | "DEGRADED" | "UNAVAILABLE";
  reason: string;
  checkedAt: string;
}

export function capabilityReport(config: ServerConfig, now: number): CapabilityReport[] {
  const checkedAt = new Date(now).toISOString();
  const reports: CapabilityReport[] = [
    {
      name: "google-login",
      status:
        config.capabilities.find((c) => c.capability === "google-login")?.status ===
        "AVAILABLE"
          ? "AVAILABLE"
          : "UNAVAILABLE",
      reason:
        config.capabilities.find((c) => c.capability === "google-login")?.status ===
        "AVAILABLE"
          ? "OAuth client, session secret and owner allowlist configured"
          : "blocked: missing configuration (see capability names only, docs/homologation.md)",
      checkedAt,
    },
    {
      name: "model-brain",
      status: "UNAVAILABLE",
      reason: "candidate slot not homologated (Fase 00 gate); no cognitive endpoint in Fase 01",
      checkedAt,
    },
    {
      name: "model-coder",
      status: "UNAVAILABLE",
      reason: "candidate slot not homologated (Fase 00 gate)",
      checkedAt,
    },
    {
      name: "model-image",
      status: "UNAVAILABLE",
      reason: "candidate slot not homologated (Fase 00 gate)",
      checkedAt,
    },
    {
      name: "durable-execution",
      status: "UNAVAILABLE",
      reason:
        "Async Workloads documented but not proven in a published environment (Fase 00)",
      checkedAt,
    },
  ];
  return reports;
}
