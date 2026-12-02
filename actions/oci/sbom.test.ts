// node --test actions/oci/sbom.test.ts — fixtures are trimmed Syft 1.14 SPDX output (anchore/sbom-action v0.17.3)
import { test } from "node:test";
import assert from "node:assert/strict";
import { eolGo, goMinor, goStdlib, sbomPackages, supportedMinors } from "./sbom.ts";

// planeodev/bazel-nix-go-service-example bazel image built with rules_go 0.50.1: only the image root.
const BLIND = JSON.stringify({ packages: [{ SPDXID: "SPDXRef-DocumentRoot-Image-ghcr.io-planeodev-x", name: "ghcr.io/planeodev/x", versionInfo: "sha256:e85a" }] });
// the same server built with rules_go 0.65.0: the main module and the Go runtime.
const SEEN = JSON.stringify({ packages: [
  { SPDXID: "SPDXRef-Package-go-module-server-3792fc4", name: "server", versionInfo: "(devel)", externalRefs: [{ referenceType: "purl", referenceLocator: "pkg:golang/server@(devel)" }] },
  { SPDXID: "SPDXRef-Package-go-module-stdlib-811f6a9", name: "stdlib", versionInfo: "go1.26.11", externalRefs: [{ referenceType: "purl", referenceLocator: "pkg:golang/stdlib@1.26.11" }] },
  { SPDXID: "SPDXRef-DocumentRoot-Directory--scan", name: "/scan" },
] });

test("a blind SBOM (rules_go 0.50.1 binary) has no packages once the document root is excluded", () => {
  assert.deepEqual(sbomPackages(BLIND), []);
  assert.deepEqual(goStdlib(sbomPackages(BLIND)), []);
});

test("a rules_go 0.65.0 binary shows the main module and the Go stdlib", () => {
  const p = sbomPackages(SEEN);
  assert.equal(p.length, 2);
  assert.equal(p[1].purl, "pkg:golang/stdlib@1.26.11");
  assert.deepEqual(goStdlib(p), ["go1.26.11"]);
});

test("not JSON is an error, not zero packages", () => {
  assert.throws(() => sbomPackages("{"), /not JSON/);
});

test("Go end of life: only the two minors go.dev lists as stable are supported", () => {
  assert.equal(goMinor("go1.23.12"), "1.23");
  assert.equal(goMinor("devel"), "");
  const sup = supportedMinors(JSON.stringify([{ version: "go1.27.4", stable: true }, { version: "go1.26.11", stable: true }]));
  assert.deepEqual(sup, ["1.27", "1.26"]);
  assert.deepEqual(eolGo(["go1.23.12", "go1.27.4"], sup), ["go1.23.12"]);
  assert.deepEqual(eolGo(["go1.23.12"], []), []);
});
