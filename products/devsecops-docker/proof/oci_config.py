#!/usr/bin/env python3
"""oci_config.py: set the image config of a docker-format image archive (the reference for actions/oci/config.ts).

REFERENCE IMPLEMENTATION. NEVER RUN IN CI. DESIGN-bazel-build-coverage.md §5 step 3: after
`crane append --platform <p> -b <base>@<digest> -f layer.tar -t local/<name>:<arch> -o raw.tar`, this rewrites the
archive's config blob and manifest.json so the image runs the packaged program. Then `crane digest --tarball` gives
the digest that goes into IMAGES. The recorded vectors in vectors.json ("config") are the contract for config.ts.
Python standard library only.

usage:  python3 -I oci_config.py RAW.tar OUT.tar CONFIG_JSON
        python3 -I oci_config.py --write-vectors vectors.json   (replaces the "config" section, keeps the rest)

CONFIG_JSON keys (all optional), applied to the "config" object of the image config:
  Entrypoint   list of strings. Setting it CLEARS Cmd unless Cmd is also given (Dockerfile ENTRYPOINT semantics).
  Cmd          list of strings
  User         string; "65532:65532" when absent (the distroless nonroot uid:gid; a bare "65532" is not used)
  Env          list of "KEY=value"; a KEY already in the base's Env is replaced in place, a new KEY is appended in
               the given order
  WorkingDir   absolute path
  ExposedPorts list like ["8080/tcp"]; merged into the base's ExposedPorts as {"8080/tcp": {}}

The archive layout (as crane writes it, docker "tarball" format): manifest.json = [{"Config": "sha256:<hex>",
"RepoTags": [...], "Layers": ["<hex>.tar.gz", ...]}], the config blob as a member named "sha256:<hex>", and the
layers as members. The output has the new config blob (named by its sha256), manifest.json with "Config" set to it
and "RepoTags": [] (nothing is tagged), and the layers copied byte for byte. The config JSON is written compactly
(separators "," and ":"), keys in the input's order, ASCII-escaped. Members are sorted by name, mode 0644, uid/gid 0,
mtime 0, in the same tar format as oci_layer.py. Layer members are streamed, never read whole into memory.
"""
import hashlib
import io
import json
import os
import sys
import tarfile


def _info(name: str, size: int) -> tarfile.TarInfo:
    ti = tarfile.TarInfo(name)
    ti.size, ti.mode, ti.mtime, ti.uid, ti.gid, ti.uname, ti.gname = size, 0o644, 0, 0, 0, "", ""
    return ti


def apply(cfg: dict, want: dict) -> dict:
    c = cfg.setdefault("config", {})
    if "Entrypoint" in want:
        c["Entrypoint"] = list(want["Entrypoint"])
        if "Cmd" not in want:
            c["Cmd"] = None
    if "Cmd" in want:
        c["Cmd"] = list(want["Cmd"])
    c["User"] = want.get("User", "65532:65532")
    if "Env" in want:
        env = list(c.get("Env") or [])
        keys = [e.split("=", 1)[0] for e in env]
        for e in want["Env"]:
            k = e.split("=", 1)[0]
            if k in keys:
                env[keys.index(k)] = e
            else:
                env.append(e)
                keys.append(k)
        c["Env"] = env
    if "WorkingDir" in want:
        c["WorkingDir"] = want["WorkingDir"]
    if "ExposedPorts" in want:
        ports = dict(c.get("ExposedPorts") or {})
        for p in want["ExposedPorts"]:
            ports[p] = {}
        c["ExposedPorts"] = ports
    return cfg


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    raw, out, want = argv[1], argv[2], json.loads(argv[3])
    with tarfile.open(raw) as src:
        members = {m.name: m for m in src.getmembers() if m.isfile()}
        manifest = json.loads(src.extractfile(members["manifest.json"]).read())
        if len(manifest) != 1:
            print("oci_config.py: the archive must hold exactly one image", file=sys.stderr)
            return 1
        old = manifest[0]["Config"]
        cfg = apply(json.loads(src.extractfile(members[old]).read()), want)
        blob = json.dumps(cfg, separators=(",", ":")).encode()
        new = "sha256:" + hashlib.sha256(blob).hexdigest()
        manifest[0]["Config"], manifest[0]["RepoTags"] = new, []
        man = json.dumps(manifest, separators=(",", ":")).encode()
        names = sorted([n for n in members if n not in (old, "manifest.json")] + [new, "manifest.json"])
        with tarfile.open(out + ".partial", "w", format=tarfile.PAX_FORMAT) as dst:
            for n in names:
                if n == new:
                    dst.addfile(_info(n, len(blob)), io.BytesIO(blob))
                elif n == "manifest.json":
                    dst.addfile(_info(n, len(man)), io.BytesIO(man))
                else:
                    dst.addfile(_info(n, members[n].size), src.extractfile(members[n]))
    os.replace(out + ".partial", out)
    return 0


# Config vectors: the base config is gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87… linux/amd64, exactly
# as `crane config` returns it (stored inline in vectors.json "config.base"). Each case gives the request, the
# resulting "config" object, and the sha256 of the whole output config blob bytes.
CONFIG_CASES = [
    {"name": "entrypoint-clears-cmd", "want": {"Entrypoint": ["/usr/local/bin/server"], "ExposedPorts": ["8080/tcp"]}},
    {"name": "java-cmd-keeps-entrypoint", "want": {"Cmd": ["/app/server_deploy.jar"], "ExposedPorts": ["8080/tcp"]}},
    {"name": "env-replace-and-append-workdir", "want": {"Entrypoint": ["/app/server"], "Env": ["SSL_CERT_FILE=/etc/x.pem", "BAZEL_BINDIR=."],
                                                     "WorkingDir": "/app/server.runfiles/_main"}},
    {"name": "explicit-user", "want": {"Entrypoint": ["/x"], "User": "1000:1000"}},
]


def config_vectors(base_cfg: dict) -> list[dict]:
    out = []
    for v in CONFIG_CASES:
        cfg = apply(json.loads(json.dumps(base_cfg)), v["want"])
        blob = json.dumps(cfg, separators=(",", ":")).encode()
        out.append({**v, "config": cfg["config"], "blob_sha256": hashlib.sha256(blob).hexdigest()})
    return out


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--write-vectors":
        with open(sys.argv[2]) as fh:
            doc = json.load(fh)
        base = doc["config"]["base"]
        doc["config"]["cases"] = config_vectors(base)
        with open(sys.argv[2] + ".partial", "w") as fh:
            json.dump(doc, fh, indent=2)
            fh.write("\n")
        os.replace(sys.argv[2] + ".partial", sys.argv[2])
        sys.exit(0)
    sys.exit(main(sys.argv))
