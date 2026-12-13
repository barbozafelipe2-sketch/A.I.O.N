import type { ServerConfig } from "../config/env.js";

/**
 * Capability reporting (Blueprint 1.0, cap. 20.6.5 + F01-T12): a capability
 * that is not homologated is reported UNAVAILABLE — never presented as real.
 * A configured route is not proof that its provider accepts the request.
 * This report does not perform network probes or certify hosted login.
 */

export interface CapabilityReport {
  name: string;
  status: "AVAILABLE" | "DEGRADED" | "UNAVAILABLE";
  reason: string;
  checkedAt: string;
}

export function capabilityReport(config: ServerConfig, now: number, authReady = false): CapabilityReport[] {
  const checkedAt = new Date(now).toISOString();
  const reports: CapabilityReport[] = [
    {
      name: "google-login",
      status:
        authReady && config.capabilities.find((c) => c.capability === "google-login")?.status ===
        "AVAILABLE"
          ? "DEGRADED"
          : "UNAVAILABLE",
      reason:
        authReady && config.capabilities.find((c) => c.capability === "google-login")?.status ===
        "AVAILABLE"
          ? "OAuth setup detected; callback acceptance and login not verified by this check"
          : "blocked: identity configuration or durable store unavailable",
      checkedAt,
    },
    {
      name: "model-brain",
      status: "UNAVAILABLE",
      reason: "model execution not verified by this check (Fase 00 homologation gate)",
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
