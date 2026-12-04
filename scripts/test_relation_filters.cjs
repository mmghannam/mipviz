const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync('static/app.js', 'utf8');
const context = vm.createContext({});
vm.runInContext(`
let activeTypeFilter = new Set(), activeVarFilter = new Set(), activeConNameFilter = '', activeNzFilterValue = null,
activeVarNameFilter = '', activeComponentFilter = null, activeConstraintVarFilter = null, activeFractionalFilter = false,
activeNzFilterOp = '<=', conditionsById = {}, filterGroups = [], negatedFilterIds = new Set(), topLevelOp = 'and';
let lpSolution = {col_values: [1, 0.5, 0, 0.25]};
let modelData = {variables: [{name:'a'}, {name:'b'}, {name:'c'}, {name:'d'}], constraints: [
{name:'first', _tags:['equality'], terms:[{var_index:0,coeff:1}, {var_index:1,coeff:1}]},
{name:'second', _tags:['knapsack'], terms:[{var_index:2,coeff:1}, {var_index:3,coeff:1}]}]};
let data = {solver:'scip', cliques:[
{id:0, is_equation:true, members:[{var_index:0}, {var_index:1}]},
{id:1, members:[{var_index:2}]},
{id:2, members:[{var_index:3}]}], implications:[
{from_var_index:0,to_var_index:1}, {from_var_index:0,to_var_index:2}]};
function nzOpSymbol(op) {return op;}
`, context);
for (const name of ['combineBools', 'buildConditions', 'filterResult', 'isGroupId', 'collectGroupedChipIds', 'getTopLevelItems', 'evalGroup', 'constraintMatchesActiveFilters', 'filterCliquesImplications']) {
 const start = source.indexOf('function '+name+'(');
 vm.runInContext(source.slice(start,source.indexOf('\n}',start)+2),context);
}
function check(code) { vm.runInContext(code,context); }
check(`let result = filterCliquesImplications(data); if(result.cliques.length !== 3) throw Error('unfiltered');
activeFractionalFilter = true; result = filterCliquesImplications(data);
if(result.cliques.length !== 2 || result.implications.length !== 1) throw Error('fractional');
if(result.cliques[0] !== data.cliques[0] || result.cliques[0].members.length !== 2 || !result.cliques[0].is_equation) throw Error('relation truncated');
activeVarFilter.add('2'); result = filterCliquesImplications(data);
if(result.num_cliques || result.num_implications) throw Error('AND');
topLevelOp='or'; result=filterCliquesImplications(data); if(result.cliques.length!==3 || result.implications.length!==2) throw Error('OR');
filterGroups=[{id:'g0',op:'or',memberIds:['fractional','var:2']}]; negatedFilterIds.add('g0');
result=filterCliquesImplications(data); if(result.cliques.length || result.implications.length) throw Error('NOT group');
filterGroups=[]; negatedFilterIds.clear(); activeFractionalFilter=false;activeVarFilter.clear();topLevelOp='and';
activeConNameFilter='first';result=filterCliquesImplications(data);if(result.cliques.length!==1 || result.implications.length!==2) throw Error('constraint name');
activeConNameFilter='';activeTypeFilter.add('knapsack');result=filterCliquesImplications(data);if(result.cliques.length!==2 || result.implications.length!==1) throw Error('constraint type');
activeTypeFilter.clear();activeVarNameFilter='b';result=filterCliquesImplications(data);if(result.cliques.length!==1 || result.implications.length!==1) throw Error('variable name');
activeVarNameFilter='';result=filterCliquesImplications(data);if(result.cliques.length!==3 || data.cliques.length!==3) throw Error('restore');
`);
console.log('Clique and implication filter regression checks passed');
