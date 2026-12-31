# 🔏 build-attestation

TypeScript (run by `actions/github-script`, no npm dependencies) behind the `slsa-report` job (🛡️ slsa) of
[`docker-multiarch-cicd.yaml`](../../../.github/workflows/docker-multiarch-cicd.yaml) and of
[`oci-build-cicd.yaml`](../../../.github/workflows/oci-build-cicd.yaml) (there with `COMMENT_ON_PR: "false"`: that
workflow writes its own PR comment with `summary_markdown`). It replaced the deprecated bash action
`ohanalabs-ai/actions/docker/slsa-report@main` in both. User-facing description and a rendered sample:
[products/devsecops-docker/README.md → 🔏 Build attestation](../../../products/devsecops-docker/README.md#-build-attestation).

| File | Role |
|---|---|
| `attestation.ts` | pure: parse `gh attestation verify --format json` / `cosign verify` output, detect the SLSA Build Level, Rekor and deploy-stamp lines, the shell-quoting command builder, the markdown section, the sticky-comment section upsert |
| `run.ts` | github-script entry point: picks the build that ran (release > ref > pr), re-verifies, writes outputs, the job summary and the sticky comment; a merge build on `push` finds its PR with `selectMergedPr` |
| `attestation.test.ts` | `node --test actions/docker/build-attestation/attestation.test.ts` |
| `fixtures/gh-attestation-verify.synthetic.json` | SYNTHETIC: the redacted shape of `gh attestation verify --format json` (gh 2.101.0); made-up digest, certificate fields of a public PR build |
| `fixtures/cosign-verify.flux-source-controller-v1.4.1.json` | REAL `cosign verify --output json` (cosign 3.1.3, 2026-12-30) of a public GitHub-keyless-signed image in the OLD cosign bundle format; source + command inside |
| `fixtures/cosign-verify.trivy-new-bundle.json` | REAL, same command, an image signed in the NEW Sigstore bundle format (cosign v3's default): `optional` is `{}` |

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
`FAIL_ON_UNVERIFIED`, `SCAN_MODE`, `TLOG`, `REKOR_URL`, `PUBLIC_KEY`, `PR_IMAGE_SUFFIX`, `GH_TOKEN`
(read by `gh` from the environment, never on argv), `ATTEST_PULL_REQUESTS` (`true`; `false` = a PR build is reported
`❕ not attested — attest-pull-requests: false` and never fails), `COMMENT_ON_PR` (`true`), `VERIFY_RETRIES` (3),
`VERIFY_RETRY_SECONDS` (15).

Header: `# 🔏 Build attestation — <PR build | merge build | release build> · <ref>` (the ref in a code span; a ref build started by
`workflow_dispatch` says `ref build (workflow_dispatch)`).

Sticky comment: the PR (PR build), the merged PR of a `pull_request` `closed` ref build (`comment_enabled`), or — for a
ref build on `push` — the ONE PR that `listPullRequestsAssociatedWithCommit(sha)` returns merged, with
`merge_commit_sha === sha` and `base.ref ===` the pushed branch. Zero or several candidates: no comment and an info line;
a lookup error is a warning, never a failure.
With `PR_COMMENT_LAYOUT=card` (`pr-comment-layout: card`) the section goes to the `build-attestation` section of the image's
card comment instead (`## 🔏 Build attestation…`), and the deploy stamp to its own `deploy-stamp` section
(`actions/docker/pr-card`); the job summary and the `markdown` output are the same in both layouts.

"Workflow file @ ref" and "Build signer" link to the workflow file (`workflowFileUrl`): only for a verified certificate URI
of the strict shape `https://github.com/<owner>/<repo>/.github/workflows/<file>.y(a)ml@<ref>`, with `refs/heads/x` → `x`,
`refs/tags/v` → `v`, a 40-hex ref → itself, `refs/pull/N/merge` → the certificate's source commit (same repository only),
the signer → its Build Signer Digest. Anything else is plain escaped text.

Outputs: `level` (L0–L3), `markdown`, `attestation-urls` (JSON `[{kind,url}]`), `rekor-log-indexes`
(JSON `[{kind,logIndex,log}]`), and the old action's `status` (verified | not-attested | failed), `verified`,
`attested_by`, `summary_markdown` (= `markdown`), `declared_slsa_build_level`; plus `subject`, `build_type`.

## Trust rules

* The report job is the trust boundary: it re-verifies with `gh attestation verify --format json` (certificate +
  bundle in one call) or `cosign verify` and takes the level from THAT certificate. Build-job outputs
  (`attestation-url`, the stamp's `tlog-index`) are displayed only.
* `gh attestation verify --signer-workflow` matches a regexp WITHOUT an `@` anchor (seen in its `verifiedIdentity`),
  so `…/docker-multiarch-cicd.yaml.evil` would pass it; the L3 rule requires `https://github.com/<entry>@`.
* `cosign verify --output json` (real shapes in `fixtures/cosign-verify.*.json`): the OLD bundle format carries the
  certificate SAN (`Subject`), `Issuer` and only the deprecated GitHub OIDs 1.3.6.1.4.1.57264.1.1–1.6 (trigger, sha,
  workflow name, repository, ref) plus the Rekor `logIndex`; the NEW bundle format (what cosign v3 `sign` writes, and
  the cosign-installer v4 we pin installs v3) carries **nothing** (`optional: {}`). Neither has the runner-environment,
  Build Signer or Build Config claim, so a cosign verification is reported as what cosign enforced (identity regexp +
  issuer), the missing claims say "not in cosign's JSON output", and it is never classified above L1. Nothing is derived
  from the SAN.
* Every untrusted value is escaped with `esc()` / `findingUrl()` from `../image-security/report.ts`; commands come from
  `shellCommand()` (POSIX single quotes, `'` → `'\''`; a value with a control character omits the command) inside a
  fence no value can close.
* The attestation page URLs come only from `actions/attest-build-provenance` / `actions/attest-sbom` (v4.1.0) own
  outputs (`provenance_attestation_url`, `sbom_attestation_url` of `pr-build`, `ref-build` and `release-build` —
  the two ref jobs call the external composite with `push-attestations: "false"` and attest in the job). Where a build
  job reports none (cosign path, `oci-build-cicd.yaml`), the row says "attestation page URL not reported by the build
  step".

## Not verified

No live run of the merge / release / push-comment paths exists yet. The `gh` output shape is taken from a real
`gh attestation verify --format json` of a public build; the `cosign verify --output json` shapes are real (two public
images, see the fixtures), but no image signed by THIS pipeline's cosign path has been verified with them.
