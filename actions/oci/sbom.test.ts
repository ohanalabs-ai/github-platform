// node --test actions/oci/sbom.test.ts — fixtures are trimmed Syft 1.14 SPDX output (anchore/sbom-action v0.17.3)
import { test } from "node:test";
import assert from "node:assert/strict";
import { appPackages, eolGo, goMinor, goStdlib, purlType, sbomPackages, supportedMinors } from "./sbom.ts";

// ohanalabs-ai/bazel-nix-go-service-example bazel image built with rules_go 0.50.1: only the image root.
const BLIND = JSON.stringify({ packages: [{ SPDXID: "SPDXRef-DocumentRoot-Image-ghcr.io-planeodev-x", name: "ghcr.io/planeodev/x", versionInfo: "sha256:e85a" }] });
// the rules_go 0.50.1 binary COPY'd onto gcr.io/distroless/static-debian12:nonroot: Syft finds only the base's debs.
const deb = (n: string, v: string) => ({ SPDXID: `SPDXRef-Package-deb-${n}`, name: n, versionInfo: v,
  externalRefs: [{ referenceType: "purl", referenceLocator: `pkg:deb/debian/${n}@${v}?arch=all&distro=debian-12` }] });
const DISTROLESS_BLIND = JSON.stringify({ packages: [
  deb("base-files", "12.4+deb12u15"), deb("ca-certificates", "20250419~deb12u1"), deb("media-types", "10.0.0"),
  deb("netbase", "6.4"), deb("tzdata", "2026b-0+deb12u1"),
  { SPDXID: "SPDXRef-DocumentRoot-Image--in-img.tar", name: "/in/img.tar", externalRefs: [{ referenceType: "purl", referenceLocator: "pkg:oci//in/img.tar@sha256:a9c5" }] },
] });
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

test("distroless base + a binary without build info: 5 OS packages, 0 application packages (the gate must fail)", () => {
  const p = sbomPackages(DISTROLESS_BLIND);
  assert.equal(p.length, 5);
  assert.deepEqual(appPackages(p), []);
  assert.deepEqual(goStdlib(p), []);
});

test("scratch + old rules_go: 0 application packages; rules_go 0.65.0: 2 (golang)", () => {
  assert.equal(appPackages(sbomPackages(BLIND)).length, 0);
  assert.deepEqual(appPackages(sbomPackages(SEEN)).map((x) => x.name), ["server", "stdlib"]);
});

test("only language-ecosystem purls count; OS, Nix and generic binary matches do not", () => {
  assert.equal(purlType("pkg:golang/stdlib@1.27.4"), "golang");
  assert.equal(purlType("pkg:deb/debian/tzdata@1"), "deb");
  assert.equal(purlType(""), "");
  const mk = (purl: string) => ({ name: "x", version: "1", purl });
  const counted = appPackages(["pkg:golang/a@1", "pkg:npm/b@1", "pkg:pypi/c@1", "pkg:maven/d/e@1", "pkg:cargo/f@1",
    "pkg:deb/debian/g@1", "pkg:apk/alpine/h@1", "pkg:rpm/redhat/i@1", "pkg:nix/j@1", "pkg:generic/busybox@1", ""].map(mk));
  assert.deepEqual(counted.map((x) => purlType(x.purl)), ["golang", "npm", "pypi", "maven", "cargo"]);
});
