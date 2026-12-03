#!/usr/bin/env python3
"""oci_layer.py: write one reproducible image layer (an uncompressed tar) from Bazel outputs.

REFERENCE IMPLEMENTATION AND TEST-VECTOR GENERATOR. NEVER RUN IN CI.
This is packaging strategy (i), "post-build packaging outside Bazel", of
products/devsecops-docker/DESIGN-bazel-build-coverage.md (§7). In CI the step is TypeScript under actions/oci/
(layer.ts, elf.ts), run by actions/github-script (the owner rule: all Actions logic is TypeScript). THE VECTORS IN
vectors.json ARE THE CONTRACT: the TypeScript port must reproduce them byte for byte, and the prose here and in §7.5
is informative. This file exists so that:
  1. the vectors can be regenerated and reviewed: `python3 -I oci_layer.py --write-vectors vectors.json` replaces
     the "synthetic" and "interp" sections of vectors.json in place and keeps everything else (recorded vectors,
     the tool pin);
  2. the example repos' README proofs run on a laptop. They fetch this file at a pinned commit, so a customer
     repo never carries packaging code (ohanalabs-ai/bazel-nix-go-service-example).
Python standard library only. The vectors were generated with Python 3.14.7 (tarfile PAX_FORMAT).

The byte format (DESIGN §7.5):
  - Each entry is one 512-byte ustar header: name[100] NUL-padded (directories end in "/"), mode/uid/gid as 7 octal
    digits + NUL, size/mtime as 11 octal digits + NUL, checksum "%06o\0 ", typeflag ('0' file, '5' dir, '2'
    symlink), linkname[100], magic+version "ustar\0" "00", uname/gname all NUL, devmajor/devminor all NUL (not
    octal), prefix all NUL (never used). File data follows, NUL-padded to 512.
  - A pax 'x' header comes before an entry only when its name or link name is over 100 bytes or not ASCII. It has
    the name "././@PaxHeader", mode/uid/gid/mtime 0, empty uname/gname, and records "<len> path=<v>\n" then
    "<len> linkpath=<v>\n" (<len> counts the whole record including itself). A directory's pax path keeps its
    trailing "/". The ustar name field of such an entry holds the name ASCII-encoded with "?" replacements,
    truncated to 100 bytes. Non-UTF-8 names (pax hdrcharset=BINARY) and files of 8 GiB or more (pax size) are
    refused, so neither case occurs.
  - uid 0, gid 0, mtime 0 everywhere. Entries are sorted by their path WITHOUT the trailing "/", compared by
    Unicode code point (= UTF-8 byte order; a JavaScript port must compare code points or UTF-8 bytes, not UTF-16
    code units). Every parent directory is emitted (mode 0755).
  - The archive ends with two zero blocks and is padded with NULs to a multiple of 10240 bytes.
Owner 0 is correct: the image runs as 65532, which only needs read (and, for binaries, execute) bits.

usage:
  python3 -I oci_layer.py [--platform=linux/<amd64|arm64>] OUT.tar DEST=SRC[:MODE] ...
    --platform  the target platform of this layer. Every regular file that starts with an ELF header must be a
          64-bit little-endian ELF (EI_CLASS 2, EI_DATA 1) for that CPU (e_machine 62 = x86_64 for amd64, 183 =
          aarch64 for arm64), and no file may be a Mach-O binary (thin, or fat with 1-19 architectures). This is
          the guard against packing the previous platform's output, because Bazel reuses one output path for
          every --platforms value.
    DEST  absolute path in the image, e.g. /usr/local/bin/server. It is normalised ("//" collapsed, a trailing "/"
          dropped); a ".." segment is an error.
    SRC   a file, or a directory copied recursively (a runfiles tree). In a directory, a RELATIVE symlink whose
          target resolves lexically inside SRC is kept as a symlink, and its target must exist: rules_python's venv
          `bin/python3 -> ../../../<interpreter>` must stay a link for the venv to work. Every other symlink is
          dereferenced, as rules_pkg does: Bazel points runfiles at the execroot and the source tree with absolute
          links. A directory reached twice through different links (a DAG, as in a pnpm node_modules) is copied
          each time; a directory that is its own ancestor (a cycle) is an error.
    MODE  3 or 4 octal digits after the LAST ':' (e.g. :0755), for a FILE source only. Without MODE, a file is 0755
          if any execute bit (0o111) is set on the dereferenced file, otherwise 0644, and so is every file in a
          directory. Directories are always 0755, kept symlinks 0777; setuid/setgid/sticky bits are never written.
  python3 -I oci_layer.py --interp=linux/<amd64|arm64> PATH...
    prints the distroless base family the layer's files need, over EVERY ELF in PATH... (directories are walked):
    "cc" if any ELF has the glibc interpreter of that platform (/lib64/ld-linux-x86-64.so.2 or
    /lib/ld-linux-aarch64.so.1), "static" if none has a PT_INTERP. Any other interpreter (musl, a custom path),
    a wrong-arch ELF, or no ELF at all is an error.
  python3 -I oci_layer.py --vectors            prints the synthetic vectors as a JSON list (no file written)
  python3 -I oci_layer.py --write-vectors FILE replaces FILE's "synthetic" and "interp" sections, keeps the rest

Rules that make the layer independent of the machine and the checkout path:
  - A directory SRC whose name (as given) ends in ".runfiles" has its top-level "MANIFEST" skipped. Bazel's runfiles
    manifest maps every runfile to an ABSOLUTE output-base path ($HOME, the checkout path), and a directory-based
    runfiles tree does not need it. "_repo_mapping" is kept: it holds repository names only.
  - Only content and the normalised mode go into the tar: no owner, no time, no xattrs, no hardlinks (a hardlink is
    written as a regular file).

Errors (exit 1, no output written, nothing left behind): a dangling symlink (kept or dereferenced); a symlink
cycle; an unreadable directory; a special file (fifo, socket, device); two specs producing the same entry; a file
and a directory at the same path (either order); a malformed spec or DEST; :MODE on a directory; with --platform,
an ELF file for another CPU or class, or a Mach-O file.
"""
import hashlib
import json
import os
import posixpath
import re
import stat
import sys
import tarfile
import tempfile

_MODE = re.compile(r"^(?P<src>.+):(?P<mode>[0-7]{3,4})$")
_MAX_SIZE = 8 * 1024 ** 3 - 1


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


def _stat(path: str) -> os.stat_result:
    try:
        return os.stat(path)  # follows links
    except FileNotFoundError:
        if os.path.islink(path):
            raise LayerError(f"dangling symlink: {path} -> {os.readlink(path)}") from None
        raise LayerError(f"no such file: {path}") from None


def _file(path: str, st: os.stat_result, mode: int | None):
    if not stat.S_ISREG(st.st_mode):
        raise LayerError(f"special file (not a regular file, directory or symlink): {path}")
    if st.st_size > _MAX_SIZE:
        raise LayerError(f"file of 8 GiB or more (needs a pax size record, not supported): {path}")
    return mode if mode is not None else (0o755 if st.st_mode & 0o111 else 0o644)


def _walk(src: str, dest: str, top: str, skip_manifest: bool, chain: tuple[str, ...]):
    yield dest, None, 0o755
    try:
        names = sorted(os.listdir(src))
    except OSError as e:
        raise LayerError(f"unreadable directory: {src} ({e.strerror})") from None
    for n in names:
        path = os.path.join(src, n)
        if skip_manifest and len(chain) == 1 and n == "MANIFEST":
            continue
        link = _inner_link(path, top)
        if link is not None:
            _stat(path)  # a kept link must point at something
            yield f"{dest}/{n}", ("->", link), 0o777
            continue
        st = _stat(path)
        if stat.S_ISDIR(st.st_mode):
            real = os.path.realpath(path)
            if real in chain:
                raise LayerError(f"symlink cycle: {path} leads back to its ancestor {real}")
            yield from _walk(path, f"{dest}/{n}", top, skip_manifest, chain + (real,))
        else:
            yield f"{dest}/{n}", path, _file(path, st, None)


def _entries(dest: str, src: str, mode: str | None):
    st = _stat(src)
    if stat.S_ISDIR(st.st_mode):
        if mode is not None:
            raise LayerError(f":MODE applies to a file, not to the directory {src}")
        top = os.path.abspath(src)
        skip = os.path.basename(os.path.normpath(src)).endswith(".runfiles")
        yield from _walk(src, dest, top, skip, (os.path.realpath(src),))
    else:
        yield dest, src, _file(src, st, int(mode, 8) if mode else None)


def _dest(dest: str, spec: str) -> str:
    if not dest.startswith("/"):
        raise LayerError(f"malformed spec (DEST must be absolute): {spec}")
    if ".." in dest.split("/"):
        raise LayerError(f"malformed spec ('..' in DEST): {spec}")
    norm = posixpath.normpath(dest).lstrip("/")
    if not norm or norm == ".":
        raise LayerError(f"malformed spec (DEST is the root): {spec}")
    return norm


# ---- ELF and Mach-O --------------------------------------------------------------------------------------------
_ELF_MACHINE = {"linux/amd64": 62, "linux/arm64": 183}
_GLIBC_INTERP = {"linux/amd64": "/lib64/ld-linux-x86-64.so.2", "linux/arm64": "/lib/ld-linux-aarch64.so.1"}
_MACHO_THIN = {b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe"}
_MACHO_FAT = {b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"}


def _is_macho(head: bytes) -> bool:
    if head[:4] in _MACHO_THIN:
        return True
    # 0xcafebabe is also the Java class-file magic; a fat Mach-O has a small architecture count there, while a
    # class file has its version (major >= 45) in the same four bytes.
    return head[:4] in _MACHO_FAT and len(head) >= 8 and 0 < int.from_bytes(head[4:8], "big") < 20


def elf_info(path: str) -> dict | None:
    """None if not ELF; else {class, data, machine, interp} (interp None when there is no PT_INTERP)."""
    with open(path, "rb") as fh:
        head = fh.read(64)
        if head[:4] != b"\x7fELF":
            return None
        info = {"class": head[4] if len(head) > 4 else 0, "data": head[5] if len(head) > 5 else 0,
                "machine": None, "interp": None}
        if len(head) < 20 or info["class"] != 2 or info["data"] != 1:
            return info
        info["machine"] = int.from_bytes(head[18:20], "little")
        if len(head) < 64:  # too short for program headers: no PT_INTERP
            return info
        phoff = int.from_bytes(head[32:40], "little")
        phentsize = int.from_bytes(head[54:56], "little")
        phnum = int.from_bytes(head[56:58], "little")
        for i in range(phnum):
            fh.seek(phoff + i * phentsize)
            ph = fh.read(56)
            if len(ph) < 56:
                break
            if int.from_bytes(ph[0:4], "little") == 3:  # PT_INTERP
                off = int.from_bytes(ph[8:16], "little")
                size = int.from_bytes(ph[32:40], "little")
                fh.seek(off)
                info["interp"] = fh.read(size).rstrip(b"\0").decode("ascii", "replace")
                break
        return info


def _check_arch(path: str, name: str, platform: str) -> None:
    with open(path, "rb") as fh:
        head = fh.read(8)
    if _is_macho(head):
        raise LayerError(f"wrong architecture: /{name} is a Mach-O binary, not {platform}")
    info = elf_info(path)
    if info is None:
        return
    if info["class"] != 2 or info["data"] != 1 or info["machine"] is None:
        raise LayerError(f"wrong architecture: /{name} is ELF class {info['class']} data {info['data']}, {platform} needs a 64-bit little-endian ELF")
    if info["machine"] != _ELF_MACHINE[platform]:
        raise LayerError(f"wrong architecture: /{name} is ELF e_machine {info['machine']}, {platform} needs {_ELF_MACHINE[platform]}")


def _files_under(path: str):
    if os.path.isdir(path):
        for root, _dirs, files in os.walk(path, followlinks=True):
            for f in sorted(files):
                p = os.path.join(root, f)
                if os.path.isfile(p):
                    yield p
    else:
        yield path


def base_family(paths: list[str], platform: str) -> str:
    """'static' or 'cc' for the files that go into the layer, per DESIGN §7.6.

    Every ELF among `paths` (directories are walked) is checked for the platform. The family is 'cc' if ANY ELF has
    the platform's glibc interpreter, 'static' if none has a PT_INTERP. Any other interpreter is an error, and so is
    finding no ELF at all. It is decided over all ELFs, not only the entrypoint, because a runfiles tree's
    entrypoint can be static while what it runs is not: the rules_js launcher stub is static and execs a dynamic
    node; the rules_python launcher is a script that runs a dynamic python."""
    if platform not in _ELF_MACHINE:
        raise LayerError(f"unsupported platform {platform}")
    seen_elf, family = False, "static"
    for top in paths:
        for path in _files_under(top):
            _check_arch(path, os.path.basename(path), platform)
            info = elf_info(path)
            if info is None:
                continue
            seen_elf = True
            if info["interp"] is None:
                continue
            if info["interp"] != _GLIBC_INTERP[platform]:
                raise LayerError(f"unsupported ELF interpreter {info['interp']} in {path} for {platform}: the distroless "
                                 f"bases provide {_GLIBC_INTERP[platform]} (glibc) or nothing (static)")
            family = "cc"
    if not seen_elf:
        raise LayerError(f"no ELF executable in {', '.join(paths)}")
    return family


# ---- the layer -------------------------------------------------------------------------------------------------
def build(out: str, specs: list[str], platform: str | None = None) -> None:
    if platform is not None and platform not in _ELF_MACHINE:
        raise LayerError(f"unsupported --platform {platform} (one of {', '.join(_ELF_MACHINE)})")
    items: dict[str, tuple[str | tuple[str, str] | None, int]] = {}
    for spec in specs:
        dest, sep, rest = spec.partition("=")
        if not sep or not rest:
            raise LayerError(f"malformed spec (want DEST=SRC[:MODE]): {spec}")
        dest = _dest(dest, spec)
        m = _MODE.match(rest)
        src, mode = (m["src"], m["mode"]) if m and not os.path.exists(rest) else (rest, None)
        for name, path, md in _entries("/" + dest, src, mode):
            name = name.lstrip("/")
            try:
                name.encode("utf-8")
            except UnicodeEncodeError:
                raise LayerError(f"a name that is not UTF-8: {name!r}") from None
            parts = name.split("/")
            for i in range(1, len(parts)):  # parent directories
                parent = "/".join(parts[:i])
                if parent in items and items[parent][0] is not None and not isinstance(items[parent][0], tuple):
                    raise LayerError(f"a file and a directory share a path: /{parent}")
                if parent in items and isinstance(items[parent][0], tuple):
                    raise LayerError(f"a symlink and a directory share a path: /{parent}")
                items.setdefault(parent, (None, 0o755))
            if name in items:
                prev = items[name][0]
                if prev is not None and path is not None:
                    raise LayerError(f"two specs produce the same entry: /{name}")
                if (prev is None) != (path is None):
                    raise LayerError(f"a file and a directory share a path: /{name}")
            items[name] = (path, md)
    if platform is not None:  # check everything before writing anything
        for name, (path, _) in items.items():
            if isinstance(path, str):
                _check_arch(path, name, platform)
    with tarfile.open(out, "w", format=tarfile.PAX_FORMAT) as tar:
        for name in sorted(items):  # code-point order of the path without its trailing "/"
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
    args = argv[1:]
    if len(args) >= 2 and args[0].startswith("--interp="):
        try:
            print(base_family(args[1:], args[0].split("=", 1)[1]))
            return 0
        except LayerError as e:
            print(f"oci_layer.py: {e}", file=sys.stderr)
            return 1
    platform = None
    if args and args[0].startswith("--platform="):
        platform = args.pop(0).split("=", 1)[1]
    if len(args) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    out = args[0]
    partial = out + ".partial"
    try:
        build(partial, args[1:], platform)
    except BaseException as e:
        if os.path.exists(partial):
            os.remove(partial)
        if isinstance(e, LayerError):
            print(f"oci_layer.py: {e}", file=sys.stderr)
            return 1
        raise
    os.replace(partial, out)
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
        "why": "rules_python venv: _main/venv/bin/python3 -> ../../../interp/bin/python3 stays inside the tree, so it stays a link",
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
        "why": "a directory that is its own ancestor (r/d/loop -> r/d) is a cycle: an error",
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
    {
        "name": "tree-diamond-dag-copied-twice",
        "why": "two links to one directory (a pnpm-style node_modules DAG) are not a cycle: the directory is copied at both paths",
        "fixture": [
            {"path": "store/pkg/index.js", "type": "file", "content": "module.exports = 1\n"},
            {"path": "r/a/pkg", "type": "symlink_abs", "target": "store/pkg"},
            {"path": "r/b/pkg", "type": "symlink_abs", "target": "store/pkg"},
        ],
        "args": ["/app/r=r"],
    },
    {
        "name": "sort-order-path-without-slash",
        "why": "entries sort by path without the trailing '/', by code point: x, x.y, x/a ('.' 0x2E < '/' 0x2F)",
        "fixture": [
            {"path": "r/x/a", "type": "file", "content": "a\n"},
            {"path": "r/x.y", "type": "file", "content": "xy\n"},
        ],
        "args": ["/app/r=r"],
    },
    {
        "name": "dest-normalised",
        "why": "DEST is normalised: '//' collapsed and a trailing '/' dropped",
        "fixture": [{"path": "f", "type": "file", "content": "f\n"}],
        "args": ["/usr//local/bin/tool/=f:0755"],
    },
    {
        "name": "error-dangling-in-tree-link",
        "why": "a relative link inside the tree whose target does not exist is an error, not a kept 0777 link",
        "fixture": [{"path": "r/gone", "type": "symlink", "target": "nowhere"}],
        "args": ["/app/r=r"],
        "expect_error": "dangling symlink",
    },
    {
        "name": "error-file-then-directory",
        "why": "a file at /a and an entry under /a/ cannot both exist: an error in either order",
        "fixture": [{"path": "f1", "type": "file", "content": "1\n"}, {"path": "f2", "type": "file", "content": "2\n"}],
        "args": ["/a=f1", "/a/b=f2"],
        "expect_error": "a file and a directory share a path",
    },
    {
        "name": "error-directory-then-file",
        "why": "the reverse order of error-file-then-directory",
        "fixture": [{"path": "f1", "type": "file", "content": "1\n"}, {"path": "f2", "type": "file", "content": "2\n"}],
        "args": ["/a/b=f2", "/a=f1"],
        "expect_error": "a file and a directory share a path",
    },
    {
        "name": "error-dest-dotdot",
        "why": "a '..' segment in DEST is refused",
        "fixture": [{"path": "f", "type": "file", "content": "f\n"}],
        "args": ["/app/../etc/passwd=f"],
        "expect_error": "malformed spec",
    },
    {
        "name": "error-mode-on-directory",
        "why": ":MODE applies to one file; on a directory it is an error, not silently ignored",
        "fixture": [{"path": "r/f", "type": "file", "content": "f\n"}],
        "args": ["/app/r=r:0755"],
        "expect_error": ":MODE applies to a file",
    },
    {
        "name": "error-platform-elf32",
        "why": "a 32-bit ELF (EI_CLASS 1) is refused even with e_machine 62/183 (x32, ilp32)",
        "platform": "linux/amd64",
        "fixture": [{"path": "bin", "type": "file", "content_hex": "7f454c460101010000000000000000000200" + "3e00" + "01000000", "executable": True}],
        "args": ["/usr/local/bin/server=bin:0755"],
        "expect_error": "wrong architecture",
    },
    {
        "name": "error-platform-macho-fat",
        "why": "a fat (universal) Mach-O, 0xcafebabe with 2 architectures, is a host binary",
        "platform": "linux/arm64",
        "fixture": [{"path": "bin", "type": "file", "content_hex": "cafebabe00000002", "executable": True}],
        "args": ["/usr/local/bin/server=bin:0755"],
        "expect_error": "wrong architecture",
    },
    {
        "name": "java-class-file-is-not-macho",
        "why": "0xcafebabe followed by a class-file version (major 65) is a Java class, not a Mach-O: accepted",
        "platform": "linux/amd64",
        "fixture": [{"path": "A.class", "type": "file", "content_hex": "cafebabe00000041"}],
        "args": ["/app/A.class=A.class"],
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


def fake_elf(machine: int, interp: str | None) -> bytes:
    """A minimal ELF64 little-endian executable header, with one PT_INTERP program header when `interp` is set."""
    eh = bytearray(64)
    eh[0:4] = b"\x7fELF"
    eh[4], eh[5], eh[6] = 2, 1, 1
    eh[16:18] = (2).to_bytes(2, "little")            # ET_EXEC
    eh[18:20] = machine.to_bytes(2, "little")
    eh[20:24] = (1).to_bytes(4, "little")
    eh[32:40] = (64).to_bytes(8, "little")           # e_phoff
    eh[52:54] = (64).to_bytes(2, "little")           # e_ehsize
    eh[54:56] = (56).to_bytes(2, "little")           # e_phentsize
    eh[56:58] = (1 if interp else 0).to_bytes(2, "little")
    if not interp:
        return bytes(eh)
    s = interp.encode() + b"\0"
    ph = bytearray(56)
    ph[0:4] = (3).to_bytes(4, "little")              # PT_INTERP
    ph[8:16] = (120).to_bytes(8, "little")           # p_offset
    ph[32:40] = len(s).to_bytes(8, "little")         # p_filesz
    return bytes(eh) + bytes(ph) + s


INTERP = [
    {"name": "static-amd64", "platform": "linux/amd64", "machine": 62, "interp": None, "expect": "static"},
    {"name": "glibc-amd64", "platform": "linux/amd64", "machine": 62, "interp": "/lib64/ld-linux-x86-64.so.2", "expect": "cc"},
    {"name": "glibc-arm64", "platform": "linux/arm64", "machine": 183, "interp": "/lib/ld-linux-aarch64.so.1", "expect": "cc"},
    {"name": "error-arm64-interp-on-amd64", "platform": "linux/amd64", "machine": 62, "interp": "/lib/ld-linux-aarch64.so.1", "expect_error": "unsupported ELF interpreter"},
    {"name": "error-musl", "platform": "linux/amd64", "machine": 62, "interp": "/lib/ld-musl-x86_64.so.1", "expect_error": "unsupported ELF interpreter"},
    {"name": "error-wrong-machine", "platform": "linux/arm64", "machine": 62, "interp": None, "expect_error": "wrong architecture"},
]


def interp_vectors() -> list[dict]:
    out = []
    with tempfile.TemporaryDirectory() as tmp:
        for v in INTERP:
            data = fake_elf(v["machine"], v["interp"])
            path = os.path.join(tmp, v["name"])
            with open(path, "wb") as fh:
                fh.write(data)
            try:
                got, err = base_family([path], v["platform"]), None
            except LayerError as e:
                got, err = None, str(e)
            if "expect" in v and got != v["expect"]:
                raise SystemExit(f"interp vector {v['name']}: expected {v['expect']}, got {got} / {err}")
            if "expect_error" in v and (err is None or v["expect_error"] not in err):
                raise SystemExit(f"interp vector {v['name']}: expected error {v['expect_error']!r}, got {got} / {err}")
            out.append({**v, "elf_hex": data.hex()})
    return out


if __name__ == "__main__":
    if sys.argv[1:] == ["--vectors"]:
        json.dump(vectors(), sys.stdout, indent=2)
        sys.stdout.write("\n")
        sys.exit(0)
    if len(sys.argv) == 3 and sys.argv[1] == "--write-vectors":
        with open(sys.argv[2]) as fh:
            doc = json.load(fh)
        doc["synthetic"] = vectors()
        doc["interp"] = interp_vectors()
        with open(sys.argv[2] + ".partial", "w") as fh:
            json.dump(doc, fh, indent=2)
            fh.write("\n")
        os.replace(sys.argv[2] + ".partial", sys.argv[2])
        sys.exit(0)
    sys.exit(main(sys.argv))
