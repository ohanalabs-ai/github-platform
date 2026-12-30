# 🔏 build-attestation

TypeScript (run by `actions/github-script`, no npm dependencies) behind the `slsa-report` job (🛡️ slsa) of
[`docker-multiarch-cicd.yaml`](../../../.github/workflows/docker-multiarch-cicd.yaml). It replaced the deprecated bash
action `ohanalabs-ai/actions/docker/slsa-report@main`. User-facing description and a rendered sample:
[products/devsecops-docker/README.md → 🔏 Build attestation](../../../products/devsecops-docker/README.md#-build-attestation).

| File | Role |
|---|---|
| `attestation.ts` | pure: parse `gh attestation verify --format json` / `cosign verify` output, detect the SLSA Build Level, Rekor and deploy-stamp lines, the shell-quoting command builder, the markdown section, the sticky-comment section upsert |
| `run.ts` | github-script entry point: picks the build that ran (release > ref > pr), re-verifies, writes outputs, the job summary and the sticky comment |
| `attestation.test.ts` | `node --test actions/docker/build-attestation/attestation.test.ts` |
| `fixtures/gh-attestation-verify.synthetic.json` | SYNTHETIC: the redacted shape of `gh attestation verify --format json` (gh 2.101.0); made-up digest, certificate fields of a public PR build |

```yaml
- uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8 # v5.0.0
  with:
    repository: ohanalabs-ai/github-platform
    ref: ${{ job.workflow_sha || github.job_workflow_sha }}
    path: .build-attestation
    sparse-checkout: |
      actions/docker/build-attestation
      actions/docker/image-security        # esc() / findingUrl()
    persist-credentials: false
- id: report
  uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd # v8
  env: { NEEDS: "${{ toJSON(needs) }}", GH_TOKEN: "${{ github.token }}", ... }
  with:
    script: |
      const { default: run } = await import(`${process.env.GITHUB_WORKSPACE}/.build-attestation/actions/docker/build-attestation/run.ts`);
      await run({ core, exec, github, context });
```

Env: `NEEDS`, `ATTEST_MODE`, `PUSH_ATTESTATIONS`, `SIGNER_WORKFLOW`, `TRUSTED_SIGNERS`, `DECLARED_LEVEL`,
`FAIL_ON_UNVERIFIED`, `SCAN_MODE`, `TLOG`, `REKOR_URL`, `PUBLIC_KEY`, `SLSA_ATTESTER`, `PR_IMAGE_SUFFIX`, `GH_TOKEN`
(read by `gh` from the environment, never on argv), `VERIFY_RETRIES` (3), `VERIFY_RETRY_SECONDS` (15).

Outputs: `level` (L0–L3), `markdown`, `attestation-urls` (JSON `[{kind,url}]`), `rekor-log-indexes`
(JSON `[{kind,logIndex,log}]`), and the old action's `status` (verified | not-attested | failed), `verified`,
`attested_by`, `summary_markdown` (= `markdown`), `declared_slsa_build_level`; plus `subject`, `build_type`.

## Trust rules

* The report job is the trust boundary: it re-verifies with `gh attestation verify --format json` (certificate +
  bundle in one call) or `cosign verify` and takes the level from THAT certificate. Build-job outputs
  (`attestation-url`, the stamp's `tlog-index`) are displayed only.
* `gh attestation verify --signer-workflow` matches a regexp WITHOUT an `@` anchor (seen in its `verifiedIdentity`),
  so `…/docker-multiarch-cicd.yaml.evil` would pass it; the L3 rule requires `https://github.com/<entry>@`.
* A cosign keyless verification carries no runner-environment or Build Config claim in cosign's output, so it is never
  classified above L1 here.
* Every untrusted value is escaped with `esc()` / `findingUrl()` from `../image-security/report.ts`; commands come from
  `shellCommand()` (POSIX single quotes, `'` → `'\''`; a value with a control character omits the command) inside a
  fence no value can close.
* The attestation page URL comes only from `actions/attest-build-provenance`'s own outputs (the attestations API has
  no attestation id). `ref-build` / `release-build` attest inside the external composite
  `ohanalabs-ai/actions/docker/ref-build@main`, which exposes no attestation outputs, and `attest-sbom` v1.4.1 has
  only `bundle-path` — those rows say "attestation page URL not reported by the build step".

## Not verified

No live run of this report exists yet: the `gh` output shape is taken from a real `gh attestation verify --format json`
of a public build; the `cosign verify --output json` shape (keyless path) and the slsa-attester job are untested.
