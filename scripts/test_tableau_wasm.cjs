const assert = require('node:assert/strict');
const createModule = require('../static/mipviz_wasm.js');
(async () => {
    const mod = await createModule({print() {}, printErr() {}});
    function call(name, text, allowError = false) {
        const bytes = new TextEncoder().encode(text);
        const ptr = mod._mipviz_alloc(bytes.length);
        mod.HEAPU8.set(bytes, ptr);
        const code = mod[name](ptr, bytes.length);
        mod._mipviz_free(ptr, bytes.length);
        const result = JSON.parse(mod.UTF8ToString(mod._mipviz_result_ptr(), mod._mipviz_result_len()));
        mod._mipviz_free_result();
        if (!allowError) assert.equal(code, 0, JSON.stringify(result));
        return {code, result};
    }
    function model(variables, constraints, sense = 'maximize') {
        return {name:'tableau-test',obj_sense:sense,obj_offset:7,stats:{num_vars:variables.length,num_constraints:constraints.length,num_nonzeros:constraints.reduce((n,r)=>n+r.terms.length,0),num_continuous:0,num_integer:variables.length,num_binary:0},variables,constraints};
    }
    const v = (name, obj, lower=0, upper=10, var_type='integer') => ({name,obj,lower,upper,var_type});
    function row(name, lower, upper, coefficients, variables) {
        return {name,lower,upper,terms:coefficients.map(([i,coeff])=>({var_index:i,var_name:variables[i].name,var_type:variables[i].var_type,coeff}))};
    }
    function inspect(m) {
        const first=call('_mipviz_explore_tableau',JSON.stringify({model:m,row:null})).result;
        assert.ok(first.basics.length>0);
        const bulk=call('_mipviz_explore_tableau',JSON.stringify({model:m,row:null,all_rows:true})).result;
        assert.equal(bulk.rows.length,first.basics.length);
        const fractional=call('_mipviz_explore_tableau',JSON.stringify({model:m,row:null,all_rows:true,fractional_only:true})).result;
        assert.equal(fractional.rows.length,first.basics.filter(b=>b.fractional).length);
        assert.ok(fractional.rows.every(row=>row.fractional===true));
        for(const row of fractional.rows)assert.deepEqual(row.aggregate,bulk.rows[row.selected].aggregate);
        for (const basic of first.basics) {
            const r=call('_mipviz_explore_tableau',JSON.stringify({model:m,row:basic.row})).result;
            assert.deepEqual(bulk.rows[basic.row].aggregate,r.aggregate);
            assert.deepEqual(bulk.rows[basic.row].sources,r.sources);
            const dot=r.aggregate.terms.reduce((s,t)=>s+t.coeff*r.solution.col_values[t.var_index],0);
            const activity=r.sources.reduce((s,t)=>s+t.coeff*t.value,0);
            const tableauDot=r.coefficients.reduce((s,t)=>s+t.coeff*t.value,0);
            assert.ok(Math.abs(dot-activity)<1e-7,`${dot} != ${activity}`);
            assert.ok(Math.abs(dot-tableauDot)<1e-7);
            if(r.aggregate.lower!==null)assert.ok(dot>=r.aggregate.lower-1e-7);
            if(r.aggregate.upper!==null)assert.ok(dot<=r.aggregate.upper+1e-7);
            // Every feasible integer point must satisfy each exported aggregate.
            for(let x=0;x<=5;x++)for(let y=0;y<=5;y++) {
                const xs=[x,y];
                if(m.variables.some((v,i)=>xs[i]<(v.lower??-Infinity)||xs[i]>(v.upper??Infinity)))continue;
                if(m.constraints.some(c=>{const a=c.terms.reduce((s,t)=>s+t.coeff*xs[t.var_index],0);return a<(c.lower??-Infinity)-1e-9||a>(c.upper??Infinity)+1e-9;}))continue;
                const a=r.aggregate.terms.reduce((s,t)=>s+t.coeff*xs[t.var_index],0);
                assert.ok(a>=(r.aggregate.lower??-Infinity)-1e-7 && a<=(r.aggregate.upper??Infinity)+1e-7);
            }
        }
        return first;
    }
    let vars=[v('x',1),v('y',1)];
    let m=model(vars,[row('capacity',null,5,[[0,2],[1,2]],vars)]);
    let result=inspect(m);
    assert.ok(result.basics.some(b=>b.fractional));
    assert.equal(result.solution.objective_value,9.5);
    assert.ok(result.basics[result.selected].fractional);
    for (const sense of ['minimize', 'maximize']) {
        const sign = sense === 'minimize' ? 1 : -1;
        vars = [v('x', sign), v('lower', 3 * sign), v('upper', -2 * sign, 0, 1), v('absent', 4 * sign)];
        const reduced = call('_mipviz_explore_tableau', JSON.stringify({model:model(vars,[
            row('balance', 2.5, 2.5, [[0,1],[1,1],[2,1]],vars),
            row('separate', null, 20, [[0,1],[3,1]],vars),
        ], sense)})).result;
        const byName = new Map(reduced.nonbasic_variables.map(variable => [variable.name, variable]));
        assert.equal(byName.get('lower').status, 'lower');
        assert.equal(byName.get('upper').status, 'upper');
        assert.ok(Math.abs(byName.get('lower').reduced_cost - 2 * sign) < 1e-7);
        assert.ok(Math.abs(byName.get('upper').reduced_cost + 3 * sign) < 1e-7);
        assert.ok(Math.abs(byName.get('absent').reduced_cost - 4 * sign) < 1e-7);
        assert.equal(byName.get('absent').coeff, 0);
        assert.ok(!reduced.coefficients.some(variable => variable.name === 'absent'));
        assert.ok(reduced.coefficients.filter(variable => variable.status === 'basic')
            .every(variable => Math.abs(variable.reduced_cost) < 1e-7));
    }
    vars=[v('x',1),v('y',1)];
    result=inspect(model(vars,[row('a',null,4,[[0,2],[1,1]],vars),row('b',null,4,[[0,1],[1,2]],vars)]));
    assert.equal(result.basics.filter(b=>b.fractional).length,2);
    // Mixed row senses, equality, negative coefficients and nonzero bounds.
    vars=[v('x',-1,-2,5),v('y',2,1,6,'continuous')];
    m=model(vars,[row('ranged',-1,4,[[0,-2],[1,1]],vars),row('equality',3,3,[[0,1],[1,1]],vars)]);
    inspect(m);
    m.obj_sense='minimize';
    inspect(m);
    vars=[v('x',1,2,2),v('y',1)];
    inspect(model(vars,[row('fixed-column',null,5,[[0,2],[1,2]],vars)]));
    vars=[v('x',1),v('y',1)];
    result=inspect(model(vars,[row('a',null,6,[[0,1],[1,2]],vars),row('b',null,6,[[0,2],[1,1]],vars),row('c',null,1,[[0,1],[1,-1]],vars)]));
    assert.ok(result.basics.some(b=>b.kind==='activity'));
    const bad=call('_mipviz_explore_tableau',JSON.stringify({model:m,row:999}),true);
    assert.notEqual(bad.code,0);
    // Infeasible and unbounded LPs must not export bogus rows.
    vars=[v('x',1,0,null)];
    for (const rows of [[row('impossible',null,-1,[[0,1]],vars)],[]]) {
        const failure=call('_mipviz_explore_tableau',JSON.stringify({model:model(vars,rows),row:null}),true);
        assert.notEqual(failure.code,0);
        assert.ok(failure.result.error);
    }
    console.log('Tableau WASM: fractional selection, every basis row, identities, aggregate validity, bounds, objective senses, invalid selection and unavailable bases passed');
})().catch(err=>{console.error(err);process.exitCode=1;});
