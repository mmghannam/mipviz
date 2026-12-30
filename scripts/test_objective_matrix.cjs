const assert = require('node:assert/strict');
const quadraticObjective = require('../static/objective-matrix.js');

const variables = [{obj: -1}, {obj: 2}, {obj: 0}];
const recover = (...nodes) => quadraticObjective({
    variables: [...variables, {obj: 1}],
    _objectiveLink: {aux: 3, nodes: [{Var: 0}, {Var: 1}, {Var: 2}, {Var: 3}, ...nodes]},
});
const sum = (constant, ...terms) => ({Sum: {constant, terms}});
const product = (coefficient, ...factors) => ({Product: {coefficient, factors}});
const pow = (base, exponent) => ({Pow: {base, exponent}});
const q = recover(sum(2, [3, 0], [-1, 1]), pow(4, 2), product(4, 1, 0),
    sum(5, [1, 5], [1, 6], [-1, 2]));
assert.deepEqual(q.ids, [0, 1, 2]);
assert.equal(q.nnz, 4);
assert.equal(q.get(0, 1), -1);
assert.equal(q.get(1, 0), -1);
for (let x = -3; x <= 3; x++) {
    for (let y = -3; y <= 3; y++) {
        const v = [x, y, x + y];
        let value = q.offset;
        for (const [i, a] of v.entries()) {
            value += (q.c.get(i) ?? 0) * a;
            for (const [j, b] of v.entries()) value += q.get(i, j) * a * b;
        }
        assert.equal(value, (2 + 3*x - y)**2 + 4*x*y + 5 - v[2]);
    }
}
const affine = recover(sum(1, [1, 0]), sum(-2, [1, 1]), product(2, 4, 5));
assert.equal(affine.get(0, 1), 1);
assert.equal(affine.c.get(0), -4);
assert.equal(affine.offset, -4);
assert.equal(recover(product(2, 0, 1), product(-2, 1, 0), sum(1, [1, 4], [1, 5])), null);
assert.equal(recover(pow(0, 3)), null);
assert.equal(recover(product(1, 0, 1, 2)), null);
assert.equal(recover({Exp: 0}), null);
assert.equal(quadraticObjective({variables}), null);
const qs = quadraticObjective({variables, _qs: true, obj_offset: 10});
assert.equal(qs.n, 3);
assert.equal(qs.get(0, 0), -1);
assert.equal(qs.get(1, 1), 2);
assert.equal(qs.get(2, 2), 0);
assert.equal(qs.c.size, 0);
assert.equal(qs.offset, 10);
