"""Exercise the bank scanner with an MPS fixture and independent expected count."""
import gzip
from pathlib import Path
import runpy
import tempfile
import highspy

count_model = runpy.run_path('scripts/compute_covering_knapsacks.py')['count_model']
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    lp = root / 'fixture.lp'
    lp.write_text('''Minimize
 obj: x + y + z
Subject To
 positive: 2 x + 3 y >= 2.5
 negative: -2 x + 3 y >= 1
 negative_only: -2 x -3 y >= -4
 fractional: 2.5 x + 3 y >= 1
 packing: 2 x + 3 y <= 4
 equation: 2 x + 3 y = 4
 mixed: 2 x + 3 z >= 1
 covering: x + y >= 1
 singleton: 2 x >= 1
Binary
 x y
End
''')
    highs = highspy.Highs()
    highs.setOptionValue('output_flag', False)
    assert highs.readModel(str(lp)) == highspy.HighsStatus.kOk
    mps = root / 'fixture.mps'
    highs.writeModel(str(mps))
    compressed = root / 'fixture.mps.gz'
    compressed.write_bytes(gzip.compress(mps.read_bytes()))
    assert count_model(compressed, root / 'read.mps') == 5
    # The indicator's underlying row must not become an unconditional cover.
    text = mps.read_text().replace('ENDATA', 'INDICATORS\n IF positive x 1\nENDATA')
    compressed.write_bytes(gzip.compress(text.encode()))
    assert count_model(compressed, root / 'read.mps') == 4
print('Bank scanner fixtures passed (including indicators)')
