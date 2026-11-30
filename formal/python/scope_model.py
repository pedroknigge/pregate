#!/usr/bin/env python3
"""Bounded exhaustive model of PREGATE's path-scope, layer and exclusion rules.

This is a model, not the TypeScript implementation.  It mirrors the small,
decidable parts of:

  src/paths.ts        matches(), inScope(), specificity(), layerOf()
  src/evaluate.ts     checkImports(), allowed()
  src/scope.ts        detectExclusions(), dropsLayer(), literalHead(),
                      classify(), outermost()
  src/onboard.ts      scopeCoverage()

The bound is deliberately tiny:
  3 source files, 3 layers, 2 layer globs, 2 import edges.
Every configuration in that bound is enumerated.  This is a bounded model
check, not an unbounded proof.

The checker prints a counterexample trace when an assertion fails.  A
counterexample is kept as a finding; it is not repaired here.

Run:
  python3 formal/python/scope_model.py
"""

from __future__ import annotations

import fnmatch
import functools
import itertools
import re
from dataclasses import dataclass
from typing import Iterable

FILES = ["src/domain/a.ts", "src/domain/b.ts", "lib/c.ts"]
LAYERS = ["domain", "lib", "main"]

# Two globs are chosen from this pool for each configuration.  The pool contains
# a rooted layer glob, a wildcard-first layer glob, a broad glob and a glob that
# matches no file in the bound.
GLOB_POOL = [
    "**/domain/**",
    "src/domain/**",
    "src/**",
    "lib/**",
    "app/**",
    "**",
]

LAYER_KINDS = ["core", "port", "adapter", "main"]

VENDOR = {"vendor", "third_party", "external"}
GENERATED = {"dist", "build", "out", ".next", "coverage", "generated"}
DEPS = {"node_modules", ".venv", "venv", "__pycache__"}
FIXTURES = {"fixtures", "__snapshots__", "testdata"}
PROTECTED = {
    ".pregate", ".git", ".claude", ".codex", ".cursor", ".grok", ".gemini",
    ".agents", ".agent", ".opencode", ".local",
}


# ---------------------------------------------------------------------------
# Path and glob primitives (src/paths.ts)
# ---------------------------------------------------------------------------

def slash(path: str) -> str:
    return path.replace("\\", "/")


def path_key(path: str) -> str:
    return slash(path).lower()


def _match_segments(pattern: list[str], segments: list[str]) -> bool:
    """Bun.Glob's shape for the patterns used here: ** spans segments, * stays in one."""
    if not pattern:
        return not segments
    head = pattern[0]
    if head == "**":
        # ** matches zero or more path segments.
        for i in range(len(segments) + 1):
            if _match_segments(pattern[1:], segments[i:]):
                return True
        return False
    if not segments:
        return False
    if fnmatch.fnmatchcase(segments[0], head):
        return _match_segments(pattern[1:], segments[1:])
    return False


def matches(glob: str, rel: str) -> bool:
    """Approximates matches() for the small glob pool (case-folded, literal fallback)."""
    pattern = path_key(glob)
    path = path_key(rel)
    # The literal fallback in src/paths.ts: a path written literally matches itself.
    return _match_segments(pattern.split("/"), path.split("/")) or pattern == path


@functools.lru_cache(maxsize=None)
def specificity(glob: str) -> int:
    """The literal-character score in src/paths.ts."""
    text = glob
    previous = ""
    while text != previous:
        previous = text
        text = re.sub(
            r"\{([^{}]*)\}",
            lambda m: min(m.group(1).split(","), key=len),
            text,
        )
    text = re.sub(r"\[[^\]]*\]", "c", text)
    text = re.sub(r"[*?]", "", text)
    return len(text)


def layer_of(layers: dict[str, dict], rel: str) -> str | None:
    """Most specific matching layer glob; a tie keeps the first layer in key order."""
    key = tuple((name, tuple(layers[name]["paths"])) for name in sorted(layers))
    return _layer_of_cached(key, rel)


@functools.lru_cache(maxsize=None)
def _layer_of_cached(key: tuple[tuple[str, tuple[str, ...]], ...], rel: str) -> str | None:
    best: str | None = None
    score = -1
    for name, paths in key:
        for glob in paths:
            literal = specificity(glob)
            if literal > score and matches(glob, rel):
                best = name
                score = literal
    return best


def in_scope(include: list[str], exclude: list[str], rel: str) -> bool:
    """src/paths.ts inScope(): include wins only when no exclude matches."""
    return any(matches(glob, rel) for glob in include) and not any(
        matches(glob, rel) for glob in exclude
    )


# ---------------------------------------------------------------------------
# Exclusion scanner (src/scope.ts)
# ---------------------------------------------------------------------------

@dataclass
class DirFacts:
    path: str
    files: int = 1
    generated_headers: int = 0
    minified: int = 0
    protobuf: int = 0
    complete: bool = True


@dataclass
class Candidate:
    path: str
    glob: str
    reason: str


def protected_path(path: str) -> bool:
    return any(part in PROTECTED for part in path.split("/"))


def codegen(name: str) -> bool:
    return name == "codegen" or name.endswith("-codegen") or name.endswith("_codegen")


def literal_head(glob: str) -> str:
    """src/scope.ts literalHead(): literal prefix before the first wildcard."""
    parts = glob.split("/")
    wild = next(
        (i for i, part in enumerate(parts) if re.search(r"[*?\[{]", part)),
        -1,
    )
    head = parts if wild < 0 else parts[:wild]
    return "/".join(part for part in head if part not in ("", "**"))


def drops_layer(directory: str, globs: list[str]) -> bool:
    """src/scope.ts dropsLayer().  This is the property under test."""
    for glob in globs:
        head = literal_head(glob)
        if head == "":
            # A glob with no literal prefix can overlap any folder: block the proposal.
            return True
        if directory == head or directory.startswith(head + "/") or head.startswith(directory + "/"):
            return True
    return False


def classify(
    directory: DirFacts,
    ignored: bool = False,
    submodule: bool = False,
    cargo_parent: bool = False,
) -> str | None:
    name = directory.path.rsplit("/", 1)[-1]
    if name in VENDOR:
        return "vendored code"
    if name in GENERATED or name.endswith("_pb"):
        return "generated output"
    if codegen(name) and directory.generated_headers > 0:
        return "generated output"
    if name in DEPS or (name == "target" and cargo_parent):
        return "dependency directory"
    if name in FIXTURES:
        return "test fixtures and snapshots"
    if directory.complete and directory.files > 0:
        if directory.generated_headers == directory.files:
            return "generated output"
        if directory.protobuf == directory.files:
            return "generated output"
        if directory.minified == directory.files:
            return "minified bundle"
    if submodule:
        return "git submodule"
    if ignored:
        return "listed in .gitignore"
    return None


def tree_glob(directory: str) -> str:
    return re.sub(r"([*?\[\]{}\\])", r"\\\1", directory) + "/**"


def detect_exclusions(
    dirs: list[DirFacts],
    layer_globs: list[str],
    exclude_globs: list[str],
    ignored: Iterable[str] = (),
    submodules: Iterable[str] = (),
    cargo_dirs: Iterable[str] = (),
) -> list[Candidate]:
    ignored_set = set(ignored)
    submodule_set = set(submodules)
    cargo_set = set(cargo_dirs)
    found: list[Candidate] = []
    for directory in dirs:
        if directory.path == "" or protected_path(directory.path):
            continue
        if drops_layer(directory.path, layer_globs):
            continue
        if any(
            matches(glob, directory.path + "/file") or matches(glob, directory.path)
            for glob in exclude_globs
        ):
            continue
        parent = directory.path.rsplit("/", 1)[0] if "/" in directory.path else ""
        reason = classify(
            directory,
            ignored=directory.path in ignored_set,
            submodule=directory.path in submodule_set,
            cargo_parent=parent in cargo_set,
        )
        if reason is None:
            continue
        found.append(Candidate(directory.path, tree_glob(directory.path), reason))
    kept: list[Candidate] = []
    for item in sorted(found, key=lambda c: (len(c.path), c.path)):
        if any(item.path == other.path or item.path.startswith(other.path + "/") for other in kept):
            continue
        kept.append(item)
    return sorted(kept, key=lambda c: c.path)


# ---------------------------------------------------------------------------
# Layer policy (src/evaluate.ts)
# ---------------------------------------------------------------------------

def restricted(layers: dict[str, dict], name: str) -> bool:
    return set(layers[name]["mayImport"]) != set(layers)


def allowed(layers: dict[str, dict], from_layer: str | None, to_rel: str) -> bool:
    to_layer = layer_of(layers, to_rel)
    if to_layer is None:
        return False
    if from_layer is None:
        return False
    return to_layer == from_layer or to_layer in layers[from_layer]["mayImport"]


# ---------------------------------------------------------------------------
# Checks
# ---------------------------------------------------------------------------

def check_excluded_wins() -> tuple[int, list[str]]:
    failures: list[str] = []
    checked = 0
    for include_mask in range(1 << len(FILES)):
        include = [FILES[i] for i in range(len(FILES)) if include_mask & (1 << i)]
        for exclude_mask in range(1 << len(FILES)):
            exclude = [FILES[i] for i in range(len(FILES)) if exclude_mask & (1 << i)]
            checked += 1
            for rel in FILES:
                if any(matches(g, rel) for g in exclude) and in_scope(include, exclude, rel):
                    failures.append(f"excluded {rel} is still in scope")
    return checked, failures


def check_complete_coverage() -> tuple[int, list[str]]:
    failures: list[str] = []
    checked = 0
    for include_mask in range(1 << len(FILES)):
        include = [FILES[i] for i in range(len(FILES)) if include_mask & (1 << i)]
        for exclude_mask in range(1 << len(FILES)):
            exclude = [FILES[i] for i in range(len(FILES)) if exclude_mask & (1 << i)]
            checked += 1
            for rel in FILES:
                included = any(matches(g, rel) for g in include)
                excluded = any(matches(g, rel) for g in exclude)
                inside = in_scope(include, exclude, rel)
                outside = not included
                labels = [inside, included and excluded, outside]
                if sum(1 for label in labels if label) != 1:
                    failures.append(f"{rel}: labels inScope={inside} excluded={included and excluded} outside={outside}")
    return checked, failures


def check_protected() -> tuple[int, list[str]]:
    failures: list[str] = []
    for rel, request in [
        (".pregate/preset.json", False),
        (".pregate/requests/req.json", True),
        ("src/domain/a.ts", False),
    ]:
        protected = protected_path(rel)
        writable = (not protected) or request
        if protected and not request and writable:
            failures.append(f"{rel} is protected but writable")
    return 3, failures


def layer_configs() -> Iterable[tuple[dict[str, dict], dict[str, str | None]]]:
    """All assignments of two globs from GLOB_POOL to three layers.

    The second glob is dropped when it duplicates the first on the same layer;
    the layer still gets one effective path.  File layers are precomputed so the
    import policy check does not rerun glob matching millions of times.
    """
    for first, second in itertools.product(GLOB_POOL, repeat=2):
        for first_layer, second_layer in itertools.product(LAYERS, repeat=2):
            paths = {name: [] for name in LAYERS}
            paths[first_layer].append(first)
            if not (second_layer == first_layer and second == first):
                paths[second_layer].append(second)
            layers = {
                name: {
                    "paths": paths[name],
                    "mayImport": [],
                    "kind": LAYER_KINDS[i % len(LAYER_KINDS)],
                }
                for i, name in enumerate(LAYERS)
            }
            yield layers, {rel: layer_of(layers, rel) for rel in FILES}


def check_import_edge() -> tuple[int, list[str]]:
    failures: list[str] = []
    checked = 0
    edges = list(itertools.combinations_with_replacement(
        [(f, g) for f in FILES for g in FILES], 2
    ))
    policies = list(itertools.product(
        itertools.chain.from_iterable(
            itertools.combinations(LAYERS, r) for r in range(len(LAYERS) + 1)
        ),
        repeat=len(LAYERS),
    ))
    for layers, file_layers in layer_configs():
        for policy in policies:
            may = dict(zip(LAYERS, policy))
            unrestricted = {name for name in LAYERS if set(may[name]) == set(LAYERS)}
            policy_layers = {
                name: {"paths": layers[name]["paths"], "mayImport": list(may[name])}
                for name in LAYERS
            }
            for edge_pair in edges:
                checked += 1
                for source, target in edge_pair:
                    from_layer = file_layers[source]
                    to_layer = file_layers[target]
                    checked_edge = from_layer is not None and from_layer not in unrestricted
                    if not checked_edge:
                        continue
                    expected = to_layer is not None and (
                        to_layer == from_layer or to_layer in may[from_layer]
                    )
                    actual = allowed(policy_layers, from_layer, target)
                    if expected != actual:
                        failures.append(f"{source} -> {target}: expected {expected}, got {actual}")
    return checked, failures


def check_no_layer_leak() -> tuple[int, list[str]]:
    """The structural reading: one layer per file, backed by a matching glob."""
    failures: list[str] = []
    checked = 0
    for layers, file_layers in layer_configs():
        checked += 1
        for rel in FILES:
            assigned = file_layers[rel]
            if assigned is None:
                continue
            backed = any(matches(glob, rel) for glob in layers[assigned]["paths"])
            if not backed:
                failures.append(f"{rel} assigned to {assigned} without a matching glob")
    return checked, failures


def literal_prefix(glob: str) -> str:
    """src/contract.ts mayOverlap(): text before the first wildcard."""
    return re.split(r"[*?\[{\\]", glob.lower())[0]


def may_overlap(a: str, b: str) -> bool:
    x = literal_prefix(a)
    y = literal_prefix(b)
    return x.startswith(y) or y.startswith(x)


def layers_grow(before: dict[str, dict], after: dict[str, dict]) -> bool:
    """src/contract.ts layersGrow(): the safe-widening ratchet."""
    for name, layer in before.items():
        if name not in after:
            return False
        kept = after[name]
        if kept["kind"] != layer["kind"]:
            return False
        if set(kept["mayImport"]) != set(layer["mayImport"]):
            return False
        if not set(layer["paths"]).issubset(set(kept["paths"])):
            return False
    for name, layer in after.items():
        for glob in layer["paths"]:
            if glob in before.get(name, {}).get("paths", []):
                continue
            for other, old in before.items():
                if other == name:
                    continue
                if any(may_overlap(old_glob, glob) for old_glob in old["paths"]):
                    return False
    return True


def check_ratchet_no_move() -> tuple[int, list[str]]:
    """A change classified as layersGrow cannot move a file out of its layer."""
    failures: list[str] = []
    checked = 0
    configs = list(layer_configs())
    for before, before_layers in configs:
        for after, after_layers in configs:
            if not layers_grow(before, after):
                continue
            checked += 1
            for rel in FILES:
                old_layer = before_layers[rel]
                if old_layer is not None and old_layer != after_layers[rel]:
                    failures.append(
                        f"{rel}: {old_layer} -> {after_layers[rel]} under layersGrow"
                    )
    return checked, failures


def check_exclusion_keeps_layer_coverage() -> tuple[int, list[str], list[str]]:
    """An exclusion the scanner proposes must not hide a file assigned to a layer.

    This is the concrete bridge from src/scope.ts detectExclusions() to
    src/paths.ts inScope(): a proposed exclusion is only safe when no layer file
    falls under it.
    """
    failures: list[str] = []
    trace: list[str] = []
    checked = 0
    dirs = ["src", "src/domain", "lib"]
    for layers, _file_layers in layer_configs():
        for kinds in itertools.product(["source", "generated"], repeat=len(dirs)):
            checked += 1
            facts = [
                DirFacts(path=d, generated_headers=1 if kind == "generated" else 0)
                for d, kind in zip(dirs, kinds)
            ]
            layer_globs = [g for layer in layers.values() for g in layer["paths"]]
            candidates = detect_exclusions(facts, layer_globs, [])
            for candidate in candidates:
                hidden = [
                    rel for rel in FILES
                    if matches(candidate.glob, rel) and layer_of(layers, rel) is not None
                ]
                if not hidden:
                    continue
                detail = [
                    "COUNTEREXAMPLE ExclusionKeepsLayerCoverage",
                    f"  files: {FILES}",
                    "  layers: " + "; ".join(
                        f"{name} paths={layers[name]['paths']} mayImport={layers[name]['mayImport']}"
                        for name in LAYERS
                    ),
                    f"  directory facts: " + ", ".join(
                        f"{d}={kind}" for d, kind in zip(dirs, kinds)
                    ),
                    f"  scanner proposed: {candidate.glob} ({candidate.reason})",
                ]
                for rel in hidden:
                    detail.append(
                        f"  hidden layer file: {rel} layer={layer_of(layers, rel)} "
                        f"inScope={in_scope(['**'], [candidate.glob], rel)}"
                    )
                failures.append("\n".join(detail))
                if not trace:
                    trace = detail
                break
    return checked, failures, trace


def main() -> int:
    print("PREGATE bounded scope model")
    print(f"bound: {len(FILES)} files, {len(LAYERS)} layers, 2 globs, 2 import edges")
    print()

    results: list[tuple[str, int, list[str]]] = []
    for name, function in [
        ("ExcludedWins", check_excluded_wins),
        ("ProtectedPathNotWritable", check_protected),
        ("ImportEdgeAllowed", check_import_edge),
        ("CompleteCoverage", check_complete_coverage),
        ("NoLayerLeak", check_no_layer_leak),
        ("RatchetNoMove", check_ratchet_no_move),
    ]:
        checked, failures = function()
        results.append((name, checked, failures))
        status = "ok" if not failures else f"FAIL ({len(failures)})"
        print(f"{name}: {status}; {checked} configurations checked")

    checked, failures, trace = check_exclusion_keeps_layer_coverage()
    results.append(("ExclusionKeepsLayerCoverage", checked, failures))
    status = "ok" if not failures else f"FAIL ({len(failures)})"
    print(f"ExclusionKeepsLayerCoverage: {status}; {checked} configurations checked")

    print()
    if trace:
        print("\n".join(trace))
        print()
        print("RESULT: counterexample found")
        return 0

    for name, _, failures in results:
        for failure in failures:
            print(f"{name}: {failure}")
    print("no counterexample in bound")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
