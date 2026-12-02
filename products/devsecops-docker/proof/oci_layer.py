#!/usr/bin/env python3
"""oci_layer.py: write one reproducible image layer (an uncompressed tar) from Bazel outputs.

REFERENCE IMPLEMENTATION AND TEST-VECTOR GENERATOR. NEVER RUN IN CI.
This is packaging strategy (i), "post-build packaging outside Bazel", of
products/devsecops-docker/DESIGN-bazel-build-coverage.md. In CI the step is TypeScript under actions/oci/, run
by actions/github-script (the owner rule: all Actions logic is TypeScript). That module must reproduce
vectors.json, next to this file, BYTE FOR BYTE. This file exists so that:
  1. the vectors can be regenerated and reviewed (`python3 -I oci_layer.py --vectors > vectors.json`);
  2. the example repos' README proofs run on a laptop. They fetch this file at a pinned commit, so a customer
     repo never carries packaging code (planeodev/bazel-nix-go-service-example).
Python standard library only.

The byte format (what the TypeScript writer must match):
  - Python tarfile PAX_FORMAT: 512-byte ustar headers (magic "ustar\0", version "00"). A pax "x" header is
    written before an entry only when its name or link name does not fit ustar (> 100 bytes, or non-ASCII).
  - Every entry: uid 0, gid 0, empty uname/gname, mtime 0, sorted by name. Directories end in "/" with mode
    0755. Parent directories of every entry are emitted.
  - The archive ends with two zero blocks and is padded to a multiple of 10240 bytes (tarfile RECORDSIZE).
Owner 0 is correct: the image runs as 65532, which only needs read (and, for binaries, execute) bits.

usage:
  python3 -I oci_layer.py OUT.tar DEST=SRC[:MODE] ...
    DEST  absolute path in the image, e.g. /usr/local/bin/server
    SRC   a file, or a directory copied recursively (a runfiles tree). In a directory, a RELATIVE symlink
          that stays inside SRC is kept as a symlink (rules_python's venv `bin/python3 -> ../../../<interpreter>`
          must stay a link for the venv to work); every other symlink (Bazel points runfiles at the
          execroot and the source tree with absolute links) is dereferenced, as rules_pkg does.
    MODE  octal mode for a file (default: 0755 if SRC is executable, else 0644); directories are 0755
  python3 -I oci_layer.py --vectors
    prints the synthetic test vectors (fixtures built in a temp dir) as JSON
"""
import hashlib
import io
import json
import os
import sys
import tarfile
import tempfile


def _info(name: str, kind: bytes, mode: int, size: int = 0) -> tarfile.TarInfo:
    ti = tarfile.TarInfo(name)
    ti.type = kind
    ti.mode = mode
    ti.size = size
    ti.mtime = 0
    ti.uid = ti.gid = 0
    ti.uname = ti.gname = ""
    return ti


def _inner_link(path: str, top: str) -> str | None:
    """The target of `path` if it is a relative symlink resolving inside `top`, else None."""
    if not os.path.islink(path):
        return None
    target = os.readlink(path)
    if os.path.isabs(target):
        return None
    resolved = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(path)), target))
    return target if resolved == top or resolved.startswith(top + os.sep) else None


def _entries(dest: str, src: str, mode: str | None):
    dest = dest.lstrip("/")
    if os.path.isdir(src):
        top = os.path.abspath(src)
        for root, dirs, files in os.walk(src, followlinks=True):
            rel = os.path.relpath(root, src)
            base = dest if rel == "." else f"{dest}/{rel}"
            yield base, None, 0o755
            kept = []
            for d in sorted(dirs):
                link = _inner_link(os.path.join(root, d), top)
                if link:
                    yield f"{base}/{d}", ("->", link), 0o777
                else:
                    kept.append(d)
            dirs[:] = kept
            for f in sorted(files):
                path = os.path.join(root, f)
                link = _inner_link(path, top)
                if link:
                    yield f"{base}/{f}", ("->", link), 0o777
                else:
                    yield f"{base}/{f}", path, 0o755 if os.access(path, os.X_OK) else 0o644
    else:
        m = int(mode, 8) if mode else (0o755 if os.access(src, os.X_OK) else 0o644)
        yield dest, src, m


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    out, specs = argv[1], argv[2:]
    items: dict[str, tuple[str | tuple[str, str] | None, int]] = {}
    for spec in specs:
        dest, _, rest = spec.partition("=")
        src, mode = rest, ""
        head, sep, tail = rest.rpartition(":")
        if sep and tail.isdigit():
            src, mode = head, tail
        for name, path, m in _entries(dest, src, mode or None):
            parts = name.split("/")
            for i in range(1, len(parts)):  # parent directories
                items.setdefault("/".join(parts[:i]), (None, 0o755))
            items[name] = (path, m)
    with tarfile.open(out, "w", format=tarfile.PAX_FORMAT) as tar:
        for name in sorted(items):
            path, m = items[name]
            if path is None:
                tar.addfile(_info(name + "/", tarfile.DIRTYPE, m))
            elif isinstance(path, tuple):
                ti = _info(name, tarfile.SYMTYPE, m)
                ti.linkname = path[1]
                tar.addfile(ti)
            else:
                with open(path, "rb") as fh:
                    data = fh.read()
                tar.addfile(_info(name, tarfile.REGTYPE, m, len(data)), io.BytesIO(data))
    return 0


# Synthetic vectors: each fixture is built under a fresh temp dir. "symlink" targets are written as given
# (relative); "symlink_abs" targets are made absolute under the temp dir, so they point outside the tree.
SYNTHETIC = [
    {
        "name": "file-explicit-mode",
        "why": "one static binary at a fixed path with an explicit mode (Go, Rust, static C++)",
        "fixture": [{"path": "bin-arm64", "type": "file", "content": "\u007fELF fake binary\n"}],
        "args": ["/usr/local/bin/server=bin-arm64:0755"],
    },
    {
        "name": "file-default-modes",
        "why": "no MODE: 0644 for a non-executable file (a deploy jar), 0755 for an executable one",
        "fixture": [
            {"path": "server_deploy.jar", "type": "file", "content": "PK fake jar\n"},
            {"path": "tool", "type": "file", "content": "#!/bin/true\n", "executable": True},
        ],
        "args": ["/app/server_deploy.jar=server_deploy.jar", "/usr/local/bin/tool=tool"],
    },
    {
        "name": "tree-relative-symlink-kept",
        "why": "rules_python venv: bin/python3 -> ../../interp/bin/python3 stays inside the tree, so it stays a link",
        "fixture": [
            {"path": "r/interp/bin/python3", "type": "file", "content": "fake interpreter\n", "executable": True},
            {"path": "r/_main/venv/bin/python3", "type": "symlink", "target": "../../../interp/bin/python3"},
            {"path": "r/_main/app.py", "type": "file", "content": "print('ok')\n"},
        ],
        "args": ["/app/server.runfiles=r"],
    },
    {
        "name": "tree-absolute-symlink-dereferenced",
        "why": "Bazel runfiles point at the execroot and the source tree with absolute links: copy the target's bytes",
        "fixture": [
            {"path": "outside/server.py", "type": "file", "content": "print('from the source tree')\n"},
            {"path": "r/_main/server.py", "type": "symlink_abs", "target": "outside/server.py"},
        ],
        "args": ["/app/server.runfiles=r"],
    },
    {
        "name": "tree-relative-symlink-escaping-dereferenced",
        "why": "a relative link that leaves the tree cannot be kept (its target is not in the layer): dereference it",
        "fixture": [
            {"path": "outside.txt", "type": "file", "content": "outside\n"},
            {"path": "r/data/link.txt", "type": "symlink", "target": "../../outside.txt"},
        ],
        "args": ["/app/r=r"],
    },
    {
        "name": "long-path-pax-header",
        "why": "names over 100 bytes (real runfiles paths are) need a pax 'x' header before the entry",
        "fixture": [{"path": "r/" + "rules_python++python+python_3_13_aarch64-unknown-linux-gnu/" * 2 + "lib/libpython3.13.so",
                     "type": "file", "content": "fake so\n"}],
        "args": ["/app/server.runfiles=r"],
    },
]


def _entry_list(tar_path: str) -> list[str]:
    out = []
    with tarfile.open(tar_path) as tar:
        for ti in tar.getmembers():
            kind = {tarfile.DIRTYPE: "d", tarfile.SYMTYPE: "l", tarfile.REGTYPE: "f"}[ti.type]
            line = f"{kind} {ti.mode:04o} {ti.size} {ti.name}"
            out.append(line + (f" -> {ti.linkname}" if ti.issym() else ""))
    return out


def vectors() -> list[dict]:
    result = []
    for v in SYNTHETIC:
        with tempfile.TemporaryDirectory() as tmp:
            for f in v["fixture"]:
                path = os.path.join(tmp, f["path"])
                os.makedirs(os.path.dirname(path), exist_ok=True)
                if f["type"] == "file":
                    with open(path, "w", encoding="utf-8") as fh:
                        fh.write(f["content"])
                    os.chmod(path, 0o755 if f.get("executable") else 0o644)
                elif f["type"] == "symlink":
                    os.symlink(f["target"], path)
                else:
                    os.symlink(os.path.join(tmp, f["target"]), path)
            out = os.path.join(tmp, "layer.tar")
            cwd = os.getcwd()
            os.chdir(tmp)
            try:
                main(["oci_layer.py", out, *v["args"]])
            finally:
                os.chdir(cwd)
            with open(out, "rb") as fh:
                data = fh.read()
            result.append({**v, "tar_size": len(data), "tar_sha256": hashlib.sha256(data).hexdigest(),
                           "entries": _entry_list(out)})
    return result


if __name__ == "__main__":
    if sys.argv[1:] == ["--vectors"]:
        json.dump(vectors(), sys.stdout, indent=2)
        sys.stdout.write("\n")
        sys.exit(0)
    sys.exit(main(sys.argv))
