const assert = require('node:assert/strict');
const createModule = require('../static/mipviz_wasm.js');
(async () => {
    const mod = await createModule({print() {}, printErr() {}});
    function call(name, args, allowError = false) {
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
        if (allowError) return {code, result};
        assert.equal(code, 0, JSON.stringify(result));
        return result;
    }
    const cycle = `Maximize\n obj: x0 + x1 + x2 + x3 + x4 + 3 z\nSubject To\n c0: x0 + x1 <= 1\n c1: x1 + x2 <= 1\n c2: x2 + x3 <= 1\n c3: x3 + x4 <= 1\n c4: x4 + x0 <= 1\nBounds\n z = 2\nBinary\n x0 x1 x2 x3 x4\nEnd\n`;
    const empty = `Minimize\n obj: 3 x\nSubject To\n c: x >= 2\nBounds\n x <= 2\nEnd\n`;
    for (const [label, text, optimum] of [['cycle', cycle, 8], ['empty', empty, 6]]) {
        mod.FS.writeFile('/tmp/source.lp', text);
        for (const [presolve, solver] of [['_mipviz_presolve_model', 'HiGHS'], ['_mipviz_presolve_model_scip', 'SCIP']]) {
            try {mod.FS.unlink('/tmp/presolved.mps');} catch (_) {}
            const view = call(presolve, ['/tmp/source.lp', 'source.lp']);
            const exported = mod.FS.readFile('/tmp/presolved.mps', {encoding:'utf8'});
            assert.match(exported, /ENDATA/);
            const parsed = call('_mipviz_parse_model', [exported, 'presolved.mps']);
            // SCIP's MPS writer may encode the objective offset using a fixed auxiliary variable.
            assert.ok(parsed.variables.length >= view.variables.length);
            for (const variable of view.variables) assert.ok(parsed.variables.some(v => v.name === variable.name));
            mod.FS.writeFile('/tmp/exported.mps', exported);
            const result = call('_mipviz_solve_mip', ['/tmp/exported.mps', '']);
            if (parsed.variables.length === 0) {
                assert.equal(parsed.constraints.length, 0);
                assert.ok(Math.abs(parsed.obj_offset - optimum) < 1e-6);
            } else {
                assert.equal(result.has_solution, true);
            const expected = label === 'cycle' && view.obj_sense === 'minimize' ? -optimum : optimum;
            assert.ok(Math.abs(result.objective_value - expected) < 1e-6, JSON.stringify({result, sense:view.obj_sense, offset:view.obj_offset}));
            }
            console.log(`${solver}: ${label} export reopens with the correct objective`);
        }
    }
    mod.FS.writeFile('/tmp/infeasible.lp', empty.replace('x <= 2', 'x <= 1'));
    const failed = call('_mipviz_presolve_model', ['/tmp/infeasible.lp', 'infeasible.lp'], true);
    assert.equal(failed.code, 1);
    assert.match(failed.result.error, /infeasible/);
    console.log('HiGHS: infeasible presolve does not offer a misleading empty export');
})().catch(err => {console.error(err); process.exitCode = 1;});
