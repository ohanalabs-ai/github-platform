// node --test actions/oci/nix.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTar, readTarFiles } from "./tar.ts";
import { archivePlatform, firstBytes } from "./nix.ts";
import { NIX_PLATFORMS, archiveConfigName, nixUnsupported } from "./lib.ts";

const dir = mkdtempSync(join(tmpdir(), "oci-nix-"));
const archive = (files: Record<string, string>) => { const p = join(dir, `${Math.random()}.tar`); writeFileSync(p, makeTar(files)); return p; };

test("tar reader returns the selected files", () => {
  const p = archive({ "a.json": "{\"x\":1}", "dir/layer.tar": "zzz", "b.txt": "hello" });
  const got = readTarFiles(p, (n) => n.endsWith(".json") || n === "b.txt");
  assert.deepEqual([...got.keys()].sort(), ["a.json", "b.txt"]);
  assert.equal(got.get("b.txt")?.toString(), "hello");
});

test("platform of a Docker image archive (dockerTools.buildLayeredImage layout)", () => {
  const p = archive({
    "manifest.json": JSON.stringify([{ Config: "abc.json", RepoTags: ["x:latest"], Layers: ["l1/layer.tar"] }]),
    "abc.json": JSON.stringify({ os: "linux", architecture: "arm64", config: {} }),
    "l1/layer.tar": "",
  });
  assert.equal(archivePlatform(p), "linux/arm64");
  assert.equal(firstBytes(p).toString(), "ma"); // not gzip
});

test("archives that are not one image are refused", () => {
  assert.throws(() => archivePlatform(archive({ "x.json": "{}" })), /no manifest.json/);
  assert.throws(() => archiveConfigName("[]"), /lists 0 images/);
  assert.throws(() => archiveConfigName(JSON.stringify([{ Config: "a" }, { Config: "b" }])), /lists 2 images/);
  assert.throws(() => archivePlatform(archive({ "manifest.json": JSON.stringify([{ Config: "missing.json" }]) })), /missing/);
});

test("nix builds the platforms it has a native runner for", () => {
  assert.deepEqual(Object.keys(NIX_PLATFORMS), ["linux/amd64", "linux/arm64"]);
  assert.deepEqual(nixUnsupported(["linux/amd64", "linux/arm/v7", "linux/s390x"]), ["linux/arm/v7", "linux/s390x"]);
});
