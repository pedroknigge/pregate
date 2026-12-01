// Bounded Alloy model of PREGATE's path-scope and layer policy.
//
// Code under study:
//   src/paths.ts        matches(), inScope(), layerOf(), specificity()
//   src/evaluate.ts     checkImports(), allowed()
//   src/contract.ts     layersGrow(), mayOverlap(), widens()
//   src/scope.ts        detectExclusions(), dropsLayer(), protectedPath()
//   src/onboard.ts      scopeCoverage()
//
// The model is intentionally small.  `check ... for 3` bounds File, Layer and
// Glob to three atoms each.  The assertions are consequences of the predicates
// below; a counterexample would mean the encoding is inconsistent, or that a
// rule was omitted.  This is a bounded consistency check, not a proof about
// every repository.
//
// The real layerOf() picks the most specific glob, then declaration order on a
// tie.  Here util/ordering[Glob] supplies the tie-breaker: the later glob wins.

module Scope

open util/ordering[Glob] as G

abstract sig File {}
sig Layer {
  mayImport: set Layer
}
sig Glob {
  matches: set File,
  layer: one Layer
}

one sig Project {
  include: set File,
  exclude: set File,
  layers: set Layer,
  globs: set Glob,
  imports: File -> File,
  protected: set File,
  requests: set File
}

// Every file the contract analyzes.  exclude wins over include (src/paths.ts).
fun inScope: set File { Project.include - Project.exclude }

// A file named by both include and exclude is explicitly excluded.
fun excludedByScope: set File { Project.include & Project.exclude }

// A file no include glob names is outside the proposed scope.
fun outsideScope: set File { File - Project.include }

// The gate denies a protected path before scope is consulted.  The one
// exception is an agent-proposed request under .pregate/requests (src/paths.ts:
// REQUESTS is checked before protects()).
fun writable: set File { (File - Project.protected) + Project.requests }

// The most specific matching glob names the layer.  A file that matches no
// glob has no layer.  Ties follow the glob order.
fun layerOf: File -> Layer {
  { f: File, l: Layer |
      some g: Project.globs |
        f in g.matches and g.layer = l and
        no g2: Project.globs |
          f in g2.matches and (g2.layer != l) and G/gt[g2, g]
  }
}

// A layer with mayImport = "*" may reach every layer.  In this bounded model
// "*" is the whole Project.layers set, exactly as allowed() treats it.
fun restricted: set Layer {
  { l: Project.layers | l.mayImport != Project.layers }
}

// The edges checkImports() would report: a source in a restricted layer whose
// resolved destination has no layer, a different layer, or a layer not named by
// mayImport.
fun disallowedEdges: File -> File {
  { f: File, g: File |
      f -> g in Project.imports
      and some layerOf[f]
      and layerOf[f] in restricted
      and (no layerOf[g] or
           (layerOf[g] != layerOf[f] and layerOf[g] not in layerOf[f].mayImport))
  }
}

// The modelled repository is well formed: every glob belongs to a declared
// layer, every mayImport target is declared, requests are a protected subset,
// and every actual import obeys the layer policy.
fact WellFormed {
  some File
  some Layer
  some Glob
  Project.layers = Layer
  Project.globs = Glob
  some Project.include
  some Project.protected
  some Project.requests
  some Project.imports
  Project.requests in Project.protected
  all g: Project.globs | g.layer in Project.layers
  all l: Project.layers | l.mayImport in Project.layers
  no disallowedEdges
}

// exclude always defeats include.
assert ExcludedWins {
  no f: File | f in Project.exclude and f in inScope
}

// The protected tree is not writable, except the reviewed request channel.
assert ProtectedPathNotWritable {
  no f: File | f in Project.protected and f not in Project.requests and f in writable
}

// Every actual import is permitted by the source layer's mayImport policy.
assert ImportEdgeAllowed {
  no disallowedEdges
}

// Every file has exactly one classification: in scope, excluded, or outside.
assert CompleteCoverage {
  File = inScope + excludedByScope + outsideScope
  no (inScope & excludedByScope)
  no (inScope & outsideScope)
  no (excludedByScope & outsideScope)
}

// The derivation assigns at most one layer to a file, and every assigned layer
// is backed by a matching glob of that layer.
assert NoLayerLeak {
  all f: File | lone layerOf[f]
  all f: File | all l: layerOf[f] | some g: Project.globs | g.layer = l and f in g.matches
}

// A witness keeps the model from being vacuously unsatisfiable.
run {} for 3

check ExcludedWins for 3
check ProtectedPathNotWritable for 3
check ImportEdgeAllowed for 3
check CompleteCoverage for 3
check NoLayerLeak for 3
