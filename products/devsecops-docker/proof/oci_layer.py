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

The byte format (what the TypeScript writer must match; DESIGN §4.4 has the field table):
  - Python tarfile PAX_FORMAT. Each entry is one 512-byte ustar header: name[100] NUL-padded (directories end
    in "/"), mode/uid/gid as 7 octal digits + NUL, size/mtime as 11 octal digits + NUL, checksum "%06o\0 ",
    typeflag ('0' file, '5' dir, '2' symlink), linkname[100], magic+version "ustar\0" "00", uname/gname all
    NUL, devmajor/devminor all NUL (not octal), prefix all NUL (never used). File data follows, NUL-padded
    to 512.
  - A pax 'x' header comes before an entry only when its name or link name is over 100 bytes or not ASCII. It
    has the name "././@PaxHeader", mode/uid/gid/mtime 0, empty uname/gname, and records
    "<len> path=<v>\n" then "<len> linkpath=<v>\n", where <len> counts the whole record including itself.
  - uid 0, gid 0, mtime 0 everywhere. Entries are sorted by name (code-point = UTF-8 byte order), and
    every parent directory is emitted (mode 0755).
  - The archive ends with two zero blocks and is padded with NULs to a multiple of 10240 bytes.
Owner 0 is correct: the image runs as 65532, which only needs read (and, for binaries, execute) bits.

usage:
  python3 -I oci_layer.py [--platform=linux/<amd64|arm64>] OUT.tar DEST=SRC[:MODE] ...
    --platform  the target platform of this layer. Every regular file that starts with an ELF header must be
          for that CPU (e_machine 62 = x86_64 for amd64, 183 = aarch64 for arm64), and no file may be a Mach-O
          binary. This is the guard against packing the previous platform's output, because Bazel reuses one
          output path for every --platforms value.
    DEST  absolute path in the image, e.g. /usr/local/bin/server
    SRC   a file, or a directory copied recursively (a runfiles tree). In a directory, a RELATIVE symlink
          that resolves inside SRC (a lexical check, no filesystem access) is kept as a symlink: rules_python's
          venv `bin/python3 -> ../../../<interpreter>` must stay a link for the venv to work. Every other
          symlink is dereferenced, as rules_pkg does: Bazel points runfiles at the execroot and the source tree
          with absolute links.
    MODE  3 or 4 octal digits after the LAST ':' (e.g. :0755). Without MODE, the mode of a file is 0755 if
          any execute bit (0o111) is set on the dereferenced file, otherwise 0644. That rule is used for every
          file in a directory too. Directories are always 0755, and kept symlinks 0777.
  python3 -I oci_layer.py --vectors
    prints the synthetic test vectors (fixtures built in a temp dir, including the error cases) as JSON

Rules that make the layer independent of the machine and the checkout path:
  - A directory SRC whose name ends in ".runfiles" has its top-level "MANIFEST" skipped. Bazel's runfiles manifest
    maps every runfile to an ABSOLUTE output-base path ($HOME, the checkout path), and a directory-based
    runfiles tree does not need it. "_repo_mapping" is kept: it holds repository names only.
  - Only content and the normalised mode go into the tar: no owner, no time, no xattrs, no hardlinks (a hardlink is
    written as a regular file).

Errors (exit 1, no output written): a dangling symlink; a symlink cycle (a directory reached twice through
links); a special file (fifo, socket, device); two specs producing the same entry; a malformed spec; with
--platform, an ELF file for another CPU or a Mach-O file.
"""
import hashlib
import json
import os
import re
import stat
import sys
import tarfile
import tempfile

_MODE = re.compile(r"^(?P<src>.+):(?P<mode>[0-7]{3,4})$")


class LayerError(Exception):
    pass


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
    """The target of `path` if it is a relative symlink resolving (lexically) inside `top`, else None."""
    if not os.path.islink(path):
        return None
    target = os.readlink(path)
    if os.path.isabs(target):
        return None
    resolved = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(path)), target))
    return target if resolved == top or resolved.startswith(top + os.sep) else None


def _file_mode(path: str) -> int:
    st = os.stat(path)  # follows links; a dangling link raises
    return 0o755 if st.st_mode & 0o111 else 0o644


def _check_regular(path: str) -> None:
    try:
        st = os.stat(path)
    except FileNotFoundError:
        if os.path.islink(path):
            raise LayerError(f"dangling symlink: {path} -> {os.readlink(path)}") from None
        raise LayerError(f"no such file: {path}") from None
    if not stat.S_ISREG(st.st_mode):
        raise LayerError(f"special file (not a regular file, directory or symlink): {path}")


def _entries(dest: str, src: str, mode: str | None):
    dest = dest.lstrip("/")
    if os.path.isdir(src):
        top = os.path.abspath(src)
        skip_manifest = os.path.basename(top).endswith(".runfiles")
        seen: set[str] = set()
        for root, dirs, files in os.walk(src, followlinks=True):
            real = os.path.realpath(root)
            if real in seen:
                raise LayerError(f"symlink cycle: {root} is {real}, already copied")
            seen.add(real)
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
                if skip_manifest and rel == "." and f == "MANIFEST":
                    continue
                link = _inner_link(path, top)
                if link:
                    yield f"{base}/{f}", ("->", link), 0o777
                    continue
                _check_regular(path)
                yield f"{base}/{f}", path, _file_mode(path)
    else:
        _check_regular(src)
        yield dest, src, int(mode, 8) if mode else _file_mode(src)


_ELF_MACHINE = {"linux/amd64": 62, "linux/arm64": 183}
_MACHO = {b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe"}


def _check_arch(path: str, name: str, platform: str) -> None:
    with open(path, "rb") as fh:
        head = fh.read(20)
    if head[:4] in _MACHO:
        raise LayerError(f"wrong architecture: /{name} is a Mach-O binary, not {platform}")
    if head[:4] == b"\x7fELF" and len(head) >= 20:
        order = "little" if head[5] == 1 else "big"
        machine = int.from_bytes(head[18:20], order)
        if machine != _ELF_MACHINE[platform]:
            raise LayerError(f"wrong architecture: /{name} is ELF e_machine {machine}, {platform} needs {_ELF_MACHINE[platform]}")


def build(out: str, specs: list[str], platform: str | None = None) -> None:
    if platform is not None and platform not in _ELF_MACHINE:
        raise LayerError(f"unsupported --platform {platform} (one of {', '.join(_ELF_MACHINE)})")
    items: dict[str, tuple[str | tuple[str, str] | None, int]] = {}
    for spec in specs:
        dest, sep, rest = spec.partition("=")
        if not sep or not dest.startswith("/") or not rest:
            raise LayerError(f"malformed spec (want DEST=SRC[:MODE], DEST absolute): {spec}")
        m = _MODE.match(rest)
        src, mode = (m["src"], m["mode"]) if m and not os.path.exists(rest) else (rest, None)
        for name, path, md in _entries(dest, src, mode):
            parts = name.split("/")
            for i in range(1, len(parts)):  # parent directories
                items.setdefault("/".join(parts[:i]), (None, 0o755))
            if name in items and items[name][0] is not None:
                raise LayerError(f"two specs produce the same entry: /{name}")
            if name in items and path is not None:
                raise LayerError(f"a file and a directory share a path: /{name}")
            items[name] = (path, md)
    if platform is not None:  # check everything before writing anything
        for name, (path, _) in items.items():
            if isinstance(path, str):
                _check_arch(path, name, platform)
    # sorted(str) is code-point order, which is the byte order of the UTF-8 names
    with tarfile.open(out, "w", format=tarfile.PAX_FORMAT) as tar:
        for name in sorted(items):
            path, md = items[name]
            if path is None:
                tar.addfile(_info(name + "/", tarfile.DIRTYPE, md))
            elif isinstance(path, tuple):
                ti = _info(name, tarfile.SYMTYPE, md)
                ti.linkname = path[1]
                tar.addfile(ti)
            else:
                size = os.stat(path).st_size
                with open(path, "rb") as fh:  # streamed by tarfile, never read whole into memory
                    tar.addfile(_info(name, tarfile.REGTYPE, md, size), fh)


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    args = argv[1:]
    platform = None
    if args and args[0].startswith("--platform="):
        platform = args.pop(0).split("=", 1)[1]
    if len(args) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    out = args[0]
    try:
        build(out + ".partial", args[1:], platform)
    except LayerError as e:
        if os.path.exists(out + ".partial"):
            os.remove(out + ".partial")
        print(f"oci_layer.py: {e}", file=sys.stderr)
        return 1
    os.replace(out + ".partial", out)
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
    {
        "name": "mode-normalised-from-any-x-bit",
        "why": "the mode is normalised, never copied: 0o710 (group-exec only) becomes 0755, 0o600 becomes 0644",
        "fixture": [
            {"path": "r/a.sh", "type": "file", "content": "#!/bin/true\n", "mode": "0710"},
            {"path": "r/b.txt", "type": "file", "content": "b\n", "mode": "0600"},
        ],
        "args": ["/app/r=r"],
    },
    {
        "name": "runfiles-manifest-skipped",
        "why": "<name>.runfiles/MANIFEST maps runfiles to absolute output-base paths: skipped so the digest is machine-independent",
        "fixture": [
            {"path": "server.runfiles/MANIFEST", "type": "file", "content": "_main/app.py /home/runner/.cache/bazel/x/app.py\n"},
            {"path": "server.runfiles/_repo_mapping", "type": "file", "content": ",_main,_main\n"},
            {"path": "server.runfiles/_main/app.py", "type": "file", "content": "print('ok')\n"},
            {"path": "server.runfiles/_main/MANIFEST", "type": "file", "content": "a nested MANIFEST is ordinary data\n"},
        ],
        "args": ["/app/server.runfiles=server.runfiles"],
    },
    {
        "name": "platform-elf-matches",
        "why": "--platform=linux/arm64 accepts an aarch64 ELF (e_machine 183); non-ELF files are not checked",
        "platform": "linux/arm64",
        "fixture": [
            {"path": "bin", "type": "file", "content_hex": "7f454c460201010000000000000000000200b70001000000", "executable": True},
            {"path": "README", "type": "file", "content": "not a binary\n"},
        ],
        "args": ["/usr/local/bin/server=bin:0755", "/usr/share/doc/README=README"],
    },
    {
        "name": "error-platform-elf-wrong-arch",
        "why": "the amd64 layer must not pack the arm64 binary that the last --platforms build left at the shared output path",
        "platform": "linux/amd64",
        "fixture": [{"path": "bin", "type": "file", "content_hex": "7f454c460201010000000000000000000200b70001000000", "executable": True}],
        "args": ["/usr/local/bin/server=bin:0755"],
        "expect_error": "wrong architecture",
    },
    {
        "name": "error-platform-macho",
        "why": "a host (macOS) binary in a Linux layer: a toolchain leak",
        "platform": "linux/arm64",
        "fixture": [{"path": "bin", "type": "file", "content_hex": "cffaedfe0c000001", "executable": True}],
        "args": ["/usr/local/bin/server=bin:0755"],
        "expect_error": "wrong architecture",
    },
    {
        "name": "error-dangling-symlink",
        "why": "a link to nothing is an error, never an empty or missing entry",
        "fixture": [{"path": "r/gone", "type": "symlink", "target": "../nowhere"}],
        "args": ["/app/r=r"],
        "expect_error": "dangling symlink",
    },
    {
        "name": "error-duplicate-entry",
        "why": "two specs writing the same path is an error, never a silent override",
        "fixture": [{"path": "a", "type": "file", "content": "a\n"}, {"path": "b", "type": "file", "content": "b\n"}],
        "args": ["/usr/local/bin/server=a", "/usr/local/bin/server=b"],
        "expect_error": "two specs produce the same entry",
    },
    {
        "name": "error-symlink-cycle",
        "why": "a directory reached twice through links is an error",
        "fixture": [{"path": "r/d/file", "type": "file", "content": "x\n"}, {"path": "r/d/loop", "type": "symlink_abs", "target": "r/d"}],
        "args": ["/app/r=r"],
        "expect_error": "symlink cycle",
    },
    {
        "name": "error-special-file",
        "why": "a fifo, socket or device in an output tree is an error",
        "fixture": [{"path": "r/pipe", "type": "fifo"}],
        "args": ["/app/r=r"],
        "expect_error": "special file",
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
                    with open(path, "wb") as fh:
                        fh.write(bytes.fromhex(f["content_hex"]) if "content_hex" in f else f["content"].encode())
                    os.chmod(path, int(f["mode"], 8) if "mode" in f else (0o755 if f.get("executable") else 0o644))
                elif f["type"] == "fifo":
                    os.mkfifo(path)
                elif f["type"] == "symlink":
                    os.symlink(f["target"], path)
                else:
                    os.symlink(os.path.join(tmp, f["target"]), path)
            out = os.path.join(tmp, "layer.tar")
            cwd = os.getcwd()
            os.chdir(tmp)
            try:
                try:
                    build(out, v["args"], v.get("platform"))
                    err = None
                except LayerError as e:
                    err = str(e)
            finally:
                os.chdir(cwd)
            if "expect_error" in v:
                if err is None or v["expect_error"] not in err:
                    raise SystemExit(f"vector {v['name']}: expected error {v['expect_error']!r}, got {err!r}")
                result.append({**v, "error_prefix": err.split(":")[0]})
                continue
            if err is not None:
                raise SystemExit(f"vector {v['name']}: unexpected error {err}")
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
