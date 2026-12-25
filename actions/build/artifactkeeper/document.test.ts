import { test } from "node:test";
import assert from "node:assert/strict";
import { check, crossFileDuplicates, domainMatchesHost, parseKey, toDocument } from "./document.ts";
import type { UnitFile } from "./types.ts";

const errors = (f: ReturnType<typeof check>) => f.filter((x) => x.level === "error");
const remote = (key: string, format: string, upstream_url: string) => ({ key, format, repo_type: "remote", upstream_url });

test("parseKey splits <format>-<domain>-<level>", () => {
  assert.deepEqual(parseKey("docker-planeo-dev-local", "docker"), { domain: "planeo-dev", level: "local" });
  assert.deepEqual(parseKey("maven-apache-org-remote", "maven"), { domain: "apache-org", level: "remote" });
  assert.equal(parseKey("planeo-platform", "docker"), null);
  assert.equal(parseKey("docker-io-remote", "docker"), null, "one-label domain (io) is not domain-ext");
  assert.equal(parseKey("npm-remote", "npm"), null);
});

test("a remote's domain is a label-boundary suffix of its upstream host", () => {
  assert.ok(domainMatchesHost("docker-io", "registry-1.docker.io"));
  assert.ok(domainMatchesHost("apache-org", "repo.maven.apache.org"));
  assert.ok(domainMatchesHost("us-docker-pkg-dev", "us-docker.pkg.dev"));
  assert.ok(!domainMatchesHost("ker-io", "registry-1.docker.io"), "not on a label boundary");
});

test("the renamed internal remotes of the plan all pass", () => {
  const docker: UnitFile = {
    schema_version: 1,
    repositories: [
      remote("docker-docker-io-remote", "docker", "https://registry-1.docker.io"),
      remote("docker-ghcr-io-remote", "docker", "https://ghcr.io"),
      remote("docker-microsoft-com-remote", "docker", "https://mcr.microsoft.com"),
      remote("docker-gcr-io-remote", "docker", "https://gcr.io"),
      remote("docker-us-docker-pkg-dev-remote", "docker", "https://us-docker.pkg.dev"),
      remote("docker-redhat-com-remote", "docker", "https://registry.access.redhat.com"),
    ],
  };
  assert.deepEqual(check("internal", "docker", docker), []);
  const maven: UnitFile = {
    schema_version: 1,
    repositories: [
      remote("maven-apache-org-remote", "maven", "https://repo.maven.apache.org/maven2"),
      remote("maven-gradle-org-remote", "maven", "https://plugins.gradle.org/m2"),
    ],
  };
  assert.deepEqual(check("internal", "maven", maven), []);
  const go: UnitFile = { schema_version: 1, repositories: [remote("go-golang-org-remote", "go", "https://proxy.golang.org")] };
  assert.deepEqual(check("internal", "golang", go), [], "internal/golang.json holds format go");
});

test("today's names fail the rule, and pass as warnings when marked legacy", () => {
  const doc: UnitFile = { schema_version: 1, repositories: [remote("docker-io-remote", "docker", "https://registry-1.docker.io")] };
  assert.equal(errors(check("internal", "docker", doc)).length, 1);
  doc.repositories[0].naming = "legacy";
  const f = check("internal", "docker", doc);
  assert.equal(errors(f).length, 0);
  assert.equal(f.filter((x) => x.level === "warning").length, 1);
});

test("a remote whose key names another host is an error", () => {
  const doc: UnitFile = { schema_version: 1, repositories: [remote("docker-quay-io-remote", "docker", "https://ghcr.io")] };
  assert.match(errors(check("internal", "docker", doc))[0].message, /does not match the upstream host ghcr.io/);
});

test("customers: locals and virtuals of this domain; members are remotes or this customer's locals", () => {
  const doc: UnitFile = {
    schema_version: 1,
    repositories: [
      { key: "docker-ohanalabs-ai-local", format: "docker", repo_type: "local" },
      { key: "maven-ohanalabs-ai-local", format: "maven", repo_type: "local" },
      {
        key: "maven-ohanalabs-ai-virtual",
        format: "maven",
        repo_type: "virtual",
        members: [{ key: "maven-apache-org-remote", priority: 1 }, { key: "maven-ohanalabs-ai-local", priority: 2 }],
      },
    ],
  };
  assert.deepEqual(check("customers", "ohanalabs.ai", doc), []);
  doc.repositories[2].members!.push({ key: "maven-planeo-dev-local", priority: 3 });
  assert.match(errors(check("customers", "ohanalabs.ai", doc))[0].message, /another customer's local/);
});

test("scope rules: no remote in customers, no local in internal, a file's format", () => {
  assert.match(errors(check("customers", "planeo.dev", { schema_version: 1, repositories: [remote("docker-ghcr-io-remote", "docker", "https://ghcr.io")] }))[0].message, /customers\/ holds locals and virtuals only/);
  assert.match(errors(check("internal", "docker", { schema_version: 1, repositories: [{ key: "docker-planeo-dev-local", format: "docker", repo_type: "local" }] }))[0].message, /internal\/ holds remotes only/);
  assert.match(errors(check("internal", "npm", { schema_version: 1, repositories: [remote("docker-ghcr-io-remote", "docker", "https://ghcr.io")] }))[0].message, /does not belong in internal\/npm.json/);
  assert.match(errors(check("customers", "planeo.dev", { schema_version: 1, repositories: [{ key: "docker-ohanalabs-ai-local", format: "docker", repo_type: "local" }] }))[0].message, /not this file's customer planeo-dev/);
});

test("file-level errors: schema_version, repositories, duplicates", () => {
  assert.equal(errors(check("internal", "docker", { schema_version: 2, repositories: [] })).length, 1);
  assert.equal(errors(check("internal", "docker", { schema_version: 1 } as unknown as UnitFile)).length, 1);
  const r = remote("docker-ghcr-io-remote", "docker", "https://ghcr.io");
  assert.match(errors(check("internal", "docker", { schema_version: 1, repositories: [r, { ...r }] }))[0].message, /duplicate key/);
  const dup = crossFileDuplicates([
    { file: "a.json", doc: { schema_version: 1, repositories: [r] } },
    { file: "b.json", doc: { schema_version: 1, repositories: [r] } },
  ]);
  assert.equal(dup.length, 1);
  assert.match(dup[0].message, /a.json and b.json/);
});

test("toDocument strips our own fields and nothing else", () => {
  const out = toDocument({ schema_version: 1, repositories: [{ ...remote("docker-ghcr-io-remote", "docker", "https://ghcr.io"), renamed_from: "ghcr-io-remote", naming: "legacy", cache_ttl_seconds: 60 }] });
  assert.deepEqual(out, { schema_version: 1, repositories: [{ key: "docker-ghcr-io-remote", format: "docker", repo_type: "remote", upstream_url: "https://ghcr.io", cache_ttl_seconds: 60 }] });
});
