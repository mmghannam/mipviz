const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/app.js', 'utf8');
const start = source.indexOf('function mapMipSolution(');
const end = source.indexOf('\n}', start) + 2;
const context = vm.createContext({});
vm.runInContext(source.slice(start, end), context);
const map = context.mapMipSolution;
const model = {variables: [{name: 'x'}, {name: 'y'}]};
const solution = {has_solution: true, col_names: ['y', 'x'], col_values: [0.5, 1], status: 'TimeLimit'};
assert.deepEqual(Array.from(map(solution, model).col_values), [1, 0.5]);
for (const result of [
    {...solution, has_solution: false},
    {...solution, has_solution: undefined},
    {...solution, col_names: ['x', 'x']},
    {...solution, col_names: ['x', 'z']},
    {...solution, col_values: [0]},
    {...solution, col_values: [NaN, 1]},
    {...solution, col_values: [Infinity, 1]},
]) assert.throws(() => map(result, model));
assert.throws(() => map(solution, {variables: [{name: 'x'}, {name: 'x'}]}));
// Exercise the actual Apply handler with a presolved model and a stale model.
const handlerStart = source.indexOf("document.getElementById('solve-modal-apply').addEventListener('click'");
const handlerEnd = source.indexOf('// --- Solve visible constraints', handlerStart);
let apply;
let resets = 0;
let refreshes = 0;
const elements = new Map();
const element = id => {
    if (!elements.has(id)) elements.set(id, {classList: {add() {}, remove() {}}, addEventListener(event, callback) { apply = callback; }});
    return elements.get(id);
};
Object.assign(context, {
    document: {getElementById: element},
    mipSolution: solution, mipSolutionFile: model, currentUploadFile: model,
    isPresolved: true, originalModelData: model, modelData: {variables: [{name: 'presolved'}]},
    resetPlaygroundState() {resets++;}, resetConstraintFilters() {},
    showResults() {context.lpSolution = null;},
    presolveBtn: element('presolve'), solveLpBtn: element('solve'),
    refreshLpDependentViews() {refreshes++;}, formatNum: String,
    showToast(message) {context.lastToast = message;},
});
vm.runInContext(source.slice(handlerStart, handlerEnd), context);
apply();
assert.equal(context.modelData, model);
assert.equal(context.isPresolved, false);
assert.deepEqual(Array.from(context.lpSolution.col_values), [1, 0.5]);
assert.equal(resets, 1);
assert.equal(refreshes, 1);
context.currentUploadFile = {};
apply();
assert.match(context.lastToast, /different model/);
assert.equal(refreshes, 1);
console.log('MIP solution mapping and Apply regression checks passed');
