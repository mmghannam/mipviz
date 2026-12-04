const assert = require('node:assert/strict');
const createModule = require('../static/mipviz_wasm.js');
(async () => {
    const mod = await createModule({print() {}, printErr() {}});
    function call(name, args) {
        const allocated = args.map(value => {
            const bytes = new TextEncoder().encode(value);
            const ptr = mod._mipviz_alloc(bytes.length);
            mod.HEAPU8.set(bytes, ptr);
            return [ptr, bytes.length];
        });
        const code = mod[name](...allocated.flat());
        allocated.forEach(([ptr, len]) => mod._mipviz_free(ptr, len));
        const result = JSON.parse(mod.UTF8ToString(mod._mipviz_result_ptr(), mod._mipviz_result_len()));
        mod._mipviz_free_result();
        assert.equal(code, 0, JSON.stringify(result));
        return result;
    }
    const feasible = `Minimize\n obj: x\nSubject To\n c1: x >= 1\n c2: y = 0.5\nBounds\n 0 <= x <= 2\n 0 <= y <= 1\nGenerals\n x\nEnd\n`;
    const infeasible = feasible.replace('c1: x >= 1', 'c1: x >= 3');
    const mps = `NAME TEST
ROWS
 N OBJ
 G C1
 E C2
COLUMNS
    MARK0 'MARKER' 'INTORG'
    x OBJ 1 C1 1
    MARK1 'MARKER' 'INTEND'
    y C2 1
RHS
    RHS C1 1 C2 0.5
BOUNDS
 UP BND x 2
 UP BND y 1
ENDATA
`;
    for (const solver of ['_mipviz_solve_mip', '_mipviz_solve_mip_scip']) {
        mod.FS.writeFile('/tmp/test.mps', mps);
        const mpsResult = call(solver, ['/tmp/test.mps', '']);
        assert.equal(mpsResult.has_solution, true);
        assert.deepEqual(new Map(mpsResult.col_names.map((name, i) => [name, mpsResult.col_values[i]])), new Map([['x', 1], ['y', 0.5]]));
        console.log(`${solver}: MPS passed`);
        for (const [label, text, expected] of [['feasible', feasible, true], ['infeasible', infeasible, false]]) {
            mod.FS.writeFile('/tmp/test.lp', text);
            const result = call(solver, ['/tmp/test.lp', '']);
            assert.equal(result.has_solution, expected, JSON.stringify(result));
            if (expected) {
                const values = new Map(result.col_names.map((name, i) => [name, result.col_values[i]]));
                assert.ok(Math.abs(values.get('x') - 1) < 1e-6);
                assert.ok(Math.abs(values.get('y') - 0.5) < 1e-6);
            } else {
                assert.equal(result.status, 'Infeasible');
                assert.deepEqual(result.col_values, []);
            }
            console.log(`${solver}: ${label} passed`);
        }
    }
})().catch(err => {console.error(err); process.exitCode = 1;});
