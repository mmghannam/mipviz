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
    const input = `Maximize
 obj: x0 + x1 + x2 + x3 + x4
Subject To
 c0: 2 x0 + 3 x1 <= 4
 c1: 2 x1 + 3 x2 <= 4
 c2: 2 x2 + 3 x3 <= 4
 c3: 2 x3 + 3 x4 <= 4
 c4: 2 x4 + 3 x0 <= 4
Binary
 x0 x1 x2 x3 x4
End
`;
    mod.FS.writeFile('/tmp/source.lp', input);
    const view = call('_mipviz_presolve_model_scip', ['/tmp/source.lp', 'source.lp']);
    assert.equal(view.original_constraint_names.length, view.constraints.length);
    assert.equal(view.constraints.length, 5);
    assert.equal(view.original_variable_names.length, view.variables.length);
    assert.ok(view.original_variable_names.some(name => name !== null));
    for (const [i, name] of view.original_variable_names.entries()) {
        assert.equal('t_' + name, view.variables[i].name);
        assert.match(name, /^x[0-4]$/);
    }
    for (const name of view.original_constraint_names) assert.ok(name === null || /^c[0-4]$/.test(name));
    console.log('SCIP upgrade case preserves aligned metadata without inventing direct links');
})().catch(err => {console.error(err); process.exitCode = 1;});
