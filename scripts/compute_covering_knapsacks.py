#!/usr/bin/env python3
"""Count original binary covering rows. Requires highspy, numpy, and pyscipopt (indicator fallback); no solves.

Usage: python3 scripts/compute_covering_knapsacks.py instances static/covering-knapsack-counts.json
Only one-sided >= rows qualify, with exactly integral finite coefficients.
Negative weights are accepted by binary complementation. RHS may be fractional.
"""
import argparse
import gzip
import json
from pathlib import Path
import shutil
import tempfile

import highspy
import numpy as np


def count_model(path, temporary):
    with gzip.open(path, 'rb') as source, open(temporary, 'wb') as target:
        shutil.copyfileobj(source, target)
    highs = highspy.Highs()
    highs.setOptionValue('output_flag', False)
    if highs.readModel(str(temporary)) == highspy.HighsStatus.kError:
        # HiGHS cannot read MPS INDICATORS sections. SCIP preserves their
        # conditional semantics; only unconditional linear constraints qualify.
        from pyscipopt import Model
        model = Model()
        model.hideOutput()
        model.readProblem(str(temporary))
        count = 0
        for cons in model.getConss():
            if cons.getConshdlrName() != 'linear':
                continue
            lower, upper = model.getLhs(cons), model.getRhs(cons)
            if lower <= -model.infinity() or upper < model.infinity():
                continue
            variables = model.getConsVars(cons)
            values = list(model.getValsLinear(cons).values())
            if variables and all(v.vtype() == 'BINARY' for v in variables) and all(
                np.isfinite(a) and a == np.trunc(a) for a in values
            ):
                count += 1
        return count
    # Query sparse entries in batches to avoid copying an entire large model
    # into Python lists with getLp().
    nrows, ncols = highs.getNumRow(), highs.getNumCol()
    row_ids = np.arange(nrows, dtype=np.int32)
    _, _, lower, upper, _ = highs.getRows(nrows, row_ids)
    candidates = np.isfinite(lower) & (lower >= -1e20) & (upper > 1e20)
    del row_ids, lower, upper
    nonempty = np.zeros(nrows, dtype=bool)
    for first in range(0, ncols, 16384):
        columns = np.arange(first, min(first + 16384, ncols), dtype=np.int32)
        _, _, _, lower, upper, nnz = highs.getCols(len(columns), columns)
        binary = np.array([
            highs.getColIntegrality(int(column))[1] in
            (highspy.HighsVarType.kInteger, highspy.HighsVarType.kSemiInteger)
            for column in columns
        ]) & (lower == 0) & (upper == 1)
        _, starts, rows, values = highs.getColsEntries(len(columns), columns)
        lengths = np.diff(np.append(starts, nnz))
        valid = np.repeat(binary, lengths)
        valid &= np.isfinite(values) & (values == np.trunc(values))
        candidates[rows[~valid]] = False
        nonempty[rows] = True
    return int(np.count_nonzero(candidates & nonempty))



def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('instances', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--names-json', type=Path, help='Optional bank instance-name list to restrict the scan')
    args = parser.parse_args()
    checkpoint = args.output.with_suffix(".partial.json")
    counts = json.loads(checkpoint.read_text()) if checkpoint.exists() else {}
    with tempfile.TemporaryDirectory(prefix='mipviz-covering-') as directory:
        temporary = Path(directory) / 'model.mps'
        paths = sorted(args.instances.glob('*.mps.gz'))
        if args.names_json:
            names = set(json.loads(args.names_json.read_text()))
            paths = [p for p in paths if p.name.removesuffix('.mps.gz') in names]
            missing = names - {p.name.removesuffix('.mps.gz') for p in paths}
            if missing:
                raise ValueError(f'Missing bank models: {sorted(missing)}')
            counts = {name: count for name, count in counts.items() if name in names}
        for i, path in enumerate(paths, 1):
            name = path.name.removesuffix('.mps.gz')
            if name in counts:
                continue
            counts[name] = count_model(path, temporary)
            checkpoint.write_text(json.dumps(counts))
            if i % 25 == 0:
                print(f'{i}/{len(paths)} scanned', flush=True)
    result = {'definition': 'Nonempty binary-only one-sided >= rows with finite integer coefficients; negative coefficients allowed; fractional RHS allowed.',
              'instances': counts}
    args.output.write_text(json.dumps(result, indent=2) + '\n')
    checkpoint.unlink(missing_ok=True)
    print(f'{len(counts)} instances; {sum(v > 0 for v in counts.values())} with covering knapsacks; {sum(counts.values())} rows')


if __name__ == '__main__':
    main()
