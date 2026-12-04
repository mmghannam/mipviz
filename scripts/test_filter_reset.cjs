const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/app.js', 'utf8');
const nodes = new Map();
function node(id) {
    if (!nodes.has(id)) nodes.set(id, {value: 'stale', checked: true, hidden: false, classList: {
        add(name) {if (name === 'hidden') nodes.get(id).hidden = true;}, remove() {},
    }});
    return nodes.get(id);
}
const context = vm.createContext({document: {getElementById: node, querySelectorAll: () => []}});
vm.runInContext(`
let activeTypeFilter = new Set(['equality']), activeVarFilter = new Set(['4']);
let activeConNameFilter = 'old', activeVarNameFilter = 'old', activeNzFilterValue = 2, activeNzFilterOp = '=';
let activeComponentFilter = {}, activeConstraintVarFilter = 999, activeFractionalFilter = true;
let typeFilterOp = 'and', varFilterOp = 'or', filteredConIndices = [999], filteredVarIndices = [999];
let filterGroups = [{id: 'g0', memberIds: ['fractional', 'type:equality']}], negatedFilterIds = new Set(['fractional']);
let topLevelOp = 'or', selectedGroupIds = new Set(['g0']), selectedChipIds = new Set(['fractional']);
let conditionsById = {stale: true}, lpSolution = {col_values: [0.5]};
let fractionalFilterInput = document.getElementById('con-fractional-filter');
let filterPill = document.getElementById('active-filter-pill');
let hashUpdates = 0;
function updateHashState() { hashUpdates++; }
function refreshCliquesImplications() {}
`, context);
for (const name of ['resetFractionalFilter', 'buildConditions', 'updateFilterPill', 'resetConstraintFilters']) {
    const start = source.indexOf('function ' + name + '(');
    vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), context);
}
vm.runInContext(`
resetConstraintFilters();
if (activeFractionalFilter || activeTypeFilter.size || activeVarFilter.size || activeConNameFilter || activeVarNameFilter ||
    activeNzFilterValue !== null || activeComponentFilter !== null || activeConstraintVarFilter !== null ||
    filteredConIndices !== null || filteredVarIndices !== null || filterGroups.length || negatedFilterIds.size ||
    selectedGroupIds.size || selectedChipIds.size || Object.keys(conditionsById).length) throw Error('stale filter state');
if (topLevelOp !== 'and' || typeFilterOp !== 'or' || varFilterOp !== 'and' || !hashUpdates) throw Error('reset operators/hash');
`, context);
for (const id of ['active-filter-pill', 'component-filter-banner', 'constraint-var-filter-banner']) assert.equal(node(id).hidden, true, id);
assert.equal(node('con-fractional-filter').checked, false);
for (const id of ['con-name-filter', 'var-name-filter', 'con-nz-filter']) assert.equal(node(id).value, '');
// Every model display, including both Original/Presolve directions, invokes the reset.
const showStart = source.indexOf('function showResults() {');
assert.match(source.slice(showStart, source.indexOf('    lpSolution = null;', showStart)), /resetConstraintFilters\(\)/);
console.log('Model transition filter reset checks passed');
