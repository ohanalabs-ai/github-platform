#!/usr/bin/env python3
"""license_check.py: the reference rules of actions/licenses/check (DESIGN-bazel-build-coverage.md §10.9).

REFERENCE IMPLEMENTATION AND EXPECTED-RESULT GENERATOR. NEVER RUN IN CI. The action is TypeScript run by
actions/github-script; its license.test.ts must reproduce expected.json (next to this file) exactly: the verdict
and the reason code of every package, and the counts, for every fixture and distribution. Python standard library.

usage:
  python3 -I license_check.py SBOM.json [--distribution internal|shipped] [--allowlist FILE]...
      prints the report as JSON; exit 1 when the result is "fail"
  python3 -I license_check.py --write-expected expected.json
      recomputes expected.json for every fixture in fixtures/ under both distributions

Rules, the owner's in-session decisions of 2026-12-02 (DESIGN §17 L-a..L-d):
  For each package (the SBOM's document-root package is skipped), the licence TERMS are the SPDX ids and
  LicenseRef-* ids in its licence field(s), with "X WITH Y" kept as one term. Debian packages list the UNION of every
  file's licence (Syft joins them with AND), so a term is evidence, not the licence of the shipped binary.
  Classes of term:
    gpl3        GPL-3.0[-only|-or-later|+], or a LicenseRef naming GPL-3 without an exception
    gpl3-exc    GPL-3.0* WITH an exception that attaches to GPL-3: GCC-exception-3.1, Autoconf-exception-3.0,
                Autoconf-exception-generic-3.0, Bison-exception-2.2; or a LicenseRef naming GPL-3 and an autoconf,
                libtool or bison exception
    agpl3       AGPL-3.0*
    lgpl3       LGPL-3.0*
    sleepycat   Sleepycat
    other       anything else (GPL-2.0, MIT, ...)
  A term "GPL-3.0* WITH <id>" whose exception does NOT attach to GPL-3 (e.g. LLVM-exception, Classpath-exception-2.0)
  is gpl3.
  Verdict, first match wins:
    1. allowlisted   (purl type, name) is in the allowlist, and the entry's "only" permits this distribution  -> pass;
                     an entry with "only": "internal" under distribution shipped                          -> FAIL
    2. gpl3/agpl3    any such term                                                                       -> FAIL
    3. sleepycat     internal: pass ("runs on our servers"); shipped: FAIL                               (L-c)
    4. lgpl3         an OS package (deb, rpm, apk: a shared library) -> pass. A statically linked ecosystem
                     (golang, cargo): internal -> report, shipped -> FAIL. Any other type -> report.     (L-c)
    5. unknown       no term at all (NOASSERTION, none, or a LicenseRef-<64 hex> Syft uses for an unparsed
                     copyright file) -> report, never fails                                           (L-b)
    6. ok            -> pass
  The result is "fail" if any package FAILs, else "pass".
"""
import json
import os
import re
import sys

GPL3_EXCEPTIONS = {"GCC-exception-3.1", "Autoconf-exception-3.0", "Autoconf-exception-generic-3.0", "Bison-exception-2.2"}
OS_TYPES = {"deb", "rpm", "apk", "alpm"}
STATIC_TYPES = {"golang", "cargo"}
_HEX_REF = re.compile(r"^LicenseRef-[0-9a-f]{64}$")
_GPL3 = re.compile(r"^(LicenseRef-)?GPL-3(\.0)?([-+]|$|-only|-or-later)", re.I)
_AGPL3 = re.compile(r"^(LicenseRef-)?AGPL-3", re.I)
_LGPL3 = re.compile(r"^(LicenseRef-)?LGPL-3", re.I)


def _terms(expr: str | None) -> list[str]:
    if not expr or expr in ("NOASSERTION", "NONE"):
        return []
    toks = [t for t in re.split(r"[()\s]+", expr) if t]
    out, i = [], 0
    while i < len(toks):
        t = toks[i]
        if t in ("AND", "OR"):
            i += 1
            continue
        if i + 2 < len(toks) and toks[i + 1] == "WITH":
            out.append(f"{t} WITH {toks[i + 2]}")
            i += 3
            continue
        out.append(t)
        i += 1
    return [t for t in out if not _HEX_REF.match(t)]


def classify(term: str) -> str:
    base, _, exc = term.partition(" WITH ")
    if _AGPL3.match(base):
        return "agpl3"
    if _LGPL3.match(base):
        return "lgpl3"
    if base == "Sleepycat":
        return "sleepycat"
    if _GPL3.match(base):
        if exc:
            return "gpl3-exc" if exc in GPL3_EXCEPTIONS else "gpl3"
        if base.startswith("LicenseRef-") and re.search(r"(autoconf|libtool|bison).*exception|exception.*(autoconf|libtool|bison)", base, re.I):
            return "gpl3-exc"
        if base.startswith("LicenseRef-") and "exception" in base.lower():
            return "gpl3"  # an exception we do not know attaches to GPL-3
        return "gpl3"
    return "other"


def packages(doc: dict) -> list[dict]:
    """[{name, version, type, terms}] from an SPDX 2.3 JSON or a Syft JSON document."""
    out = []
    if "packages" in doc:  # SPDX
        for p in doc["packages"]:
            if p.get("SPDXID", "").startswith("SPDXRef-DocumentRoot"):
                continue
            purl = next((r["referenceLocator"] for r in p.get("externalRefs", []) if r.get("referenceType") == "purl"), "")
            terms = _terms(p.get("licenseDeclared")) or _terms(p.get("licenseConcluded"))
            out.append({"name": p.get("name", ""), "version": p.get("versionInfo", ""), "type": _ptype(purl), "terms": terms})
    elif "artifacts" in doc:  # Syft JSON
        for a in doc["artifacts"]:
            terms = []
            for lic in a.get("licenses") or []:
                terms += _terms(lic.get("spdxExpression") or lic.get("value"))
            out.append({"name": a.get("name", ""), "version": a.get("version", ""), "type": _ptype(a.get("purl", "")), "terms": terms})
    else:
        raise SystemExit("not an SPDX or Syft JSON document")
    return sorted(out, key=lambda p: (p["type"], p["name"], p["version"]))


def _ptype(purl: str) -> str:
    m = re.match(r"^pkg:([^/]+)/", purl or "")
    return m.group(1) if m else "unknown"


def load_allowlist(paths: list[str]) -> dict:
    entries = {}
    for path in paths:
        with open(path) as fh:
            for e in json.load(fh)["entries"]:
                entries[(e["type"], e["name"])] = e
    return entries


def verdict(pkg: dict, distribution: str, allow: dict) -> tuple[str, str]:
    """(verdict, reason) with verdict in pass | report | fail."""
    classes = {classify(t) for t in pkg["terms"]}
    entry = allow.get((pkg["type"], pkg["name"]))
    if entry and entry.get("only", "any") in ("any", distribution):
        return "pass", "allowlisted"
    if entry:  # allowlisted for internal only, and this image is shipped (owner decision L-c)
        return "fail", f"allowlisted-{entry['only']}-only"
    if "gpl3" in classes or "agpl3" in classes:
        return "fail", "agpl3" if "agpl3" in classes and "gpl3" not in classes else "gpl3"
    if "sleepycat" in classes:
        return ("pass", "sleepycat-internal") if distribution == "internal" else ("fail", "sleepycat-shipped")
    if "lgpl3" in classes:
        if pkg["type"] in OS_TYPES:
            return "pass", "lgpl3-dynamic"
        if pkg["type"] in STATIC_TYPES:
            return ("report", "lgpl3-static-internal") if distribution == "internal" else ("fail", "lgpl3-static-shipped")
        return "report", "lgpl3-other"
    if not pkg["terms"]:
        return "report", "unknown"
    return "pass", "ok"


def check(doc: dict, distribution: str, allow: dict) -> dict:
    rows = []
    for p in packages(doc):
        v, why = verdict(p, distribution, allow)
        rows.append({"type": p["type"], "name": p["name"], "version": p["version"], "verdict": v, "reason": why})
    counts = {k: sum(1 for r in rows if r["verdict"] == k) for k in ("pass", "report", "fail")}
    counts["packages"] = len(rows)
    counts["allowlisted"] = sum(1 for r in rows if r["reason"] == "allowlisted")
    counts["unknown"] = sum(1 for r in rows if r["reason"] == "unknown")
    return {"result": "fail" if counts["fail"] else "pass", "distribution": distribution, "counts": counts, "packages": rows}


def main(argv: list[str]) -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    if len(argv) == 3 and argv[1] == "--write-expected":
        allow = load_allowlist([os.path.join(here, "allowlist.json")])
        fx = os.path.join(here, "fixtures")
        exp = {"about": "Expected results of actions/licenses/check for every fixture x distribution, from license_check.py with allowlist.json. license.test.ts must reproduce result, counts and every package's verdict and reason.", "cases": []}
        for f in sorted(os.listdir(fx)):
            with open(os.path.join(fx, f)) as fh:
                doc = json.load(fh)
            for dist in ("internal", "shipped"):
                r = check(doc, dist, allow)
                exp["cases"].append({"fixture": f"fixtures/{f}", "distribution": dist, "result": r["result"], "counts": r["counts"],
                                     "not_pass": [x for x in r["packages"] if x["verdict"] != "pass"], "packages": r["packages"]})
        with open(argv[2] + ".partial", "w") as fh:
            json.dump(exp, fh, indent=1)
            fh.write("\n")
        os.replace(argv[2] + ".partial", argv[2])
        return 0
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    sbom, dist, lists = argv[1], "internal", [os.path.join(here, "allowlist.json")]
    rest = argv[2:]
    while rest:
        flag = rest.pop(0)
        if flag == "--distribution":
            dist = rest.pop(0)
        elif flag == "--allowlist":
            lists.append(rest.pop(0))
    if dist not in ("internal", "shipped"):
        raise SystemExit("--distribution must be internal or shipped")
    with open(sbom) as fh:
        r = check(json.load(fh), dist, load_allowlist(lists))
    json.dump(r, sys.stdout, indent=1)
    sys.stdout.write("\n")
    return 1 if r["result"] == "fail" else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
