// The cosign `vuln` attestation predicate (https://cosign.sigstore.dev/attestation/vuln/v1) of this scan:
//
//   { invocation: { parameters, uri, event_id, "builder.id" },
//     scanner:    { uri, version, db: { uri, version }, result: <the Trivy JSON> },
//     metadata:   { scanStartedOn, scanFinishedOn } }
//
// It is written next to the report and uploaded in the same artifact; docker-image-attest.yaml (mode vuln)
// downloads it and signs it with the org's key. Env: TRIVY_JSON, TRIVY_VERSION_JSON (optional), SCAN_TIMES_JSON
// (optional), RUN_URL, EVENT_ID, BUILDER_ID, OUT_PREDICATE. Never fails on missing metadata ("unknown").
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { parseTrivyVersion } from "./report.ts";
import type { Ctx } from "./types.ts";

export interface PredicateInput {
  trivy: unknown; versionJson?: string; scanStartedOn?: string; scanFinishedOn?: string;
  runUrl: string; eventId: string; builderId: string;
}

export function buildVulnPredicate(i: PredicateInput): Record<string, unknown> {
  const m = parseTrivyVersion(i.versionJson);
  const now = new Date().toISOString();
  return {
    invocation: { parameters: null, uri: i.runUrl, event_id: i.eventId, "builder.id": i.builderId },
    scanner: {
      uri: m.version === "unknown" ? "pkg:github/aquasecurity/trivy" : `pkg:github/aquasecurity/trivy@${m.version}`,
      version: m.version,
      db: { uri: "ghcr.io/aquasecurity/trivy-db", version: m.dbUpdatedAt === "unknown" ? m.dbVersion : `${m.dbVersion} (updated ${m.dbUpdatedAt})` },
      result: i.trivy,
    },
    metadata: { scanStartedOn: i.scanStartedOn || now, scanFinishedOn: i.scanFinishedOn || now },
  };
}

function readOptional(path: string | undefined): string | undefined {
  try { return path && existsSync(path) ? readFileSync(path, "utf8") : undefined; } catch { return undefined; }
}

export default async function run({ core }: Ctx): Promise<void> {
  const env = process.env;
  let times: { scanStartedOn?: string; scanFinishedOn?: string } = {};
  try { times = JSON.parse(readOptional(env.SCAN_TIMES_JSON) || "{}"); } catch { /* now */ }
  const out = env.OUT_PREDICATE || "vuln-predicate.json";
  writeFileSync(out, JSON.stringify(buildVulnPredicate({
    trivy: JSON.parse(readFileSync(env.TRIVY_JSON || "trivy.json", "utf8")),
    versionJson: readOptional(env.TRIVY_VERSION_JSON),
    scanStartedOn: times.scanStartedOn, scanFinishedOn: times.scanFinishedOn,
    runUrl: env.RUN_URL || "", eventId: env.EVENT_ID || "", builderId: env.BUILDER_ID || "",
  })));
  core.setOutput("path", out);
  core.info(`vuln predicate written to ${out}`);
}
