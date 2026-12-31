# mipviz

A web tool for exploring the structure of Mixed-Integer Programming (MIP) instances. Everything runs in the browser — SCIP and HiGHS are compiled to WebAssembly. Upload a model or browse the instance library to visualize constraint matrices, inspect presolve results, analyze symmetry, and compare solver performance.

**Live at [mipviz.mghannam.com](https://mipviz.mghannam.com)**

![mipviz demo](static/demo.gif)

[Add an Open in MIPViz button](#open-in-mipviz-from-another-website) to your website or README.

## Features

### Model Viewer
- **Upload & parse** MPS, LP, AMPL NL and QS files (including `.gz` and `.xz` compressed)
- **Sparse QUBO** uploads (`.qs`, `.qs.gz`, `.qs.xz`) use the one-based Zimpl/BiqMac upper triangle. MIPViz converts them locally to quadratic LP for SCIP, preserving `# ObjectiveOffset` and counting off-diagonal entries twice in the binary quadratic objective.
- **Objective → Matrix** shows symmetric Q in xᵀQx + cᵀx + d. Hover or select a cell to inspect the full term. For example, 6xy contributes 3 to each mirrored cell. QS files retain their original diagonal.
- **Quadratic LP** files (`.lp` and `.lp.gz`) support inspection and SCIP solving. Use bracketed terms such as `y + [ x^2 + 2 x * z ] <= 4` in constraints and `y + [ 2 x^2 ] / 2` in objectives. For general nonlinear functions, use AMPL NL.
- **AMPL NL** uploads (`.nl` and `.nl.gz`) support nonlinear constraint inspection, variable filtering and solving with SCIP. For NL and quadratic LP models, the Objective section combines linear and nonlinear terms. Expand **How SCIP models this objective** to inspect the auxiliary variable and linking constraint. The **nonlinear** filter and constraint counts exclude this linking row.
- **Instance bank** with 1000+ pre-loaded MIPLIB instances
- **Constraint & variable inspection** with LaTeX rendering
- **Coefficient range** analysis (objective, bounds, matrix, RHS)
- **Constraint type classification** across 12 categories

### Matrix Explorer
- **Interactive sparsity pattern** visualization with zoom and minimap
- **Presolve reduction stepping** to see how the matrix changes

### Presolve & Analysis
- **Presolve** via SCIP or HiGHS with original vs presolved comparison
- **Nonlinear presolve** uses SCIP for AMPL NL and quadratic LP uploads. Inspect fixed and eliminated variables, compare linked rows and bounds with **diff**, or download the presolved formulation as a SCIP `.cip` file. **Original** restores the upload. Solving always uses the original file.
- **Cliques & implications** extraction from presolve
- **Symmetry detection** showing generators, components, and group size (SCIP)
- **LP relaxation** and **MIP solving** with real-time log streaming
- **Solver parameters** are available from the homepage or solver gear. Browse options by category, set limits, preview SCIP emphasis changes or choose HiGHS algorithms. Import or export SCIP `.set` and HiGHS `.options` files. Settings are saved separately in the browser. LP relaxations use HiGHS.
- **Tableau explorer** via SCIP, with fractional basic integer variables, basis-inverse source multipliers, nonbasic deviations and reduced costs, reusable aggregation rows, and interactive GMI cuts from integer-weighted tableau-row combinations
- **Lagrangian relaxation** bound plotting for individual constraints

### Conflict Graph
- **Variable conflict visualization** with clique discovery

### Solver Benchmarks
- **Performance comparison** across SCIP, HiGHS, COPT, and Optverse
- **Metrics**: solve time, nodes, presolve size, LP gap to best known solution
- **Per-instance detail pages** with root node bounds and solver logs
- Data from [Mittelmann MILP Benchmarks](https://plato.asu.edu/ftp/milp.html)

### Updating benchmark data

To import a new snapshot from the seven concatenated solver logs downloaded
from [Mittelmann’s log directory](https://plato.asu.edu/ftp/milp_log12/):

```bash
python3 scripts/import_milp_logs.py --downloads ~/Downloads --version 2026-10
```

The importer checks that each solver covers the same 240 instances, splits the
logs, and extracts solve times and detailed metrics. Optimal results require a
successful solution check; proved infeasible instances also count as solved.
Unsolved runs receive a null time. Times use solver summaries and may differ
from the published results table. Add the snapshot to
`static/benchmark-versions.json` in newest-first order, with solver versions and
thread counts taken from the logs. Existing snapshots remain available.

Mittelmann sometimes replaces a single archive in place (e.g. a solver update)
while the others keep their old logs. Import just the changed solvers and carry
the rest over from the previous snapshot, copying their log directories so the
new snapshot stays self-contained:

```bash
python3 scripts/import_milp_logs.py --downloads ~/Downloads --version 2026-11 \
    --solvers highs --drop highs_p --base static/benchmark-2026-10-details.json
```

`--solvers` limits which archives are read, `--base` supplies the instances and
the unchanged solvers, and `--drop` removes columns that no longer exist.

## Chrome extension

[Open in MIPViz](https://github.com/mmghannam/mipviz-chrome) adds a button beside
supported instance links, including GitHub file links. See the extension repository
for installation instructions, releases and privacy details.

## Open in MIPViz from another website

[![Open in MIPViz](static/open-in-mipviz.svg)](https://mipviz.mghannam.com/#url=https://raw.githubusercontent.com/coin-or-tools/Data-Sample/master/p0033.mps) [![Open in MIPViz](static/open-in-mipviz-light.svg)](https://mipviz.mghannam.com/#url=https://raw.githubusercontent.com/coin-or-tools/Data-Sample/master/p0033.mps)

Both buttons open COIN-OR’s `p0033.mps`. Replace the URL after `#url=` with
your model’s direct download link. MIPViz accepts `.lp`, `.mps`, `.nl` and `.qs`, optionally
compressed with `.gz` or `.xz`, up to 64 MiB before and after decompression.
External models stay out of Recent and clear on reload.

The examples use the dark button. For the light version, replace
`open-in-mipviz.svg` with `open-in-mipviz-light.svg`.

### Markdown

```markdown
[![Open in MIPViz](https://mipviz.mghannam.com/open-in-mipviz.svg)](https://mipviz.mghannam.com/#url=https://raw.githubusercontent.com/coin-or-tools/Data-Sample/master/p0033.mps)
```

### HTML

```html
<a id="open-model" target="_blank" rel="noopener"
   href="https://mipviz.mghannam.com/#url=https://raw.githubusercontent.com/coin-or-tools/Data-Sample/master/p0033.mps">
  <img src="https://mipviz.mghannam.com/open-in-mipviz.svg"
       width="190" height="40" alt="Open in MIPViz">
</a>
```

For dynamic links, encode the entire source URL, including its query string.
Supply `filename` if the download path lacks a supported extension.

```js
const link = document.getElementById('open-model');
const source = 'https://example.org/download?id=123&format=xz';
link.href = 'https://mipviz.mghannam.com/#url=' + encodeURIComponent(source)
    + '&filename=model.lp.xz';
```

Use a public HTTPS endpoint that allows cross-origin GET requests from
`https://mipviz.mghannam.com` via CORS. Downloads omit credentials and the
referrer. Keep secrets out of links. For private or generated models, use the SDK.

### Send a model from JavaScript

```html
<script src="https://mipviz.mghannam.com/mipviz-sdk.js"></script>
<button type="button" id="open-model"
        style="padding:0;border:0;background:none;cursor:pointer;border-radius:8px">
  <img src="https://mipviz.mghannam.com/open-in-mipviz.svg"
       width="190" height="40" alt="Open in MIPViz" style="display:block">
</button>
<script>
  document.getElementById('open-model').onclick = async () => {
    try {
      await MipViz.open({
        filename: 'example.lp',
        content: 'Minimize\n obj: x\nSubject To\n c1: x >= 1\nEnd\n'
      });
    } catch (error) {
      alert(error.message);
    }
  };
</script>
```

Load the script directly from the viewer installation. Call `MipViz.open`
from a user click on an HTTPS page that permits popups and retains the
cross-origin opener connection. The promise resolves when the viewer opens
the model or rejects on error or timeout. Pass text, a Blob/File, an ArrayBuffer
or a typed array. Use binary data for gzip and XZ. The model travels through a private
browser message channel without an upload server.

For local development serve both sites on loopback HTTP ports and point the
script tag at the local viewer. Run `node scripts/test_external_import.cjs`
with Playwright and Chromium installed to exercise both integrations.

## Tech

- **Solvers**: [SCIP](https://www.scipopt.org) and [HiGHS](https://highs.dev), compiled to WebAssembly via Emscripten
- **MPS parsing**: [numnom](https://crates.io/crates/numnom) (pure Rust)
- **Frontend**: Vanilla JS, HTML, CSS — no framework

## Running locally

The repo ships the compiled webassembly code in the 'static' folder, a local version of the website can be run with 
```
cd static && python3 -m http.server 3000
```

## Building

```bash
# Build the WASM module (requires Emscripten SDK)
cd wasm && ./build.sh

# Serve the static files
cd static && python3 -m http.server 3000
```

Then open [http://localhost:3000](http://localhost:3000).

## Terminal preview

An early terminal interface is available for `.mps` and `.mps.gz` models:

```bash
cd terminal
cargo run --release -- ../instances/50v-10.mps.gz
```

Use `1`–`7` (or Tab) to switch between Overview, Variables, Constraints,
the interactive Braille matrix, Presolve, Solve, and Analysis. Press `/` to
search tables, `p` to run presolve, `l` to solve the LP relaxation, or `m` to
solve the MIP with a live log. Use the arrow keys to navigate or pan, `+`/`-`
to zoom the matrix, and `q` to quit. In the Constraints view, press `f` to
filter by the same structural types used on the website or by nonzero count
(`n` opens nonzero editing directly);
name search, type filters, and the nonzero bound combine automatically. Solver
runs use a 60-second preview limit.

The Constraints view uses its full height to show many algebraic constraint
expressions at once, including their coefficients, variables, relations, and
bounds. Press `d` to toggle the complete details for the selected row. On wide
terminals the detail appears beside the table; on narrower terminals it opens as
a compact panel below it.

In the Variables view, press Space to add or remove the selected variable from
the constraint filter. Press `o` to switch between matching ANY or ALL selected
variables. Selected variables are highlighted in blue, and the active variable
filter is shown globally and in the Constraints filter bar. Press `x` to clear
shared variable/component filters.

The Overview and Matrix views report disconnected row/column components. The
matrix is component-ordered and color-coded, and the Presolve view includes the
same matrix and component breakdown for the reduced model. After presolve
finishes, press `a` to load the presolved instance into views `1`–`4`; press `u`
to return those views to the original instance. The active model is shown in the
header.

### Analysis view (`7`)

Press `r` to run a combined HiGHS presolve analysis, then use `1`/`2`/`3` to
switch tabs:

- **Cliques** — extracted from set-packing/partitioning rows (all-binary, unit
  coefficients, RHS `≤ 1` / `= 1`), with sizes and member variables.
- **Implications** — bound implications on binary variables discovered by HiGHS
  presolve.
- **Symmetry** — structural (identical-column) symmetry: interchangeable
  variable groups, generator and component counts, and an estimate of the
  group size.

### Matrix stepper

Press `s` in the Matrix view to run HiGHS presolve in the background and load
the ordered reduction stack, then step through reductions with `[` and `]`
(`0` resets). Hidden rows/columns are removed from the sparsity view, the
current reduction is described in the title, and hovering a cell shows a tooltip
with the constraint × variable coefficient and its LP value once a solution has
been applied. The right-hand panel shows a minimap of the full matrix with a
viewport rectangle.

### Solver parameters

Press `=` in any view to open the parameters editor — one `name = value` per
line (`#` comments allowed). Parameters are applied to HiGHS in-process options
or passed to SCIP as `set` commands on the next presolve/solve/root-cut run.

### Root-node cuts

Press `r` in the Solve view to extract root-node cut statistics from a short
MIP run (or read them automatically from the last solve's log): total cuts,
separation rounds, cuts retained in the LP (HiGHS) or final root LP rows
(SCIP).



In the Variables, Constraints, or Matrix view, press `c` to select a connected
component. That component becomes a shared filter across views `2`–`4`, and
name/type/nonzero filters continue to apply within it. Press `x` to clear the
component filter.

Press `b` to choose the global solver. The selected `HiGHS` or `SCIP` backend is
always shown in the header and controls presolve (`p`), the LP relaxation (`l`),
and MIP solving (`m`). SCIP support uses a native `scip` executable found on
`PATH`; the terminal program still builds and runs when SCIP is not installed.

After an LP or MIP solve completes, press Enter in the Solve view to apply its
primal solution. The Variables view then shows a solution-value column, moves
fractional discrete variables to the top, and highlights them in orange. The
solver and solution type remain visible in the global header.

## License

Apache 2.0

To recompute the bank's covering knapsack counts from local original models:

```sh
python3 scripts/compute_covering_knapsacks.py instances static/covering-knapsack-counts.json
```

This requires `highspy`, `numpy`, and `pyscipopt` (for models with indicators).
Use `--names-json names.json` to restrict the scan to a JSON list of bank names.
The scan counts nonempty, binary-only, one-sided ≥ rows whose coefficients are
finite integers, including negative coefficients. The RHS may be fractional.
Complementing each negative-weight binary makes its weight positive and shifts
the RHS. Counts include unit-weight and singleton rows, but exclude equalities,
ranged constraints, and conditional indicator rows. No presolve or solve is run.
A partial JSON checkpoint allows interrupted scans to resume; remove it if the
models or detector definition have changed.
