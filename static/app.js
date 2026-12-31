const BATCH_SIZE = 500; // v51

// Toast notification
var toastEl = null;
var toastTimer = null;
function showToast(msg, duration) {
    if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.className = 'toast';
        document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.remove('toast-fade');
    toastEl.classList.add('toast-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function() {
        toastEl.classList.add('toast-fade');
    }, duration || (msg.toLowerCase().includes('error') ? 4000 : 1500));
}
const INF_THRESHOLD = 1e20;
let modelData = null;
let originalModelData = null;
let isPresolved = false;
let currentSolver = 'scip';
let currentInstanceName = null;
let benchmarkInstances = null; // Set of instance keys in benchmark data, loaded lazily
function loadBenchmarkIndex() {
    if (benchmarkInstances) return benchmarkInstances;
    benchmarkInstances = fetch('./benchmark-12threads-details.json')
        .then(r => r.json())
        .then(data => { benchmarkInstances = new Set(Object.keys(data)); return benchmarkInstances; })
        .catch(() => { benchmarkInstances = new Set(); return benchmarkInstances; });
    return benchmarkInstances;
}
let currentUploadFile = null;
let constraintsShown = 0;
let mathMode = false;
let activeTypeFilter = new Set();   // Set<string> of constraint type tags
let typeFilterOp = 'or';            // 'or' | 'and'
let activeVarFilter = new Set();    // Set<string> of variable indices (as strings)
let varFilterOp = 'and';            // 'and' | 'or'
let activeConNameFilter = '';
let activeVarNameFilter = '';
let activeNzFilterValue = null;    // number | null — nonzero-count bound (uses activeNzFilterOp)
let activeNzFilterOp = '<=';        // '<=' | '=' | '>='
let activeComponentFilter = null; // { index, rowSet, colSet } or null
let activeConstraintVarFilter = null; // constraint index or null
let activeFractionalFilter = false;
let lpSolution = null; // { col_values, objective_value, status } or null

// Grouped filter expression state (one-level grouping).
// Conditions are derived from the state above; groups reference condition ids.
let filterGroups = [];          // [{ id, op: 'and'|'or', memberIds: [condId,...] }]
let topLevelOp = 'and';         // 'and' | 'or' — how top-level groups/singletons combine
let conditionsById = {};        // id -> condition descriptor
let filterGroupIdCounter = 0;
let selectedGroupIds = new Set();// group ids selected by clicking the group box (for nesting)
let selectedChipIds = new Set();  // chip ids selected by clicking a chip
let negatedFilterIds = new Set(); // condition or group ids whose result is complemented

// Constraints swept/clicked to fold into the aggregation (transient preview).
let selectedConIndices = new Set();

const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');
const uploadSection = document.getElementById('upload-section');
const heroSection = document.getElementById('hero-section');
const uploadStatus = document.getElementById('upload-status');
const resultsSection = document.getElementById('results-section');
const modelNameEl = document.getElementById('model-name');
const statsGrid = document.getElementById('stats-grid');
const constraintsList = document.getElementById('constraints-list');
const constraintsCount = document.getElementById('constraints-count');
const showMoreBtn = document.getElementById('show-more-btn');
const newUploadBtn = document.getElementById('new-upload-btn');
let presolvedDownloadUrl = null;
function updatePresolvedDownload() {
    const button = document.getElementById('download-presolved-btn');
    if (presolvedDownloadUrl) URL.revokeObjectURL(presolvedDownloadUrl);
    presolvedDownloadUrl = null;
    button.removeAttribute('href');
    button.classList.add('hidden');
    if (!isPresolved || !modelData || !modelData.presolved_file) return;
    presolvedDownloadUrl = URL.createObjectURL(modelData.presolved_file);
    const base = currentUploadFile.name.replace(/\.gz$/i, '').replace(/\.[^.]+$/, '');
    button.href = presolvedDownloadUrl;
    const format = modelData.presolve?.format || 'mps';
    button.download = base + '-presolved.' + format;
    button.textContent = 'Download presolved .' + format;
    button.classList.remove('hidden');
}

const downloadBtn = document.getElementById('download-btn');
const mathToggle = document.getElementById('math-toggle');
const presolveBtn = document.getElementById('presolve-btn');
const cliquesPanel = document.getElementById('cliques-panel');
const symmetryPanel = document.getElementById('symmetry-panel');
const solveLpBtn = document.getElementById('solve-lp-btn');
const solveMipBtn = document.getElementById('solve-mip-btn');
const fractionalFilterInput = document.getElementById('con-fractional-filter');
fractionalFilterInput.addEventListener('change', function() {
    activeFractionalFilter = this.checked;
    applyFilters();
});

function resetFractionalFilter() {
    activeFractionalFilter = false;
    fractionalFilterInput.checked = false;
    negatedFilterIds.delete('fractional');
    filterGroups.forEach(function(g) { g.memberIds = g.memberIds.filter(function(id) { return id !== 'fractional'; }); });
    filterGroups = filterGroups.filter(function(g) { return g.memberIds.length > 1; });
}

function updateFractionalFilter() {
    fractionalFilterInput.disabled = !(lpSolution && lpSolution.col_values);
    if (fractionalFilterInput.disabled) resetFractionalFilter();
}

const filterPill = document.getElementById('active-filter-pill');

function combineBools(vals, op) {
    if (op === 'or') return vals.some(Boolean);
    return vals.every(Boolean);
}

// Build the current set of active filter conditions (chips) from filter state.
function buildConditions() {
    conditionsById = {};
    function add(c) { conditionsById[c.id] = c; }

    if (activeTypeFilter.size > 0) {
        activeTypeFilter.forEach(function(t) {
            add({
                id: 'type:' + t, kind: 'type', value: t, label: t,
                matches: function(con) { return (con._tags || []).indexOf(t) !== -1; }
            });
        });
    }
    if (activeVarFilter.size > 0) {
        activeVarFilter.forEach(function(vi) {
            // Show the variable exactly as it appears in the constraint rows (x<index>).
            add({
                id: 'var:' + vi, kind: 'var', value: vi, label: 'x' + vi,
                matches: function(con) { return con.terms.some(function(t) { return String(t.var_index) === String(vi); }); }
            });
        });
    }
    if (activeFractionalFilter && lpSolution && lpSolution.col_values) {
        add({
            id: 'fractional', kind: 'fractional', label: 'fractional value',
            matches: function(con) {
                return con.terms.some(function(t) {
                    var value = lpSolution.col_values[t.var_index];
                    return t.coeff !== 0 && Number.isFinite(value) && Math.abs(value - Math.round(value)) > 1e-6;
                });
            }
        });
    }
    if (activeConNameFilter) {
        var text = activeConNameFilter;
        add({
            id: 'conname:' + text, kind: 'conname', value: text, label: 'name "' + text + '"',
            matches: function(con) { return con.name.toLowerCase().indexOf(text.toLowerCase()) !== -1; }
        });
    }
    if (activeNzFilterValue != null) {
        var op = activeNzFilterOp, val = activeNzFilterValue;
        add({
            id: 'nz:' + op + ':' + val, kind: 'nz', value: val,
            label: 'nz ' + nzOpSymbol(op) + ' ' + val,
            matches: function(con) {
                var n = con.terms ? con.terms.length : 0;
                if (op === '=') return n === val;
                if (op === '>=') return n >= val;
                return n <= val;
            }
        });
    }
    if (activeVarNameFilter) {
        var vtext = activeVarNameFilter;
        add({
            id: 'varname:' + vtext, kind: 'varname', value: vtext, label: 'var name "' + vtext + '"',
            matches: function() { return true; }
        });
    }
    if (activeComponentFilter) {
        var cidx = activeComponentFilter.stat.index;
        add({
            id: 'component:' + cidx, kind: 'component', value: cidx, label: 'component ' + cidx,
            matches: function(con, conIdx) { return activeComponentFilter.rowSet.has(conIdx); }
        });
    }
    if (activeConstraintVarFilter != null) {
        var conIdx = activeConstraintVarFilter;
        var conName = modelData && modelData.constraints[conIdx] ? modelData.constraints[conIdx].name : '#' + conIdx;
        add({
            id: 'convar:' + conIdx, kind: 'convar', value: conIdx, label: 'shares vars w/ ' + conName,
            matches: function(con) {
                var c = modelData.constraints[conIdx];
                if (!c) return false;
                var varSet = new Set(c.terms.map(function(t) { return t.var_index; }));
                return con.terms.some(function(t) { return varSet.has(t.var_index); });
            }
        });
    }
}

function filterResult(id, result) {
    return negatedFilterIds.has(id) ? !result : result;
}

function isGroupId(id) {
    return filterGroups.some(function(g) { return g.id === id; });
}

// Collect every condition-chip id that is referenced anywhere in the group tree.
function collectGroupedChipIds() {
    var set = {};
    function walk(g) {
        g.memberIds.forEach(function(id) {
            var sub = filterGroups.filter(function(x) { return x.id === id; })[0];
            if (sub) walk(sub); else set[id] = true;
        });
    }
    filterGroups.forEach(walk);
    return set;
}

// Top-level items = groups not referenced by another group + ungrouped chips.
function getTopLevelItems() {
    var childGroupIds = {};
    filterGroups.forEach(function(g) { g.memberIds.forEach(function(id) { if (isGroupId(id)) childGroupIds[id] = true; }); });
    var groupedChips = collectGroupedChipIds();
    var items = [];
    filterGroups.forEach(function(g) { if (!childGroupIds[g.id]) items.push({ type: 'group', g: g }); });
    Object.keys(conditionsById).forEach(function(id) {
        var c = conditionsById[id];
        if (c.kind !== 'varname' && !groupedChips[id]) items.push({ type: 'chip', c: c });
    });
    return items;
}

// Recursively evaluate a group (which may contain chips and/or nested groups).
function evalGroup(g, con, conIdx, matches) {
    var res = g.memberIds.map(function(id) {
        var sub = filterGroups.filter(function(x) { return x.id === id; })[0];
        if (sub) return evalGroup(sub, con, conIdx, matches);
        var c = conditionsById[id];
        return c ? filterResult(id, matches ? matches(c, con, conIdx) : c.matches(con, conIdx)) : true;
    });
    return filterResult(g.id, combineBools(res, g.op));
}

// Evaluate the filter expression (nested groups + singletons, combined by topLevelOp).
function constraintMatchesActiveFilters(con, conIdx, matches) {
    var conds = Object.keys(conditionsById).map(function(id) { return conditionsById[id]; });
    if (conds.length === 0) return true;
    var items = getTopLevelItems();
    var results = items.map(function(item) {
        if (item.type === 'group') return evalGroup(item.g, con, conIdx, matches);
        return filterResult(item.c.id, matches ? matches(item.c, con, conIdx) : item.c.matches(con, conIdx));
    });
    if (results.length === 0) return true;
    return combineBools(results, topLevelOp);
}

function renderFilterChip(c, nonGroupable) {
    var negated = negatedFilterIds.has(c.id);
    var ng = nonGroupable ? ' non-groupable' : '';
    var sel = (!nonGroupable && selectedChipIds.has(c.id)) ? ' selected' : '';
    var tip = nonGroupable ? 'Not part of the filter expression' : 'Drag to marquee · click to select · right-click to toggle NOT';
    return '<span class="filter-chip' + sel + ng + (negated ? ' negated' : '') + '" data-cond-id="' + c.id + '" title="' + tip + '">' +
        (negated ? '<strong class="filter-not">NOT</strong> ' : '') + escapeHtml(c.label) +
        '<button class="filter-chip-remove" data-action="remove-cond" data-cond-id="' + c.id + '" title="Remove">×</button>' +
        '</span>';
}

function renderFilterGroupBox(g) {
    var selCls = (selectedGroupIds.has(g.id) ? ' selected' : '') + (negatedFilterIds.has(g.id) ? ' negated' : '');
    var html = '<span class="filter-group-box' + selCls + '" data-group-id="' + g.id + '" title="Drag to marquee · click to select group · right-click to toggle NOT">';
    g.memberIds.forEach(function(id, i) {
        if (i > 0) {
            html += '<button class="filter-op" data-action="toggle-group-op" data-group-id="' + g.id + '" title="Toggle this group\'s operator">' + g.op.toUpperCase() + '</button> ';
        }
        var sub = filterGroups.filter(function(x) { return x.id === id; })[0];
        if (sub) {
            html += renderFilterGroupBox(sub);
        } else {
            var c = conditionsById[id];
            if (c) html += renderFilterChip(c, false);
        }
    });
    html += '<button class="filter-group-remove" data-action="ungroup" data-group-id="' + g.id + '" title="Remove this group">×</button>';
    html += '</span>';
    return html;
}

function updateFilterPill() {
    refreshCliquesImplications();
    if (!filterPill) return;
    buildConditions();
    var conds = Object.keys(conditionsById).map(function(id) { return conditionsById[id]; });
    if (conds.length === 0) {
        negatedFilterIds.clear();
        filterPill.classList.add('hidden');
        selectedGroupIds = new Set();
        selectedChipIds = new Set();
        updateHashState();
        return;
    }
    negatedFilterIds.forEach(function(id) {
        if (!conditionsById[id] && !isGroupId(id)) negatedFilterIds.delete(id);
    });
    // Drop any selected-group references that no longer exist.
    var stale = [];
    selectedGroupIds.forEach(function(id) { if (!isGroupId(id)) stale.push(id); });
    stale.forEach(function(id) { selectedGroupIds.delete(id); });
    var varname = conds.filter(function(c) { return c.kind === 'varname'; });
    var topItems = getTopLevelItems();

    var html = '<span class="filter-label filter-label-lead">Filtered by</span> ';
    topItems.forEach(function(item, i) {
        if (i > 0) {
            html += '<button class="filter-op" data-action="toggle-topop" title="How the top-level items combine">' + topLevelOp.toUpperCase() + '</button> ';
        }
        if (item.type === 'group') {
            html += renderFilterGroupBox(item.g);
        } else {
            html += renderFilterChip(item.c, false);
        }
    });
    varname.forEach(function(c) { html += renderFilterChip(c, true); });
    html += ' <button class="filter-clear" data-action="clear-all">Clear all</button>';

    filterPill.innerHTML = html + '<div class="filter-marquee" hidden></div>';
    filterPill.classList.remove('hidden');
    updateHashState();
}

// Wrap the given ids (>= 2) into a new group (default AND). Ids may be condition
// chip ids OR other group ids (nesting).
function createGroup(op, memberIds) {
    if (!memberIds || memberIds.length < 2) return;
    var gid = 'g' + (filterGroupIdCounter++);
    // Detach the ids from any group they currently belong to (so they become members of the new group).
    filterGroups.forEach(function(g) {
        g.memberIds = g.memberIds.filter(function(id) { return memberIds.indexOf(id) === -1; });
    });
    filterGroups = filterGroups.filter(function(g) { return g.memberIds.length > 1; });
    filterGroups.push({ id: gid, op: op, memberIds: memberIds });
    applyFilters();
}

// If >= 2 groups are currently selected by clicking, wrap them into a parent group.
function maybeCommitSelection() {
    var memberIds = Array.from(selectedGroupIds).concat(Array.from(selectedChipIds));
    if (memberIds.length >= 2) {
        selectedGroupIds = new Set();
        selectedChipIds = new Set();
        createGroup('and', memberIds);
        return true;
    }
    return false;
}

function removeFilterCondition(condId) {
    var c = conditionsById[condId];
    if (!c) return;
    switch (c.kind) {
        case 'fractional':
            resetFractionalFilter();
            break;
        case 'type':
            activeTypeFilter.delete(c.value);
            var tag = document.querySelector('.type-tag[data-type="' + CSS.escape(c.value) + '"]');
            if (tag) tag.classList.remove('active');
            break;
        case 'var':
            activeVarFilter.delete(c.value);
            document.querySelectorAll('.var-hover[data-var="' + c.value + '"]').forEach(function(s) {
                s.classList.remove('var-highlight-persist');
            });
            break;
        case 'conname':
            activeConNameFilter = '';
            var cnf = document.getElementById('con-name-filter');
            if (cnf) cnf.value = '';
            break;
        case 'nz':
            activeNzFilterValue = null;
            activeNzFilterOp = '<=';
            var cnz = document.getElementById('con-nz-filter');
            if (cnz) cnz.value = '';
            var cnzo = document.getElementById('con-nz-op');
            if (cnzo) cnzo.value = '<=';
            break;
        case 'varname':
            activeVarNameFilter = '';
            var vnf = document.getElementById('var-name-filter');
            if (vnf) vnf.value = '';
            break;
        case 'component':
            activeComponentFilter = null;
            var cb = document.getElementById('component-filter-banner');
            if (cb) cb.classList.add('hidden');
            break;
        case 'convar':
            activeConstraintVarFilter = null;
            var cvb = document.getElementById('constraint-var-filter-banner');
            if (cvb) cvb.classList.add('hidden');
            break;
    }
    filterGroups.forEach(function(g) { g.memberIds = g.memberIds.filter(function(id) { return id !== condId; }); });
    filterGroups = filterGroups.filter(function(g) { return g.memberIds.length > 1; });
    applyFilters();
    renderVariablesInit();
}

// Delegated handlers for the filter pill (chip remove, group ops, clear all).
if (filterPill) {
    filterPill.addEventListener('click', function(e) {
        var btn = e.target.closest('[data-action]');
        if (!btn) return;
        var action = btn.dataset.action;
        if (action === 'clear-all') {
            clearAllFilters();
        } else if (action === 'remove-cond') {
            removeFilterCondition(btn.dataset.condId);
        } else if (action === 'toggle-group-op') {
            var g = filterGroups.filter(function(g) { return g.id === btn.dataset.groupId; })[0];
            if (g) { g.op = g.op === 'and' ? 'or' : 'and'; applyFilters(); }
        } else if (action === 'ungroup') {
            filterGroups = filterGroups.filter(function(g) { return g.id !== btn.dataset.groupId; });
            applyFilters();
        } else if (action === 'toggle-topop') {
            topLevelOp = topLevelOp === 'and' ? 'or' : 'and';
            applyFilters();
        }
    });
}

// Rubber-band selection of filter chips in the pill.
var selDrag = false;
var selMoved = false;
var selStartX = 0, selStartY = 0;

function startMarquee(e) {
    var marquee = filterPill.querySelector('.filter-marquee');
    if (!marquee) return;
    var rect = filterPill.getBoundingClientRect();
    marquee.hidden = false;
    marquee.style.left = (e.clientX - rect.left) + 'px';
    marquee.style.top = (e.clientY - rect.top) + 'px';
    marquee.style.width = '0px';
    marquee.style.height = '0px';
}

function moveMarquee(e) {
    var marquee = filterPill.querySelector('.filter-marquee');
    if (!marquee) return;
    var rect = filterPill.getBoundingClientRect();
    var dx = e.clientX - selStartX;
    var dy = e.clientY - selStartY;
    marquee.style.left = (Math.min(e.clientX, selStartX) - rect.left) + 'px';
    marquee.style.top = (Math.min(e.clientY, selStartY) - rect.top) + 'px';
    marquee.style.width = Math.abs(dx) + 'px';
    marquee.style.height = Math.abs(dy) + 'px';
}

if (filterPill) {
    filterPill.addEventListener('contextmenu', function(e) {
        if (e.target.closest('button, .non-groupable')) return;
        var item = e.target.closest('.filter-chip, .filter-group-box');
        if (!item) return;
        e.preventDefault();
        var id = item.dataset.condId || item.dataset.groupId;
        if (negatedFilterIds.has(id)) negatedFilterIds.delete(id);
        else negatedFilterIds.add(id);
        applyFilters();
    });
    filterPill.addEventListener('mousedown', function(e) {
        if (e.button !== 0 || e.ctrlKey || e.target.closest('button')) return;
        selDrag = true;
        selMoved = false;
        selStartX = e.clientX;
        selStartY = e.clientY;
        startMarquee(e);
    });
    window.addEventListener('mousemove', function(e) {
        if (!selDrag) return;
        var dx = e.clientX - selStartX;
        var dy = e.clientY - selStartY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) selMoved = true;
        moveMarquee(e);
    });
    window.addEventListener('mouseup', function(e) {
        if (!selDrag) return;
        selDrag = false;
        var marquee = filterPill.querySelector('.filter-marquee');
        if (marquee) marquee.hidden = true;

        if (!selMoved) {
            // Plain click: toggle selection of a whole group (its box background) or of a chip.
            if (!e.target.closest('[data-action]')) {
                var box = e.target.closest('.filter-group-box');
                var chip = e.target.closest('.filter-chip');
                if (box && !chip) {
                    var gid = box.dataset.groupId;
                    if (selectedGroupIds.has(gid)) selectedGroupIds.delete(gid);
                    else selectedGroupIds.add(gid);
                    if (!maybeCommitSelection()) updateFilterPill();
                } else if (chip && !chip.classList.contains('non-groupable')) {
                    var cid = chip.dataset.condId;
                    if (selectedChipIds.has(cid)) selectedChipIds.delete(cid);
                    else selectedChipIds.add(cid);
                    if (!maybeCommitSelection()) updateFilterPill();
                }
            }
            return;
        }

        // Marquee: gather chips overlapping the drag rectangle; combine with any group(s)
        // selected by clicking (option A), then wrap them into a group (>= 2).
        var rect = filterPill.getBoundingClientRect();
        var x0 = Math.min(e.clientX, selStartX) - rect.left;
        var y0 = Math.min(e.clientY, selStartY) - rect.top;
        var x1 = Math.max(e.clientX, selStartX) - rect.left;
        var y1 = Math.max(e.clientY, selStartY) - rect.top;
        var ids = [];
        filterPill.querySelectorAll('.filter-chip').forEach(function(chip) {
            if (chip.classList.contains('non-groupable')) return;
            // Skip chips that live inside a group already selected as a whole.
            var skip = false, el = chip.parentElement;
            while (el && el !== filterPill) {
                if (el.classList && el.classList.contains('filter-group-box') && selectedGroupIds.has(el.dataset.groupId)) { skip = true; break; }
                el = el.parentElement;
            }
            if (skip) return;
            var r = chip.getBoundingClientRect();
            var cr = { left: r.left - rect.left, top: r.top - rect.top, right: r.left - rect.left + r.width, bottom: r.top - rect.top + r.height };
            if (!(cr.right < x0 || cr.left > x1 || cr.bottom < y0 || cr.top > y1)) {
                ids.push(chip.dataset.condId);
            }
        });
        var memberSet = new Set(selectedGroupIds);
        selectedChipIds.forEach(function(id) { memberSet.add(id); });
        ids.forEach(function(id) { memberSet.add(id); });
        selectedGroupIds = new Set();
        selectedChipIds = new Set();
        var memberIds = Array.from(memberSet);
        if (memberIds.length >= 2) createGroup('and', memberIds);
    });
}

function nzOpSymbol(op) {
    switch (op) {
        case '=': return '=';
        case '>=': return '\u2265';   // ≥
        case '<=':
        default: return '\u2264';     // ≤
    }
}

function clearAllFilters() {
    resetFractionalFilter();
    filterGroups = [];
    negatedFilterIds.clear();
    topLevelOp = 'and';
    selectedGroupIds = new Set();
    selectedChipIds = new Set();
    if (activeTypeFilter.size > 0) {
        activeTypeFilter.clear();
        typeFilterOp = 'or';
        document.querySelectorAll('.type-tag').forEach(function(t) { t.classList.remove('active'); });
    }
    if (activeVarFilter.size > 0) {
        activeVarFilter.clear();
        varFilterOp = 'and';
        document.querySelectorAll('.var-hover').forEach(function(s) { s.classList.remove('var-highlight-persist'); });
    }
    if (activeComponentFilter) {
        clearComponentFilter();
    }
    if (typeof activeConstraintVarFilter !== 'undefined' && activeConstraintVarFilter != null) {
        clearConstraintVarFilter();
    }
    if (activeConNameFilter) {
        activeConNameFilter = '';
        var cnf = document.getElementById('con-name-filter');
        if (cnf) cnf.value = '';
    }
    if (activeNzFilterValue != null) {
        activeNzFilterValue = null;
        activeNzFilterOp = '<=';
        var cnz = document.getElementById('con-nz-filter');
        if (cnz) cnz.value = '';
        var cnzo = document.getElementById('con-nz-op');
        if (cnzo) cnzo.value = '<=';
    }
    if (activeVarNameFilter) {
        activeVarNameFilter = '';
        var vnf = document.getElementById('var-name-filter');
        if (vnf) vnf.value = '';
    }
    applyFilters();
    updateFilterPill();
}

// --- URL hash state for filters ---

function updateHashState() {
    if (!currentInstanceName) return;
    var hash = '#instance=' + encodeURIComponent(currentInstanceName);
    if (activeTypeFilter.size > 0) {
        hash += '&type=' + Array.from(activeTypeFilter).map(encodeURIComponent).join(',');
        if (typeFilterOp !== 'or') hash += '&typeOp=' + typeFilterOp;
    }
    if (activeVarFilter.size > 0) {
        hash += '&var=' + Array.from(activeVarFilter).map(encodeURIComponent).join(',');
        if (varFilterOp !== 'and') hash += '&varOp=' + varFilterOp;
    }
    history.replaceState(null, '', hash);
}

function parseHashParams() {
    var hash = location.hash.slice(1);
    var params = {};
    hash.split('&').forEach(function(part) {
        var eq = part.indexOf('=');
        if (eq > 0) {
            try {
                params[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1));
            } catch {
                params[part.slice(0, eq)] = '';
            }
        }
    });
    return params;
}

// --- Instance metadata (tags, collections) ---

var _miplibMeta = null;
var _collections = null;
var _miplibDetails = null;
var _metaPromise = null;
var _groupIndex = null;

function buildGroupIndex() {
    if (_groupIndex || !_miplibDetails) return _groupIndex;
    _groupIndex = {};
    Object.keys(_miplibDetails).forEach(function(name) {
        var g = _miplibDetails[name].group;
        if (!g) return;
        if (!_groupIndex[g]) _groupIndex[g] = [];
        _groupIndex[g].push(name);
    });
    Object.keys(_groupIndex).forEach(function(k) { _groupIndex[k].sort(); });
    return _groupIndex;
}

function collectionColor(name) {
    var hash = 0;
    for (var i = 0; i < name.length; i++) {
        hash = name.charCodeAt(i) + ((hash << 5) - hash);
        hash = hash & hash;
    }
    var hue = ((hash % 360) + 360) % 360;
    return 'hsl(' + hue + ', 70%, 65%)';
}

function fetchInstanceMeta() {
    if (_metaPromise) return _metaPromise;
    _metaPromise = Promise.all([
        fetch(MIPVIZ_INSTANCES_BASE + 'miplib-metadata.json').then(function(r) { return r.json(); }).catch(function() { return []; }),
        fetch('./collections.json').then(function(r) {
            if (!r.ok) throw new Error('Failed to load collections: HTTP ' + r.status);
            return r.json();
        }).then(function(colls) {
            var map = {};
            colls.forEach(function(c) {
                c.instances.forEach(function(inst) {
                    if (!map[inst]) map[inst] = [];
                    map[inst].push(c.name);
                });
            });
            return map;
        }).catch(function() { return {}; }),
        fetch(MIPVIZ_INSTANCES_BASE + 'miplib-details.json').then(function(r) { return r.json(); }).catch(function() { return {}; })
    ]).then(function(results) {
        var metaArr = results[0];
        _miplibMeta = {};
        metaArr.forEach(function(m) { _miplibMeta[m.name] = m; });
        _collections = results[1];
        _miplibDetails = results[2] || {};
    });
    return _metaPromise;
}

function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Writes MIPLIB info content into #miplib-details-body. Returns the
// render result {hasContent, summary} without touching tab/card visibility.
function renderMiplibDetails(instanceName) {
    var body = document.getElementById('miplib-details-body');
    if (!body) return { hasContent: false, summary: '' };
    body.innerHTML = '';
    var d = (_miplibDetails && instanceName) ? _miplibDetails[instanceName] : null;
    if (!d) return { hasContent: false, summary: '' };

    var parts = [];
    if (d.description) {
        parts.push('<p class="miplib-description">' + escapeHtml(d.description) + '</p>');
    }

    // Facts grid
    var facts = [];
    function addFact(label, value) {
        if (value == null || value === '' || value === '-') return;
        facts.push(
            '<div><span class="miplib-fact-label">' + escapeHtml(label) + '</span>' +
            '<span class="miplib-fact-value">' + value + '</span></div>'
        );
    }
    addFact('Submitter', escapeHtml(d.submitter));
    addFact('Objective', escapeHtml(d.objective));
    addFact('Density', escapeHtml(d.density));
    addFact('Group', escapeHtml(d.group));
    if (d.mps_file_url) {
        addFact('Download', '<a href="' + escapeHtml(d.mps_file_url) + '" target="_blank" rel="noopener">.mps.gz</a>');
    }
    if (facts.length) {
        parts.push('<div class="miplib-facts">' + facts.join('') + '</div>');
    }

    // Related instances in the same group
    if (d.group) {
        var idx = buildGroupIndex();
        var siblings = ((idx && idx[d.group]) || []).filter(function(n) {
            return n !== instanceName;
        });
        if (siblings.length) {
            parts.push(
                '<div class="miplib-subheader">More in group <code class="miplib-group-code">' +
                escapeHtml(d.group) + '</code></div>'
            );
            var chips = siblings.map(function(n) {
                return '<a class="related-chip" href="#instance=' +
                    encodeURIComponent(n) + '">' + escapeHtml(n) + '</a>';
            }).join('');
            parts.push('<div class="related-chips">' + chips + '</div>');
        }
    }

    // Solutions table
    var sols = Array.isArray(d.solutions) ? d.solutions : [];
    if (sols.length) {
        parts.push('<div class="miplib-subheader">Best known solutions</div>');
        var rows = sols.map(function(s) {
            var idCell = s.download_url
                ? '<a href="' + escapeHtml(s.download_url) + '" target="_blank" rel="noopener">' + escapeHtml(s.id) + '</a>'
                : escapeHtml(s.id);
            return '<tr>' +
                '<td>' + idCell + '</td>' +
                '<td class="num">' + escapeHtml(s.objective) + '</td>' +
                '<td>' + escapeHtml(s.date) + '</td>' +
                '<td>' + escapeHtml(s.submitter === '-' ? '' : s.submitter) + '</td>' +
                '<td>' + escapeHtml(s.description) + '</td>' +
                '</tr>';
        }).join('');
        parts.push(
            '<table class="miplib-solutions"><thead><tr>' +
            '<th>ID</th><th>Objective</th><th>Date</th><th>Submitter</th><th>Description</th>' +
            '</tr></thead><tbody>' + rows + '</tbody></table>'
        );
    }

    // Reference (only when it looks like real bibtex)
    var ref = d.reference_bibtex;
    if (ref && /^\s*@/.test(ref)) {
        parts.push('<div class="miplib-subheader">Reference</div>');
        parts.push('<div class="miplib-bibtex"><pre>' + escapeHtml(ref) + '</pre></div>');
    }

    if (!parts.length) return { hasContent: false, summary: '' };

    body.innerHTML = parts.join('');
    var bits = [];
    if (d.submitter) bits.push(d.submitter);
    if (sols.length) bits.push(sols.length + ' solution' + (sols.length === 1 ? '' : 's'));
    return { hasContent: true, summary: bits.join(' · ') };
}

// --- Curated instance notes (markdown) ---
var _notesCache = {}; // name -> Promise<string | null>

function fetchNoteAt(path) {
    if (_notesCache[path]) return _notesCache[path];
    var url = MIPVIZ_INSTANCES_BASE + path;
    _notesCache[path] = fetch(url).then(function(r) {
        if (!r.ok) return null;
        return r.text();
    }).catch(function() { return null; });
    return _notesCache[path];
}

function fetchInstanceNote(name) {
    return fetchNoteAt('notes/' + encodeURIComponent(name) + '.md');
}

function fetchGroupNote(group) {
    if (!group) return Promise.resolve(null);
    return fetchNoteAt('notes/groups/' + encodeURIComponent(group) + '.md');
}

function rewriteNoteImages(containerEl, imageBase) {
    containerEl.querySelectorAll('img').forEach(function(img) {
        var src = img.getAttribute('src') || '';
        if (/^(https?:|data:|\/\/)/i.test(src)) return;
        var clean = src.replace(/^\.\//, '');
        img.src = imageBase + clean;
        img.loading = 'lazy';
    });
    containerEl.querySelectorAll('a[href]').forEach(function(a) {
        a.target = '_blank';
        a.rel = 'noopener';
    });
}

// Lazy-load the Sigma-based graph renderer the first time a note block
// contains a `mipviz-graph` fenced code block.
function renderNoteGraphBlocks(containerEl, imageBase) {
    if (!containerEl) return;
    var blocks = containerEl.querySelectorAll('pre > code.language-mipviz-graph');
    if (!blocks.length) return;
    import('./graph-notes.js?v=1').then(function(m) {
        m.renderGraphBlocks(containerEl, imageBase);
    }).catch(function(err) {
        console.warn('Failed to load graph-notes.js', err);
    });
}

// GitHub edit/create URLs for the mipviz-instances notes folder.
var NOTES_REPO_EDIT_BASE = 'https://github.com/mmghannam/mipviz-instances/edit/main/notes/';
var NOTES_REPO_NEW_BASE = 'https://github.com/mmghannam/mipviz-instances/new/main/notes';
var GITHUB_MARK_SVG = '<svg class="gh-mark" viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';

function makeNoteFooter(label, editUrl) {
    var footer = document.createElement('div');
    footer.className = 'note-footer';
    footer.innerHTML =
        '<a href="' + editUrl + '" target="_blank" rel="noopener">' +
        GITHUB_MARK_SVG + ' Edit on GitHub' +
        (label ? ' <span class="note-footer-file">(' + label + ')</span>' : '') +
        '</a>';
    return footer;
}

function makeEmptyNoteState(instanceName, group) {
    var wrap = document.createElement('div');
    wrap.className = 'note-empty';
    var newInstanceUrl = NOTES_REPO_NEW_BASE +
        '?filename=' + encodeURIComponent(instanceName + '.md');
    var newGroupUrl = group
        ? NOTES_REPO_NEW_BASE + '?filename=' + encodeURIComponent('groups/' + group + '.md')
        : null;

    wrap.innerHTML =
        '<p>No notes yet for this instance. ' +
        'Notes are curated in the public <a href="https://github.com/mmghannam/mipviz-instances" target="_blank" rel="noopener">mipviz-instances</a> repo and typically include:</p>' +
        '<ul>' +
        '<li>What the instance models (problem description, origin)</li>' +
        '<li>Techniques, reformulations, or heuristics known to help</li>' +
        '<li>Links to papers or original sources (every note must end with linked references)</li>' +
        '</ul>' +
        '<div class="note-empty-actions">' +
        '<a class="btn-ghost" href="' + newInstanceUrl + '" target="_blank" rel="noopener">' +
        GITHUB_MARK_SVG + ' Add note for ' + escapeHtml(instanceName) + '</a>' +
        (newGroupUrl
            ? '<a class="btn-ghost" href="' + newGroupUrl + '" target="_blank" rel="noopener">' +
              GITHUB_MARK_SVG + ' Add group note for ' + escapeHtml(group) + '</a>'
            : '') +
        '</div>';
    return wrap;
}

// Writes per-instance + group notes into #instance-notes-body.
// Always returns hasContent:true for MIPLIB-known instances so the tab
// stays visible with an empty-state invitation when no note file exists.
function renderInstanceNotes(instanceName) {
    var body = document.getElementById('instance-notes-body');
    if (!body) return Promise.resolve({ hasContent: false, summary: '' });
    body.innerHTML = '';
    if (!instanceName || typeof marked === 'undefined') {
        return Promise.resolve({ hasContent: false, summary: '' });
    }
    var meta = (_miplibDetails && _miplibDetails[instanceName]) || null;
    // Notes tab is only shown for MIPLIB-known instances; uploaded files skip it.
    if (!meta) return Promise.resolve({ hasContent: false, summary: '' });
    var group = meta.group || null;
    var notesBase = MIPVIZ_INSTANCES_BASE + 'notes/';

    return Promise.all([
        fetchInstanceNote(instanceName),
        fetchGroupNote(group),
    ]).then(function(results) {
        var instanceMd = results[0];
        var groupMd = results[1];
        var summary = '';

        if (instanceMd) {
            var instDiv = document.createElement('div');
            instDiv.className = 'note-block note-block-instance';
            try {
                instDiv.innerHTML = marked.parse(instanceMd, { breaks: false, gfm: true });
            } catch (e) { instDiv.innerHTML = ''; }
            var instBase = notesBase + encodeURIComponent(instanceName) + '/';
            rewriteNoteImages(instDiv, instBase);
            renderNoteGraphBlocks(instDiv, instBase);
            instDiv.appendChild(makeNoteFooter(
                instanceName + '.md',
                NOTES_REPO_EDIT_BASE + encodeURIComponent(instanceName) + '.md'
            ));
            body.appendChild(instDiv);
            var firstH = instDiv.querySelector('h1, h2, h3');
            if (firstH) summary = firstH.textContent;
        }

        if (groupMd) {
            if (instanceMd) {
                var sep = document.createElement('div');
                sep.className = 'note-group-label';
                sep.textContent = 'Group: ' + group;
                body.appendChild(sep);
            }
            var groupDiv = document.createElement('div');
            groupDiv.className = 'note-block note-block-group';
            try {
                groupDiv.innerHTML = marked.parse(groupMd, { breaks: false, gfm: true });
            } catch (e) { groupDiv.innerHTML = ''; }
            var groupBase = notesBase + 'groups/' + encodeURIComponent(group) + '/';
            rewriteNoteImages(groupDiv, groupBase);
            renderNoteGraphBlocks(groupDiv, groupBase);
            groupDiv.appendChild(makeNoteFooter(
                'groups/' + group + '.md',
                NOTES_REPO_EDIT_BASE + 'groups/' + encodeURIComponent(group) + '.md'
            ));
            body.appendChild(groupDiv);
            if (!summary) {
                var gh = groupDiv.querySelector('h1, h2, h3');
                summary = gh ? gh.textContent : ('group: ' + group);
            }
        }

        if (!instanceMd && !groupMd) {
            body.appendChild(makeEmptyNoteState(instanceName, group));
            summary = 'no notes yet';
        }

        return { hasContent: true, summary: summary };
    });
}

// Orchestrator: render both panes, show/hide tabs, activate default.
function renderInstanceAbout(instanceName) {
    var card = document.getElementById('instance-about');
    if (!card) return;
    var miplibTab = card.querySelector('.about-tab[data-pane="miplib"]');
    var notesTab = card.querySelector('.about-tab[data-pane="notes"]');
    var miplibPane = document.getElementById('miplib-details-body');
    var notesPane = document.getElementById('instance-notes-body');
    var summaryEl = document.getElementById('instance-about-summary');

    // Reset
    card.classList.add('hidden');
    card.removeAttribute('open');
    miplibTab.classList.add('hidden');
    notesTab.classList.add('hidden');
    miplibTab.classList.remove('active');
    notesTab.classList.remove('active');
    miplibPane.classList.add('hidden');
    notesPane.classList.add('hidden');
    if (summaryEl) summaryEl.textContent = '';

    var miplibResult = renderMiplibDetails(instanceName);
    if (miplibResult.hasContent) {
        miplibTab.classList.remove('hidden');
        activateAboutTab('miplib');
        if (summaryEl) summaryEl.textContent = miplibResult.summary || '';
        card.classList.remove('hidden');
    }

    renderInstanceNotes(instanceName).then(function(notesResult) {
        if (document.getElementById('model-name').textContent.trim() !== instanceName) return;
        if (!notesResult.hasContent) return;
        notesTab.classList.remove('hidden');
        if (!miplibResult.hasContent) {
            activateAboutTab('notes');
            if (summaryEl) summaryEl.textContent = notesResult.summary || '';
            card.classList.remove('hidden');
        }
    });
}

function activateAboutTab(pane) {
    var card = document.getElementById('instance-about');
    if (!card) return;
    card.querySelectorAll('.about-tab').forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.pane === pane);
    });
    card.querySelectorAll('.about-pane').forEach(function(p) {
        p.classList.toggle('hidden', p.dataset.pane !== pane);
    });
}

// Wire tab click handlers once at load.
(function() {
    document.addEventListener('click', function(e) {
        var btn = e.target.closest && e.target.closest('.about-tab');
        if (!btn) return;
        e.preventDefault();
        activateAboutTab(btn.dataset.pane);
    });
})();

function renderInstanceMeta(instanceName) {
    var metaEl = document.getElementById('instance-meta');
    if (!metaEl) return;
    if (!instanceName || (!_miplibMeta && !_collections)) {
        metaEl.classList.add('hidden');
        return;
    }
    var html = '';
    var skip = { benchmark: 1, benchmark_suitable: 1, easy: 1, hard: 1, open: 1, no_solution: 1 };
    // Status
    var meta = _miplibMeta ? _miplibMeta[instanceName] : null;
    if (meta && meta.status) {
        var cls = meta.status === 'easy' ? 'status-easy' : meta.status === 'hard' ? 'status-hard' : 'status-open';
        html += '<span class="instance-status ' + cls + '">' + meta.status + '</span>';
    }
    // MIPLIB tags
    if (meta && meta.tags) {
        meta.tags.filter(function(t) { return !skip[t]; }).forEach(function(t) {
            var color = collectionColor('miplib_' + t);
            html += '<span class="miplib-tag" style="color:' + color + ';border-color:' + color + '">' + t.replace(/_/g, ' ') + '</span>';
        });
    }
    // Collections
    var colls = _collections ? _collections[instanceName] : null;
    if (colls) {
        colls.forEach(function(c) {
            var color = collectionColor(c);
            html += '<span class="collection-tag" style="color:' + color + ';border-color:' + color + '">' + c.replace(/_/g, ' ') + '</span>';
        });
    }
    if (html) {
        metaEl.innerHTML = html;
        metaEl.classList.remove('hidden');
    } else {
        metaEl.classList.add('hidden');
    }
}

// --- Recents (localStorage metadata, IndexedDB uploaded files) ---
// Each entry: { name, source: 'instance' | 'upload', fileName? }
// Legacy localStorage file contents remain readable for existing recent entries.
const RECENTS_KEY = 'mipviz_recents';
const MAX_RECENTS = 12;
const sessionUploadCache = new Map();
let uploadCacheDbPromise = null;

function uploadCacheDb() {
    if (!uploadCacheDbPromise) {
        uploadCacheDbPromise = new Promise(function(resolve, reject) {
            const request = indexedDB.open('mipviz_uploads', 1);
            request.onupgradeneeded = function() { request.result.createObjectStore('files'); };
            request.onsuccess = function() { resolve(request.result); };
            request.onerror = function() { reject(request.error); };
        }).catch(function(err) {
            uploadCacheDbPromise = null;
            throw err;
        });
    }
    return uploadCacheDbPromise;
}

async function uploadedFileStore(mode, operation) {
    const db = await uploadCacheDb();
    return new Promise(function(resolve, reject) {
        const transaction = db.transaction('files', mode);
        const request = operation(transaction.objectStore('files'));
        transaction.oncomplete = function() { resolve(request.result); };
        transaction.onerror = function() { reject(transaction.error); };
        transaction.onabort = function() { reject(transaction.error); };
    });
}

function deleteCachedUpload(fileName) {
    sessionUploadCache.delete(fileName);
    try { localStorage.removeItem('mipviz_file:' + fileName); } catch (_) {}
    uploadedFileStore('readwrite', function(store) { return store.delete(fileName); }).catch(function() {});
}

function getRecents() {
    try {
        var raw = JSON.parse(localStorage.getItem(RECENTS_KEY)) || [];
        // Migrate old string entries
        return raw.map(r => typeof r === 'string' ? { name: r, source: 'instance' } : r);
    } catch { return []; }
}

function addRecent(name, source, fileName) {
    source = source || 'instance';
    var recents = getRecents().filter(r => r.name !== name);
    var entry = { name: name, source: source };
    if (fileName) entry.fileName = fileName;
    recents.unshift(entry);
    if (recents.length > MAX_RECENTS) {
        // Clean up cached files for evicted entries
        var evicted = recents.slice(MAX_RECENTS);
        evicted.forEach(function (r) {
            if (r.source === 'upload' && r.fileName) {
                deleteCachedUpload(r.fileName);
            }
        });
        recents.length = MAX_RECENTS;
    }
    try { localStorage.setItem(RECENTS_KEY, JSON.stringify(recents)); } catch (_) {}
    renderRecents();
}

async function cacheUploadedFile(file) {
    // Keep reopening available during this session even if persistent storage is denied/full.
    sessionUploadCache.set(file.name, file);
    try {
        await uploadedFileStore('readwrite', function(store) { return store.put(file, file.name); });
        try { localStorage.removeItem('mipviz_file:' + file.name); } catch (_) {}
        return true;
    } catch (_) {
        // Avoid reopening an older file with this name after a failed overwrite.
        try { localStorage.removeItem('mipviz_file:' + file.name); } catch (_) {}
        try {
            await uploadedFileStore('readwrite', function(store) { return store.delete(file.name); });
        } catch (_) {}
        return false;
    }
}

async function getCachedUpload(fileName) {
    if (sessionUploadCache.has(fileName)) return sessionUploadCache.get(fileName);
    try {
        const blob = await uploadedFileStore('readonly', function(store) { return store.get(fileName); });
        if (blob) return new File([blob], fileName, { type: blob.type });
    } catch (_) {}
    // Migrate uploads saved by earlier versions when they are reopened.
    try {
        const text = localStorage.getItem('mipviz_file:' + fileName);
        if (text !== null) return new File([text], fileName, { type: 'text/plain' });
    } catch (_) {}
    return null;
}

function removeRecent(name) {
    var recents = getRecents();
    var removed = recents.find(r => r.name === name);
    recents = recents.filter(r => r.name !== name);
    if (removed && removed.source === 'upload' && removed.fileName) {
        deleteCachedUpload(removed.fileName);
    }
    try { localStorage.setItem(RECENTS_KEY, JSON.stringify(recents)); } catch (_) {}
    renderRecents();
}

async function loadRecentUpload(entry) {
    const file = await getCachedUpload(entry.fileName);
    if (!file) {
        showToast('This uploaded file is no longer stored in this browser. Upload it again to reopen it.', 5000);
        return;
    }
    await uploadFile(file);
}

function renderRecents() {
    var recents = getRecents();
    var container = document.getElementById('recents');
    var list = document.getElementById('recents-list');
    if (!container || !list) return;
    if (recents.length === 0) { container.classList.add('hidden'); return; }
    container.classList.remove('hidden');
    list.innerHTML = recents.map(function (r) {
        var icon = r.source === 'upload' ? '\u2191 ' : ''; // ↑ for uploads
        if (r.source === 'upload') {
            return '<a class="recent-item recent-upload" href="#" data-name="' + r.name.replace(/"/g, '&quot;') + '">' +
                '<span class="recent-name">' + icon + r.name + '</span>' +
                '<span class="recent-remove" data-name="' + r.name.replace(/"/g, '&quot;') + '" title="Remove">&times;</span>' +
            '</a>';
        }
        return '<a class="recent-item" href="#instance=' + encodeURIComponent(r.name) + '">' +
            '<span class="recent-name">' + r.name + '</span>' +
            '<span class="recent-remove" data-name="' + r.name.replace(/"/g, '&quot;') + '" title="Remove">&times;</span>' +
        '</a>';
    }).join('');
    list.querySelectorAll('.recent-remove').forEach(btn => {
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            removeRecent(this.getAttribute('data-name'));
        });
    });
    list.querySelectorAll('.recent-upload').forEach(a => {
        a.addEventListener('click', function (e) {
            e.preventDefault();
            var name = this.getAttribute('data-name');
            var entry = getRecents().find(r => r.name === name);
            if (entry) loadRecentUpload(entry);
        });
    });
}

renderRecents();

// --- Solve MIP with modal log ---
let solveWorker = null;
let mipSolution = null;
let mipSolutionFile = null;

function doSolveMip() {
    var solver = currentSolver;
    const solveFile = currentUploadFile;
    if (!currentUploadFile) { showToast('No model file loaded'); return; }

    const modal = document.getElementById('solve-modal');
    const log = document.getElementById('solve-log');
    const title = document.getElementById('solve-modal-title');
    const footer = document.getElementById('solve-modal-footer');
    const statusEl = document.getElementById('solve-modal-status');
    const applyBtn = document.getElementById('solve-modal-apply');

    log.textContent = '';
    title.textContent = 'Solving ' + (modelData ? modelData.name : 'MIP') + '...';
    footer.classList.add('hidden');
    document.getElementById('solve-modal-tabs').classList.add('hidden');
    document.getElementById('solve-stats-body').classList.add('hidden');
    log.classList.remove('hidden');
    // Reset tab state
    document.querySelectorAll('.solve-tab').forEach(function(t) { t.classList.toggle('active', t.dataset.tab === 'log'); });
    modal.classList.remove('hidden');
    mipSolution = null;
    mipSolutionFile = solveFile;
    applyBtn.disabled = true;
    applyBtn.textContent = isPresolved ? 'Apply solution to original model' : 'Apply solution';

    // Terminate previous worker if any
    if (solveWorker) solveWorker.terminate();

    solveWorker = new Worker('./solve-worker.js?v=5');

    solveWorker.onmessage = function(e) {
        const msg = e.data;
        if (msg.type === 'ready') {
            // Worker loaded, send the file
            var params = loadSolverParams(solver);
            solveFile.arrayBuffer().then(function(buffer) {
                // Decompress if needed
                if (solveFile.name.toLowerCase().endsWith('.gz')) {
                    const ds = new DecompressionStream('gzip');
                    new Response(new Blob([buffer]).stream().pipeThrough(ds)).arrayBuffer().then(function(decompressed) {
                        solveWorker.postMessage({ type: 'solve', fileBytes: decompressed, fileName: solveFile.name, solver: solver, params: params });
                    });
                } else {
                    solveWorker.postMessage({ type: 'solve', fileBytes: buffer, fileName: solveFile.name, solver: solver, params: params });
                }
            });
        } else if (msg.type === 'log') {
            log.textContent += msg.line + '\n';
            log.scrollTop = log.scrollHeight;
        } else if (msg.type === 'done') {
            mipSolution = msg.result;
            applyBtn.disabled = mipSolution.has_solution !== true;
            title.textContent = 'Solve Complete';
            footer.classList.remove('hidden');
            var obj = mipSolution.objective_value != null ? formatNum(mipSolution.objective_value) : '?';
            statusEl.textContent = mipSolution.status + ' — obj: ' + obj;
            // Show tabs if SCIP statistics available
            var tabs = document.getElementById('solve-modal-tabs');
            var statsBody = document.getElementById('solve-stats-body');
            if (mipSolution.stats) {
                statsBody.textContent = mipSolution.stats;
                tabs.classList.remove('hidden');
            } else {
                tabs.classList.add('hidden');
            }
            solveWorker.terminate();
            solveWorker = null;
        } else if (msg.type === 'error') {
            log.textContent += '\nError: ' + msg.message + '\n';
            title.textContent = 'Solve Failed';
            applyBtn.disabled = true;
            solveWorker.terminate();
            solveWorker = null;
        }
    };
}

solveMipBtn.addEventListener('click', () => doSolveMip());

document.querySelectorAll('.solve-tab').forEach(function(btn) {
    btn.addEventListener('click', function() {
        document.querySelectorAll('.solve-tab').forEach(function(t) { t.classList.remove('active'); });
        btn.classList.add('active');
        var showLog = btn.dataset.tab === 'log';
        document.getElementById('solve-log').classList.toggle('hidden', !showLog);
        document.getElementById('solve-stats-body').classList.toggle('hidden', showLog);
    });
});

document.getElementById('solve-modal-close').addEventListener('click', function() {
    document.getElementById('solve-modal').classList.add('hidden');
    if (solveWorker) { solveWorker.terminate(); solveWorker = null; }
});

// Solver column order can differ from the parser's order (especially across solvers).
function mapMipSolution(result, model) {
    if (!result || result.has_solution !== true || !Array.isArray(result.col_values) ||
        !Array.isArray(result.col_names) || result.col_names.length !== result.col_values.length) {
        throw new Error('No feasible solution is available');
    }
    const values = new Map();
    result.col_names.forEach(function(name, i) {
        if (values.has(name) || !Number.isFinite(result.col_values[i])) {
            throw new Error('Invalid or ambiguous solution variables');
        }
        values.set(name, result.col_values[i]);
    });
    const names = new Set(model.variables.map(function(v) { return v.name; }));
    if (names.size !== model.variables.length || names.size !== values.size) {
        throw new Error('Solution does not match the loaded model');
    }
    const colValues = model.variables.map(function(v) {
        if (!values.has(v.name)) throw new Error('Solution is missing variable ' + v.name);
        return values.get(v.name);
    });
    return Object.assign({}, result, { col_values: colValues });
}

document.getElementById('solve-modal-apply').addEventListener('click', function() {
    if (mipSolutionFile !== currentUploadFile) {
        showToast('This solution belongs to a different model');
        return;
    }
    let solution;
    try {
        solution = mapMipSolution(mipSolution, isPresolved ? originalModelData : modelData);
    } catch (err) {
        showToast(err.message);
        return;
    }
    if (isPresolved) {
        // MIP solves use the original file. Display that same model before applying values.
        modelData = originalModelData;
        originalModelData = null;
        isPresolved = false;
        resetPlaygroundState();
        resetConstraintFilters();
        presolveBtn.textContent = 'Presolve';
        presolveBtn.classList.remove('active');
        showResults();
    }
    lpSolution = solution;
    document.getElementById('solve-modal').classList.add('hidden');
    solveLpBtn.textContent = 'Hide MIP (obj: ' + formatNum(solution.objective_value) + ')';
    solveLpBtn.classList.add('active');
    refreshLpDependentViews();
    if (typeof renderAggPanel === 'function') renderAggPanel();
});

// --- Solve visible constraints ---
document.getElementById('solve-visible-btn').addEventListener('click', async function() {
    if (!currentUploadFile || !modelData) return;
    var btn = this;

    // Get visible constraint indices (respecting type/var/component filters)
    var allIndices = filteredConIndices
        ? filteredConIndices.slice()
        : Array.from({ length: modelData.constraints.length }, function(_, i) { return i; });

    // Apply the active filter expression
    buildConditions();
    var visible = allIndices.filter(function(i) {
        return constraintMatchesActiveFilters(modelData.constraints[i], i);
    });

    if (visible.length === 0) { showToast('No visible constraints'); return; }

    btn.textContent = 'Solving (' + visible.length + ')…';
    btn.disabled = true;
    try {
        var result = await API.solveConstraintSubset(currentUploadFile, visible, true, loadSolverParams('highs'));
        if (typeof resetTableau === 'function') resetTableau();
        lpSolution = {...result, is_lp: true};
        solveLpBtn.textContent = 'Hide LP (obj: ' + formatNum(result.objective_value) + ', ' + visible.length + ' cons)';
        solveLpBtn.classList.add('active');
        refreshLpDependentViews();
    } catch (err) {
        showToast('Solve error: ' + err.message);
    } finally {
        btn.textContent = 'Solve visible LP';
        btn.disabled = false;
    }
});

solveLpBtn.addEventListener('click', async () => {
    if (!currentUploadFile) {
        alert('No model file loaded');
        return;
    }
    if (lpSolution) {
        // Toggle off
        lpSolution = null;
        solveLpBtn.textContent = 'Solve LP';
        solveLpBtn.classList.remove('active');
        refreshLpDependentViews();
        if (typeof renderAggPanel === 'function') renderAggPanel();
        return;
    }
    solveLpBtn.textContent = 'Solving…';
    solveLpBtn.disabled = true;
    try {
        const result = await API.solveRootLp(currentUploadFile, isPresolved, currentSolver, loadSolverParams('highs'));
        if (typeof resetTableau === 'function') resetTableau();
        lpSolution = {...result, is_lp: true};
        solveLpBtn.textContent = 'Hide LP (obj: ' + formatNum(lpSolution.objective_value) + ')';
        solveLpBtn.classList.add('active');
        refreshLpDependentViews();
        if (typeof renderAggPanel === 'function') renderAggPanel();
    } catch (err) {
        showToast('LP solve error: ' + err.message);
        solveLpBtn.textContent = 'Solve LP';
    } finally {
        solveLpBtn.disabled = false;
    }
});

async function doPresolve() {
    var solver = currentSolver;

    if (isPresolved) {
        modelData = originalModelData;
        originalModelData = null;
        isPresolved = false;
        presolveBtn.textContent = 'Presolve';
        presolveBtn.classList.remove('active');
        showResults();
        // Re-trigger with new solver
    }

    presolveBtn.textContent = 'Presolving…';
    presolveBtn.disabled = true;

    try {
        if (!currentUploadFile) {
            throw new Error('No model loaded');
        }
        const file = currentUploadFile;
        const result = await API.presolveModel(file, solver);
        if (file !== currentUploadFile) return;
        if (result.presolve && modelData._objectiveLink) separateObjective(result, file.name);

        originalModelData = modelData;
        modelData = result;
        isPresolved = true;
        // Variable indices just shifted under us — playground state and
        // constraint filters would reference stale indices/names otherwise.
        resetPlaygroundState();
        resetConstraintFilters();
        presolveBtn.textContent = 'Original';
        presolveBtn.classList.add('active');
        await showResults();
        if (result.presolve) return;
        fetchCliquesImplications(solver);
        if (solver === 'scip') {
            fetchSymmetry();
        } else {
            symmetryPanel.classList.add('hidden');
        }
    } catch (err) {
        showToast(err.message.startsWith('SCIP presolve:') ? err.message : 'Presolve error: ' + err.message);
        presolveBtn.textContent = 'Presolve';
    } finally {
        presolveBtn.disabled = false;
    }
}

presolveBtn.addEventListener('click', () => {
    if (isPresolved) {
        modelData = originalModelData;
        originalModelData = null;
        isPresolved = false;
        resetPlaygroundState();
        resetConstraintFilters();
        presolveBtn.textContent = 'Presolve';
        presolveBtn.classList.remove('active');
        symmetryPanel.classList.add('hidden');
        showResults();
        return;
    }
    doPresolve();
});

// --- Solver picker ---
document.querySelectorAll('.solver-option').forEach(btn => {
    btn.addEventListener('click', () => {
        currentSolver = btn.dataset.solver;
        document.querySelectorAll('.solver-option').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        updateSolverSettingsIndicator();
        updateRootCutsBtn();
    });
});

// --- Solver parameters (gear popover) ---
// Plain-text lines: "key = value" or "key value"; "#" starts a comment.
// Persisted in localStorage per solver.
function solverParamsKey(solver) { return 'mipviz:solver-params:' + solver; }

function loadSolverParams(solver) {
    try { return localStorage.getItem(solverParamsKey(solver)) || ''; }
    catch (_) { return ''; }
}

function saveSolverParams(solver, text) {
    try {
        if (text && text.trim()) localStorage.setItem(solverParamsKey(solver), text);
        else localStorage.removeItem(solverParamsKey(solver));
        return true;
    } catch (_) { return false; }
}

// LP relaxations always run in HiGHS. Only the MIP and root cut engines
// follow the solver picker for their parameter syntax.
function getActiveSolverParams() {
    return loadSolverParams(currentSolver);
}

function hasSolverParams(solver) {
    var txt = loadSolverParams(solver);
    if (!txt) return false;
    return txt.split('\n').some(function(line) {
        var s = line.trim();
        return s && s[0] !== '#';
    });
}

function updateSolverSettingsIndicator() {
    var btn = document.getElementById('solver-settings-btn');
    if (!btn) return;
    btn.classList.toggle('has-params', hasSolverParams(currentSolver));
    btn.title = 'Solver parameters (' + currentSolver.toUpperCase() + ')';
}

(function initSolverSettingsPopover() {
    var btn = document.getElementById('solver-settings-btn');
    var pop = document.getElementById('solver-settings-popover');
    var text = document.getElementById('solver-settings-text');
    var title = document.getElementById('solver-settings-title');
    var hint = document.getElementById('solver-settings-hint');
    var saveBtn = document.getElementById('solver-settings-save');
    var clearBtn = document.getElementById('solver-settings-clear');
    var closeBtn = document.getElementById('solver-settings-close');
    if (!btn || !pop) return;

    var PLACEHOLDERS = {
        scip: '# one per line\n# e.g. limits/time = 10\n#      presolve/maxrounds = 0',
        highs: '# one per line\n# e.g. time_limit = 10\n#      presolve = off\n#      mip_rel_gap = 1e-4'
    };
    var DOCS_URLS = {
        scip: 'https://www.scipopt.org/doc/html/PARAMETERS.php',
        highs: 'https://ergo-code.github.io/HiGHS/dev/options/definitions/'
    };
    var docsLink = document.getElementById('solver-settings-docs');

    function open() {
        if (currentSolver === 'scip') {
            openScipParameters();
            return;
        }
        title.textContent = 'Parameters — ' + currentSolver.toUpperCase();
        text.value = loadSolverParams(currentSolver);
        text.placeholder = PLACEHOLDERS[currentSolver] || '';
        if (docsLink) docsLink.href = DOCS_URLS[currentSolver] || '#';
        hint.textContent = '';
        hint.classList.remove('error');
        pop.classList.remove('hidden');
        setTimeout(function() { text.focus(); }, 0);
    }
    function close() { pop.classList.add('hidden'); }

    btn.addEventListener('click', function(e) {
        e.stopPropagation();
        if (pop.classList.contains('hidden')) open(); else close();
    });
    closeBtn.addEventListener('click', close);
    saveBtn.addEventListener('click', function() {
        saveSolverParams(currentSolver, text.value);
        hint.textContent = 'Saved.';
        hint.classList.remove('error');
        updateSolverSettingsIndicator();
    });
    clearBtn.addEventListener('click', function() {
        text.value = '';
        saveSolverParams(currentSolver, '');
        hint.textContent = 'Cleared.';
        hint.classList.remove('error');
        updateSolverSettingsIndicator();
    });
    document.addEventListener('click', function(e) {
        if (pop.classList.contains('hidden')) return;
        if (pop.contains(e.target) || btn.contains(e.target)) return;
        close();
    });
    document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape' && !pop.classList.contains('hidden')) close();
    });

    updateSolverSettingsIndicator();
})();

// --- Cliques & Implications ---
let cliquesImplicationsData = null;

// Keep complete relations: filtering must never turn an equation clique into a partial sum.
function filterCliquesImplications(data) {
    buildConditions();
    const scopes = new Map();
    Object.values(conditionsById).forEach(function(c) {
        if (!['type', 'conname', 'nz'].includes(c.kind)) return;
        const vars = new Set();
        modelData.constraints.forEach(function(row, i) {
            if (c.matches(row, i)) row.terms.forEach(function(t) { if (t.coeff !== 0) vars.add(t.var_index); });
        });
        scopes.set(c.id, vars);
    });
    function matches(c, relation) {
        if (scopes.has(c.id)) return relation.terms.some(function(t) { return scopes.get(c.id).has(t.var_index); });
        if (c.kind === 'component') return relation.terms.some(function(t) { return activeComponentFilter.colSet.has(t.var_index); });
        return c.matches(relation);
    }
    function keep(indices) {
        const relation = { terms: indices.filter(function(i) { return i != null; }).map(function(i) { return {var_index: i, coeff: 1}; }) };
        if (activeVarNameFilter && !relation.terms.some(function(t) {
            const v = modelData.variables[t.var_index];
            return v && v.name.toLowerCase().includes(activeVarNameFilter.toLowerCase());
        })) return false;
        return constraintMatchesActiveFilters(relation, null, matches);
    }
    const cliques = data.cliques.filter(function(c) { return keep(c.members.map(function(m) { return m.var_index; })); });
    const implications = data.implications.filter(function(imp) { return keep([imp.from_var_index, imp.to_var_index]); });
    return Object.assign({}, data, {cliques: cliques, implications: implications,
        num_cliques: cliques.length, num_implications: implications.length});
}

function refreshCliquesImplications() {
    if (!cliquesImplicationsData || cliquesPanel.classList.contains('hidden')) return;
    const openSections = new Set(Array.from(cliquesPanel.querySelectorAll('details[open]')).map(function(d) { return d.dataset.relation; }));
    renderCliquesImplications(filterCliquesImplications(cliquesImplicationsData));
    cliquesPanel.querySelectorAll('details').forEach(function(d) { d.open = openSections.has(d.dataset.relation); });
}


async function fetchCliquesImplications(solver) {
    const fetchedModel = modelData;
    cliquesImplicationsData = null;
    cliquesPanel.classList.remove('hidden');
    cliquesPanel.innerHTML = '<div class="cliques-header"><h3>Cliques &amp; Implications</h3></div>' +
        '<p class="cliques-loading">Loading from ' + escapeHtml(solver.toUpperCase()) + '…</p>';

    try {
        if (!currentUploadFile) throw new Error('No model loaded');
        var data = await API.getCliquesImplications(currentUploadFile, solver);
        if (modelData !== fetchedModel) return;
        cliquesImplicationsData = data;
        refreshCliquesImplications();
    } catch (err) {
        if (modelData !== fetchedModel) return;
        cliquesPanel.innerHTML = '<div class="cliques-header"><h3>Cliques &amp; Implications</h3>' +
            '<button class="cliques-close" onclick="cliquesPanel.classList.add(\'hidden\')">&times;</button></div>' +
            '<p class="cliques-error">Error: ' + escapeHtml(err.message) + '</p>';
    }
}

function cliqueVarTooltip(m) {
    if (!modelData || !modelData.variables || m.var_index == null) return escapeAttr(m.var_name);
    var v = modelData.variables[m.var_index];
    if (!v) return escapeAttr(m.var_name);
    var lo = v.lower === null || v.lower < -INF_THRESHOLD ? '-∞' : formatNum(v.lower);
    var hi = v.upper === null || v.upper > INF_THRESHOLD ? '∞' : formatNum(v.upper);
    return escapeAttr('x' + m.var_index + ' (' + v.name + ') ∈ [' + lo + ', ' + hi + '] · ' + v.type + ' · obj: ' + formatNum(v.obj));
}

function cliqueVarClass(m) {
    if (!modelData || !modelData.variables || m.var_index == null) return 'clique-var';
    var v = modelData.variables[m.var_index];
    if (!v) return 'clique-var';
    return 'var-' + v.type + varFracClass(m.var_index);
}

function implVarTooltip(varIndex, varName) {
    if (!modelData || !modelData.variables || varIndex == null) return escapeAttr(varName);
    var v = modelData.variables[varIndex];
    if (!v) return escapeAttr(varName);
    var lo = v.lower === null || v.lower < -INF_THRESHOLD ? '-∞' : formatNum(v.lower);
    var hi = v.upper === null || v.upper > INF_THRESHOLD ? '∞' : formatNum(v.upper);
    return escapeAttr('x' + varIndex + ' (' + v.name + ') ∈ [' + lo + ', ' + hi + '] · ' + v.type + ' · obj: ' + formatNum(v.obj));
}

function implVarClass(varIndex) {
    if (!modelData || !modelData.variables || varIndex == null) return 'impl-var';
    var v = modelData.variables[varIndex];
    if (!v) return 'impl-var';
    return 'var-' + v.type + varFracClass(varIndex);
}

function renderCliquesImplications(data) {
    var html = '<div class="cliques-header">' +
        '<h3>Cliques &amp; Implications <span class="cliques-solver-tag">' + escapeHtml(data.solver.toUpperCase()) + '</span></h3>' +
        '<button class="cliques-close" onclick="cliquesPanel.classList.add(\'hidden\')">&times;</button>' +
        '</div>';

    html += '<div class="cliques-summary">';
    html += '<div class="cliques-stat"><span class="cliques-stat-value">' + data.num_cliques + '</span><span class="cliques-stat-label">cliques</span></div>';
    html += '<div class="cliques-stat"><span class="cliques-stat-value">' + data.num_implications + '</span><span class="cliques-stat-label">implications</span></div>';
    if (data.cliques.length > 0) {
        var sizes = data.cliques.map(function(c) { return c.members.length; });
        var maxSize = Math.max.apply(null, sizes);
        var avgSize = (sizes.reduce(function(a, b) { return a + b; }, 0) / sizes.length).toFixed(1);
        var eqCount = data.cliques.filter(function(c) { return c.is_equation; }).length;
        html += '<div class="cliques-stat"><span class="cliques-stat-value">' + maxSize + '</span><span class="cliques-stat-label">max clique size</span></div>';
        html += '<div class="cliques-stat"><span class="cliques-stat-value">' + avgSize + '</span><span class="cliques-stat-label">avg clique size</span></div>';
        if (eqCount > 0) {
            html += '<div class="cliques-stat"><span class="cliques-stat-value">' + eqCount + '</span><span class="cliques-stat-label">equation cliques</span></div>';
        }
    }
    html += '</div>';

    // Clique size distribution
    if (data.cliques.length > 0) {
        var sizeDist = {};
        data.cliques.forEach(function(c) {
            var s = c.members.length;
            sizeDist[s] = (sizeDist[s] || 0) + 1;
        });
        var sizeKeys = Object.keys(sizeDist).map(Number).sort(function(a, b) { return a - b; });
        html += '<div class="cliques-distribution">';
        html += '<span class="cliques-dist-label">Size distribution:</span>';
        sizeKeys.forEach(function(s) {
            html += '<span class="cliques-dist-item"><span class="cliques-dist-size">' + s + '</span><span class="cliques-dist-count">' + sizeDist[s] + '</span></span>';
        });
        html += '</div>';
    }

    // Cliques list (collapsible)
    if (data.cliques.length > 0) {
        html += '<details class="cliques-detail-section" data-relation="cliques">';
        html += '<summary><h4>Cliques (' + data.cliques.length + ')</h4></summary>';
        html += '<div class="cliques-list">';
        for (var i = 0; i < data.cliques.length; i++) {
            var c = data.cliques[i];
            var tag = c.is_equation ? '<span class="clique-eq-tag">= 1</span>' : '<span class="clique-leq-tag">&le; 1</span>';
            html += '<div class="clique-item">';
            html += '<span class="clique-id">#' + c.id + '</span>';
            html += '<span class="clique-members">';
            c.members.forEach(function(m, j) {
                if (j > 0) html += ' <span class="op">+</span> ';
                var varTip = cliqueVarTooltip(m);
                var varClass = cliqueVarClass(m);
                var negated = !m.value;
                html += '<span class="' + varClass + ' var-hover' + (negated ? ' var-negated' : '') + '" data-var="' + m.var_index + '" data-tip="' + varTip + '"' + varTipLpAttr(m.var_index) + '>x' + m.var_index + '</span>';
            });
            html += '</span>' + tag + '</div>';
        }
        html += '</div></details>';
    }

    // Implications list (collapsible)
    if (data.implications.length > 0) {
        html += '<details class="cliques-detail-section" data-relation="implications">';
        html += '<summary><h4>Implications (' + data.implications.length + ')</h4></summary>';
        html += '<div class="implications-list">';
        for (var i = 0; i < data.implications.length; i++) {
            var imp = data.implications[i];
            var arrow = imp.bound_type === 'lower' ? '&ge;' : '&le;';
            var fromTip = implVarTooltip(imp.from_var_index, imp.from_var_name);
            var toTip = implVarTooltip(imp.to_var_index, imp.to_var_name);
            var fromClass = implVarClass(imp.from_var_index);
            var toClass = implVarClass(imp.to_var_index);
            var fromSpan = '<span class="' + fromClass + ' var-hover" data-var="' + imp.from_var_index + '" data-tip="' + fromTip + '"' + varTipLpAttr(imp.from_var_index) + '>x' + imp.from_var_index + '</span>';
            var toSpan = '<span class="' + toClass + ' var-hover" data-var="' + imp.to_var_index + '" data-tip="' + toTip + '"' + varTipLpAttr(imp.to_var_index) + '>x' + imp.to_var_index + '</span>';
            if (imp.kind === 'variable_bound') {
                // Unconditional linear relation: x_to <=/>= coef * x_from + constant
                var coef = imp.coefficient != null ? imp.coefficient : 1;
                var constant = imp.constant != null ? imp.constant : imp.bound_value;
                var tag = imp.bound_type === 'lower' ? 'VLB' : 'VUB';
                html += '<div class="implication-item implication-varbound">';
                html += '<span class="impl-kind-tag">' + tag + '</span>';
                html += toSpan;
                html += ' <span class="impl-to-bound">' + arrow + '</span>';
                html += ' <span class="impl-coef">' + (coef < 0 ? '&minus;' : '') + formatImplVal(Math.abs(coef)) + '</span> &middot; ';
                html += fromSpan;
                if (constant !== 0) {
                    html += ' <span class="impl-op">' + (constant < 0 ? '&minus;' : '+') + '</span>';
                    html += ' <span class="impl-to-bound">' + formatImplVal(Math.abs(constant)) + '</span>';
                }
                html += '</div>';
            } else {
                var fromVal = imp.from_value ? '1' : '0';
                html += '<div class="implication-item">';
                html += fromSpan;
                html += ' <span class="impl-from-val">= ' + fromVal + '</span>';
                html += ' <span class="impl-arrow">&rarr;</span> ';
                html += toSpan;
                html += ' <span class="impl-to-bound">' + arrow + ' ' + formatImplVal(imp.bound_value) + '</span>';
                html += '</div>';
            }
        }
        html += '</div></details>';
    }

    if (data.num_cliques === 0 && data.num_implications === 0) {
        html += '<p class="cliques-empty">' + (cliquesImplicationsData && (cliquesImplicationsData.cliques.length || cliquesImplicationsData.implications.length) ? 'No cliques or implications match the current filters.' : 'No cliques or implications found during presolve.') + '</p>';
    }

    cliquesPanel.innerHTML = html;
}

// --- Symmetry ---

async function fetchSymmetry() {
    symmetryPanel.classList.remove('hidden');
    symmetryPanel.innerHTML = '<div class="cliques-header"><h3>Symmetry</h3></div>' +
        '<p class="cliques-loading">Detecting symmetry with SCIP…</p>';

    try {
        if (!currentUploadFile) throw new Error('No model loaded');
        var data = await API.getSymmetry(currentUploadFile);
        renderSymmetry(data);
    } catch (err) {
        symmetryPanel.innerHTML = '<div class="cliques-header"><h3>Symmetry</h3>' +
            '<button class="cliques-close" onclick="symmetryPanel.classList.add(\'hidden\')">&times;</button></div>' +
            '<p class="cliques-error">Error: ' + escapeHtml(err.message) + '</p>';
    }
}

function renderSymmetry(data) {
    var html = '<div class="cliques-header">' +
        '<h3>Symmetry <span class="cliques-solver-tag">SCIP</span></h3>' +
        '<button class="cliques-close" onclick="symmetryPanel.classList.add(\'hidden\')">&times;</button>' +
        '</div>';

    if (data.num_generators === 0) {
        html += '<p class="cliques-empty">No symmetry detected.</p>';
        symmetryPanel.innerHTML = html;
        return;
    }

    html += '<div class="cliques-summary">';
    html += '<div class="cliques-stat"><span class="cliques-stat-value">' + data.num_generators + '</span><span class="cliques-stat-label">generators</span></div>';
    html += '<div class="cliques-stat"><span class="cliques-stat-value">' + data.num_permvars + '</span><span class="cliques-stat-label">affected vars</span></div>';
    html += '<div class="cliques-stat"><span class="cliques-stat-value">' + data.num_components + '</span><span class="cliques-stat-label">components</span></div>';

    var groupSize = data.log10_group_size;
    if (groupSize > 0) {
        var displaySize;
        if (groupSize <= 6) {
            displaySize = Math.round(Math.pow(10, groupSize)).toLocaleString();
        } else {
            displaySize = '10<sup>' + groupSize.toFixed(1) + '</sup>';
        }
        html += '<div class="cliques-stat"><span class="cliques-stat-value">' + displaySize + '</span><span class="cliques-stat-label">group size</span></div>';
    }

    if (data.bin_var_affected) {
        html += '<div class="cliques-stat"><span class="cliques-stat-value">yes</span><span class="cliques-stat-label">binary vars affected</span></div>';
    }
    html += '</div>';

    // Component details
    if (data.components.length > 0) {
        html += '<details class="cliques-detail-section">';
        html += '<summary><h4>Components (' + data.components.length + ')</h4></summary>';
        html += '<div class="cliques-list">';
        for (var i = 0; i < data.components.length; i++) {
            var comp = data.components[i];
            html += '<div class="clique-item">';
            html += '<span class="clique-id">#' + comp.id + '</span>';
            html += '<span class="cliques-stat-label" style="margin-right:8px">' + comp.var_indices.length + ' vars</span>';
            html += '<span class="clique-members">';
            var maxShow = 20;
            for (var j = 0; j < Math.min(comp.var_names.length, maxShow); j++) {
                if (j > 0) html += ', ';
                html += '<span class="var-binary var-hover" data-tip="' + escapeAttr(comp.var_names[j]) + '">' + escapeHtml(comp.var_names[j]) + '</span>';
            }
            if (comp.var_names.length > maxShow) {
                html += ' <span class="cliques-stat-label">… +' + (comp.var_names.length - maxShow) + ' more</span>';
            }
            html += '</span></div>';
        }
        html += '</div></details>';
    }

    symmetryPanel.innerHTML = html;
}

function formatImplVal(v) {
    if (Number.isInteger(v)) return v.toString();
    return v.toPrecision(6);
}

if (mathToggle) mathToggle.addEventListener('click', () => {
    if (!modelData) return;
    mathMode = !mathMode;
    mathToggle.textContent = mathMode ? 'Code' : 'LaTeX';
    if (typeof clearAggregation === 'function') clearAggregation();
    renderObjective();
    renderVariablesInit();
    renderConstraintsInit();
});

// Drag and drop
dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
});

dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over');
});

dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file) uploadFile(file);
});

dropZone.addEventListener('click', (e) => {
    // Avoid double-triggering when clicking the file input/label directly
    if (e.target === fileInput || e.target.closest('.file-label')) return;
    fileInput.click();
});

fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) uploadFile(file);
});

async function loadInstanceFromUrl(name) {
    const url = MIPVIZ_INSTANCES_LFS + 'instances/' + encodeURIComponent(name) + '.mps.gz';
    showLoadingSkeleton();
    modelNameEl.textContent = name;
    // Start metadata fetch in parallel (non-blocking)
    var metaReady = fetchInstanceMeta();

    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error('Instance not found: ' + name);
        const blob = await response.blob();
        const file = new File([blob], name + '.mps.gz', { type: 'application/gzip' });
        currentUploadFile = file;
        currentInstanceName = name;
        modelData = await API.parseModel(file);
        originalModelData = null;
        isPresolved = false;
        resetPlaygroundState();
        resetConstraintFilters();
        presolveBtn.textContent = 'Presolve';
        presolveBtn.classList.remove('active');
        downloadBtn.href = url;
        downloadBtn.setAttribute('download', name + '.mps.gz');
        downloadBtn.textContent = 'Download .mps.gz';
        downloadBtn.classList.remove('hidden');
        var matrixBtn = document.getElementById('matrix-btn');
        if (matrixBtn) {
            matrixBtn.href = './matrix.html#' + encodeURIComponent(name);
            matrixBtn.classList.remove('hidden');
        }
        var conflictBtn = document.getElementById('conflict-btn');
        if (conflictBtn) {
            conflictBtn.href = './conflict.html?solver=' + encodeURIComponent(currentSolver) + '#' + encodeURIComponent(name);
            conflictBtn.classList.remove('hidden');
        }
        var benchmarkBtn = document.getElementById('benchmark-btn');
        if (benchmarkBtn) {
            benchmarkBtn.classList.add('hidden');
            var instKey = name + '.mps.gz';
            Promise.resolve(loadBenchmarkIndex()).then(function(set) {
                if (set.has(instKey)) {
                    benchmarkBtn.href = './benchmark-instance.html?instance=' + encodeURIComponent(instKey);
                    benchmarkBtn.classList.remove('hidden');
                }
            });
        }
        document.title = name + ' — mipviz';
        history.replaceState(null, '', '#instance=' + encodeURIComponent(name));
        addRecent(name);
        await showResults();
        // Render tags/collections + about card (MIPLIB info + notes tabs)
        metaReady.then(function() {
            renderInstanceMeta(name);
            renderInstanceAbout(name);
        }).catch(function() {});
    } catch (err) {
        setStatus('Error: ' + err.message, 'error');
        uploadSection.classList.remove('hidden');
        heroSection.classList.remove('hidden');
    }
}

if (newUploadBtn) newUploadBtn.addEventListener('click', () => {
    resultsSection.classList.add('hidden');
    uploadSection.classList.remove('hidden'); heroSection.classList.remove('hidden');
    uploadStatus.classList.add('hidden');
    fileInput.value = '';
    history.pushState(null, '', '/');
    document.title = 'mipviz';
});

showMoreBtn.addEventListener('click', renderMoreConstraints);

// Name filter for constraints
var conNameFilterInput = document.getElementById('con-name-filter');
var conNameDebounce = null;
conNameFilterInput.addEventListener('input', function() {
    clearTimeout(conNameDebounce);
    conNameDebounce = setTimeout(function() {
        activeConNameFilter = conNameFilterInput.value.trim();
        renderConstraintsInit();
        updateFilterPill();
    }, 500);
});

// Nonzeros filter for constraints
var conNzFilterInput = document.getElementById('con-nz-filter');
var conNzOpInput = document.getElementById('con-nz-op');
var conNzDebounce = null;
if (conNzFilterInput) {
    conNzFilterInput.addEventListener('input', function() {
        clearTimeout(conNzDebounce);
        conNzDebounce = setTimeout(function() {
            var raw = conNzFilterInput.value.trim();
            if (raw === '') {
                activeNzFilterValue = null;
            } else {
                var n = parseInt(raw, 10);
                activeNzFilterValue = (isNaN(n) || n < 0) ? null : n;
            }
            renderConstraintsInit();
            updateFilterPill();
        }, 300);
    });
}
if (conNzOpInput) {
    conNzOpInput.addEventListener('change', function() {
        activeNzFilterOp = conNzOpInput.value;
        renderConstraintsInit();
        updateFilterPill();
    });
}

// Name filter for variables
var varNameFilterInput = document.getElementById('var-name-filter');
var varNameDebounce = null;
varNameFilterInput.addEventListener('input', function() {
    clearTimeout(varNameDebounce);
    varNameDebounce = setTimeout(function() {
        activeVarNameFilter = varNameFilterInput.value.trim();
        renderVariablesInit();
        refreshCliquesImplications();
    }, 500);
});

async function uploadFile(file, { external = false } = {}) {
    setStatus('Parsing ' + file.name + '…', 'loading');

    try {
        const source = await modelImport.unpack(file, external);
        const parseFile = /\.qs$/i.test(source.name) ? await qsToLp(source) : source;
        modelData = await API.parseModel(parseFile);
        modelData._qs = /\.qs$/i.test(source.name);
        separateObjective(modelData, parseFile.name);
        currentUploadFile = parseFile;
        currentInstanceName = null;
        originalModelData = null;
        isPresolved = false;
        resetPlaygroundState();
        resetConstraintFilters();
        presolveBtn.textContent = 'Presolve';
        presolveBtn.classList.remove('active');
        downloadBtn.href = URL.createObjectURL(file);
        downloadBtn.setAttribute('download', file.name);
        downloadBtn.textContent = 'Download ' + (file.name.match(/\.(mps|lp|nl|qs)(\.(gz|xz))?$/i)?.[0] || 'model');
        downloadBtn.classList.remove('hidden');
        var benchmarkBtn2 = document.getElementById('benchmark-btn');
        if (benchmarkBtn2) benchmarkBtn2.classList.add('hidden');
        // Cache the decompressed file for recents
        const cached = external || await cacheUploadedFile(source);
        if (!external) addRecent(modelData.name, 'upload', source.name);
        history.replaceState(null, '', location.pathname + location.search);
        document.title = modelData.name + ' — mipviz';
        ['matrix-btn', 'conflict-btn'].forEach(function(id) {
            const button = document.getElementById(id);
            if (button) button.classList.add('hidden');
        });
        await showResults();
        if (!cached) showToast('Saved for this session only. Browser storage could not save this upload.', 5000);
    } catch (err) {
        if (external) throw err;
        setStatus('Error: ' + err.message, 'error');
    }
}

function setStatus(msg, type) {
    uploadStatus.textContent = msg;
    uploadStatus.className = 'upload-status ' + (type || '');
    uploadStatus.classList.remove('hidden');
}

function showLoadingSkeleton() {
    uploadSection.classList.add('hidden');
    heroSection.classList.add('hidden');
    resultsSection.classList.remove('hidden');
    modelNameEl.textContent = '';
    statsGrid.innerHTML = Array(6).fill(
        '<div class="stat-card skeleton"><span class="stat-value">&nbsp;</span><span class="stat-label">&nbsp;</span></div>'
    ).join('');
}

function scipOnlyModel() {
    return Boolean(modelData?._scipOnly);
}

function showResults() {
    modelData._scipOnly = !!modelData.presolve || /\.nl(\.gz)?$/i.test(currentUploadFile?.name)
        || !!modelData._objectiveLink || modelData.constraints.some(c => c.expression);
    const scipOnly = scipOnlyModel();
    resultsSection.classList.toggle('scip-only', scipOnly);
    mathToggle.classList.toggle('hidden', !scipOnly);
    if (!scipOnly) {
        mathMode = false;
        mathToggle.textContent = 'LaTeX';
    }
    if (scipOnly && currentSolver !== 'scip') document.querySelector('[data-solver="scip"]').click();
    solveMipBtn.textContent = scipOnly ? 'Solve with SCIP' : 'Solve MIP';
    const link = modelData._objectiveLink;
    const details = document.getElementById('objective-formulation');
    details.open = false;
    details.hidden = !link;
    if (link || modelData._qs) document.getElementById('objective').closest('details').open = true;
    updatePresolvedDownload();
    renderPresolveSummary();
    cliquesImplicationsData = null;
    uploadSection.classList.add('hidden'); heroSection.classList.add('hidden');
    uploadStatus.classList.add('hidden');
    resultsSection.classList.remove('hidden');

    resetConstraintFilters();
    lpSolution = null;
    if (typeof updateTableauVisibility === 'function') updateTableauVisibility();
    updateFractionalFilter();
    solveLpBtn.textContent = 'Solve LP';
    solveLpBtn.classList.remove('active');
    cliquesPanel.classList.add('hidden');
    symmetryPanel.classList.add('hidden');
    var metaEl = document.getElementById('instance-meta');
    if (metaEl) metaEl.classList.add('hidden');
    var aboutCard = document.getElementById('instance-about');
    if (aboutCard) { aboutCard.classList.add('hidden'); aboutCard.removeAttribute('open'); }
    if (typeof resetLagrangianPanel === 'function') resetLagrangianPanel();

    document.getElementById('loading-details').classList.add('hidden');

    // Phase 1: instant — name, stats (no iteration needed)
    modelNameEl.textContent = modelData.name;
    const existingTime = document.querySelector('.parse-time');
    if (existingTime) existingTime.remove();
    if (modelData.parse_time_ms != null) {
        const timeEl = document.createElement('span');
        timeEl.className = 'parse-time';
        const ms = modelData.parse_time_ms;
        timeEl.textContent = ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
        modelNameEl.after(timeEl);
    }
    renderStats(modelData.stats);

    // Phase 2: deferred — heavier work, yields to let the browser paint
    // Returns a promise that resolves when all rendering is done
    return new Promise(function(resolve) {
        requestAnimationFrame(function() {
            classifyConstraints();
            renderStats(modelData.stats); // re-render with constraint type tags
            renderRanges();
            requestAnimationFrame(function() {
                renderSparsityPlot();
                requestAnimationFrame(function() {
                    renderObjective();
                    renderVariablesInit();
                    renderConstraintsInit();
                    resolve();
                });
            });
        });
    });
}

// Conservative, one-pass inference from declared integer variables only.
// Combine repeated columns before looking for the sole continuous variable.
function findImpliedIntegerVariables(constraints) {
    const implied = new Set();
    for (const c of constraints) {
        if (c.expression || c.native) continue;
        if (!Number.isFinite(c.lower) || c.lower !== c.upper || Math.abs(c.lower) >= INF_THRESHOLD) continue;
        const columns = new Map();
        for (const t of c.terms) {
            const prev = columns.get(t.var_index);
            columns.set(t.var_index, { var_type: t.var_type, coeff: (prev ? prev.coeff : 0) + t.coeff });
        }
        const terms = Array.from(columns.entries()).filter(([, t]) => t.coeff !== 0);
        const continuous = terms.filter(([, t]) => t.var_type === 'continuous');
        if (continuous.length !== 1) continue;
        const [index, candidate] = continuous[0];
        const a = candidate.coeff;
        if (!Number.isFinite(a) || !Number.isSafeInteger(c.lower / a)) continue;
        if (terms.every(([i, t]) => i === index ||
            ((t.var_type === 'binary' || t.var_type === 'integer') && Number.isSafeInteger(t.coeff / a)))) {
            implied.add(index);
        }
    }
    return implied;
}

function isImpliedIntegerVariable(index) {
    return !!(modelData && modelData._impliedIntegerVars && modelData._impliedIntegerVars.has(index));
}

function variableTypeTooltip(type, index) {
    return type === 'continuous' && isImpliedIntegerVariable(index)
        ? 'continuous · implied integer (from an equality)' : type;
}

function termVariableClass(t) {
    return 'var-' + t.var_type + (t.var_type === 'continuous' && isImpliedIntegerVariable(t.var_index) ? ' var-implied-integer' : '');
}

function classifyConstraint(c, impliedIntegerVars = new Set()) {
    const tags = c.expression ? ['nonlinear'] : [];
    if (c.native) tags.push(c.native.handler);
    if (c.expression && c.lower !== null && c.lower === c.upper) tags.push('equality');
    const n = c.terms.length;
    if (n === 0) return tags.length ? tags : ['empty'];

    // Variable composition
    const hasCont = c.terms.some(t => t.var_type === 'continuous');
    const hasBin = c.terms.some(t => t.var_type === 'binary');
    const hasInt = c.terms.some(t => t.var_type === 'integer');
    const allCont = c.terms.every(t => t.var_type === 'continuous');
    const allBinary = c.terms.every(t => t.var_type === 'binary');

    if (allCont) tags.push('continuous');
    else if (allBinary) tags.push('pure binary');
    else if (hasInt) tags.push('mixed integer');
    else if (hasBin && hasCont) tags.push('mixed binary');

    // Binary variables are integer-valued too; keep this marker independent
    // of the more specific variable-composition and structure tags.
    if (c.terms.every(t => t.var_type === 'binary' || t.var_type === 'integer' || impliedIntegerVars.has(t.var_index))) {
        tags.push('all integer');
    }
    if (c.terms.some(t => t.var_type === 'continuous' && impliedIntegerVars.has(t.var_index))) {
        tags.push('implied integer');
    }

    if (c.expression || c.native) return tags;

    // big-M: at least one binary term with |coeff| >= BIGM_RATIO * max |coeff| of non-binary terms
    if (hasBin && (hasCont || hasInt)) {
        const BIGM_RATIO = 100;
        let maxBin = 0;
        let maxOther = 0;
        for (const t of c.terms) {
            const a = Math.abs(t.coeff);
            if (t.var_type === 'binary') { if (a > maxBin) maxBin = a; }
            else if (a > maxOther) maxOther = a;
        }
        if (maxOther > 0 && maxBin >= BIGM_RATIO * maxOther) tags.push('big-M');
    }

    const lowInf = c.lower === null || c.lower < -INF_THRESHOLD;
    const upInf = c.upper === null || c.upper > INF_THRESHOLD;
    const isEq = !lowInf && !upInf && Math.abs(c.lower - c.upper) < 1e-10;
    const isLeq = lowInf && !upInf;
    const isGeq = !lowInf && upInf;

    const allCoeffOne = c.terms.every(t => Math.abs(t.coeff - 1) < 1e-10);
    const allUnitCoeff = c.terms.every(t => Math.abs(Math.abs(t.coeff) - 1) < 1e-10);
    const rhsOne = isEq ? Math.abs(c.lower - 1) < 1e-10
                 : isLeq ? Math.abs(c.upper - 1) < 1e-10
                 : isGeq ? Math.abs(c.lower - 1) < 1e-10
                 : false;
    const rhsZero = isEq ? Math.abs(c.lower) < 1e-10
                  : isLeq ? Math.abs(c.upper) < 1e-10
                  : isGeq ? Math.abs(c.lower) < 1e-10
                  : false;
    const isPrecedence = n === 2 && allUnitCoeff && (isLeq || isGeq) && rhsZero
        && c.terms[0].coeff * c.terms[1].coeff < 0
        && c.terms[0].var_type === c.terms[1].var_type;

    // Complementing negative binary terms preserves integer weights.
    if (allBinary && isGeq && c.terms.every(t => Number.isInteger(t.coeff))) {
        tags.push('covering knapsack');
    }

    // Structure tags
    if (n === 1) { tags.push('bound'); return tags; }
    if (isPrecedence) { tags.push('precedence'); return tags; }
    if (n === 2 && hasBin && (hasCont || hasInt) && (isLeq || isGeq)) { tags.push('variable bound'); return tags; }

    if (allBinary && allCoeffOne && rhsOne) {
        if (isEq) tags.push('set partitioning');
        else if (isLeq) tags.push('set packing');
        else if (isGeq) tags.push('set covering');
    } else if (allBinary && allUnitCoeff) {
        tags.push('cardinality');
    } else if (allBinary && (isLeq || isGeq)) {
        tags.push('knapsack');
    } else if (allBinary && isEq) {
        tags.push('bin. knapsack eq.');
    } else if (!hasCont && hasInt && (isLeq || isGeq)) {
        tags.push('integer knapsack');
    }

    if (isEq && tags.indexOf('set partitioning') === -1) tags.push('equality');

    return tags;
}

function classifyConstraints() {
    const counts = {};
    const impliedIntegerVars = findImpliedIntegerVariables(modelData.constraints);
    modelData._impliedIntegerVars = impliedIntegerVars;
    for (const c of modelData.constraints) {
        c._tags = classifyConstraint(c, impliedIntegerVars);
        for (const t of c._tags) {
            counts[t] = (counts[t] || 0) + 1;
        }
    }
    modelData._constraintTypes = counts;
    activeTypeFilter = new Set();
    typeFilterOp = 'or';
    filterGroups = [];
    negatedFilterIds.clear();
    topLevelOp = 'and';
    selectedGroupIds = new Set();
    selectedChipIds = new Set();
}

function applyFilters() {
    renderConstraintsInit();
    updateFilterPill();
}

function renderStats(stats) {
    const orig = isPresolved && originalModelData ? originalModelData.stats : null;

    const items = [
        { label: 'Variables', value: stats.num_vars, origValue: orig ? orig.num_vars : null, cls: '' },
        { label: 'Constraints', value: stats.num_constraints, origValue: orig ? orig.num_constraints : null, cls: '' },
        { label: 'Nonzeros', value: stats.num_nonzeros, origValue: orig ? orig.num_nonzeros : null, cls: '' },
        { label: 'Continuous', value: stats.num_continuous, origValue: orig ? orig.num_continuous : null, cls: 'accent-blue' },
        { label: 'Integer', value: stats.num_integer, origValue: orig ? orig.num_integer : null, cls: 'accent-green' },
        { label: 'Binary', value: stats.num_binary, origValue: orig ? orig.num_binary : null, cls: 'accent-orange' },
    ];

    statsGrid.innerHTML = items
        .map((s) => {
            let deltaHtml = '';
            if (s.origValue !== null) {
                if (s.origValue !== s.value) {
                    const diff = s.value - s.origValue;
                    const pct = s.origValue > 0 ? Math.round((diff / s.origValue) * 100) : 0;
                    const sign = diff > 0 ? '+' : '';
                    const cls = diff < 0 ? 'delta-down' : 'delta-up';
                    deltaHtml = '<span class="stat-delta ' + cls + '">' + sign + formatNumber(diff) + ' (' + sign + pct + '%)</span>';
                } else {
                    deltaHtml = '<span class="stat-delta delta-none">no change</span>';
                }
            }
            return `
        <div class="stat-card ${s.cls}">
            <span class="stat-value">${formatNumber(s.value)}</span>${deltaHtml}
            <span class="stat-label">${s.label}</span>
        </div>`;
        })
        .join('');


    // Constraint type breakdown
    const types = modelData._constraintTypes || {};
    const typeOrder = ['nonlinear', 'set partitioning', 'set packing', 'set covering', 'precedence', 'cardinality',
                       'knapsack', 'covering knapsack', 'bin. knapsack eq.', 'integer knapsack', 'equality',
                       'variable bound', 'bound', 'big-M',
                       'continuous', 'pure binary', 'all integer', 'implied integer', 'mixed binary', 'mixed integer',
                       'empty'];
    const typesEl = document.getElementById('constraint-types');
    const present = typeOrder.filter(t => types[t]);
    for (const type of Object.keys(types)) {
        if (!typeOrder.includes(type)) present.push(type);
    }
    typesEl.innerHTML = present.length
        ? '<span class="type-label">Constraint types <a href="./definitions.html" class="definitions-help" target="_blank" title="Constraint type definitions">?</a></span>' +
          present.map(t =>
            '<span class="type-tag" data-type="' + t + '"><span class="type-count">' + types[t] + '</span> ' + t + '</span>'
          ).join('')
        : '';

    // Click to toggle membership in the type filter set (multi-select).
    typesEl.querySelectorAll('.type-tag').forEach(tag => {
        tag.addEventListener('click', () => {
            const type = tag.dataset.type;
            if (activeTypeFilter.has(type)) {
                activeTypeFilter.delete(type);
                tag.classList.remove('active');
            } else {
                activeTypeFilter.add(type);
                tag.classList.add('active');
            }
            applyFilters();
            // Open constraints section if collapsed
            const constraintsDetails = constraintsList.closest('details');
            if (constraintsDetails && !constraintsDetails.open) {
                constraintsDetails.open = true;
            }
        });
    });
}

// Ranges
function renderRanges() {
    const rangesEl = document.getElementById('model-ranges');
    const vars = modelData.variables;
    const cons = modelData.constraints;
    const stats = modelData.stats;

    // Sparsity / density
    const density = (stats.num_vars > 0 && stats.num_constraints > 0)
        ? stats.num_nonzeros / (stats.num_vars * stats.num_constraints)
        : 0;

    // Objective coefficients (non-zero)
    let objMin = Infinity, objMax = -Infinity;
    let objNnz = 0;
    for (const v of vars) {
        if (Math.abs(v.obj) > 1e-10) {
            objNnz++;
            if (v.obj < objMin) objMin = v.obj;
            if (v.obj > objMax) objMax = v.obj;
        }
    }

    // Constraint coefficients (non-zero)
    let consMin = Infinity, consMax = -Infinity;
    for (const c of cons) {
        if (c.expression || c.native) continue;
        for (const t of c.terms) {
            if (Math.abs(t.coeff) > 1e-10) {
                if (t.coeff < consMin) consMin = t.coeff;
                if (t.coeff > consMax) consMax = t.coeff;
            }
        }
    }

    // Variable bounds (finite only)
    let lbMin = Infinity, lbMax = -Infinity;
    let ubMin = Infinity, ubMax = -Infinity;
    let freeVars = 0;
    for (const v of vars) {
        const linf = v.lower === null || v.lower < -1e20;
        const uinf = v.upper === null || v.upper > 1e20;
        if (linf && uinf) { freeVars++; continue; }
        if (!linf) {
            if (v.lower < lbMin) lbMin = v.lower;
            if (v.lower > lbMax) lbMax = v.lower;
        }
        if (!uinf) {
            if (v.upper < ubMin) ubMin = v.upper;
            if (v.upper > ubMax) ubMax = v.upper;
        }
    }

    // RHS values (finite only)
    let rhsMin = Infinity, rhsMax = -Infinity;
    for (const c of cons) {
        const linf = c.lower === null || c.lower < -1e20;
        const uinf = c.upper === null || c.upper > 1e20;
        if (!linf) {
            if (c.lower < rhsMin) rhsMin = c.lower;
            if (c.lower > rhsMax) rhsMax = c.lower;
        }
        if (!uinf) {
            if (c.upper < rhsMin) rhsMin = c.upper;
            if (c.upper > rhsMax) rhsMax = c.upper;
        }
    }

    function fmt(v) {
        if (!isFinite(v)) return '–';
        if (Number.isInteger(v)) return formatNumber(v);
        return v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
    }

    function rangeStr(lo, hi) {
        if (!isFinite(lo) && !isFinite(hi)) return '–';
        if (Math.abs(lo - hi) < 1e-10) return fmt(lo);
        return '[' + fmt(lo) + ', ' + fmt(hi) + ']';
    }

    var rows = [
        { label: 'Density', value: (density * 100).toFixed(2) + '%' },
        { label: 'Obj. coefficients', value: objNnz > 0 ? rangeStr(objMin, objMax) : '–' },
        { label: scipOnlyModel() ? 'Linear row coefficients' : 'Constraint coefficients', value: isFinite(consMin) ? rangeStr(consMin, consMax) : '–' },
        { label: 'RHS values', value: isFinite(rhsMin) ? rangeStr(rhsMin, rhsMax) : '–' },
        { label: 'Lower bounds', value: isFinite(lbMin) ? rangeStr(lbMin, lbMax) : '–' },
        { label: 'Upper bounds', value: isFinite(ubMin) ? rangeStr(ubMin, ubMax) : '–' },
    ];

    rangesEl.innerHTML = '<span class="type-label">Ranges</span>' +
        rows.map(function (r) {
            return '<span class="range-item"><span class="range-label">' + r.label + '</span> <span class="range-value">' + r.value + '</span></span>';
        }).join('');
}

// Keep the verified objective row out of the viewer, preserving alignment
// with SCIP's original-row links. Solve always reads the original file.
function separateObjective(model, filename) {
    const link = recoverObjective(model, filename);
    if (!link) return;
    model._objectiveLink = link;
    const index = model.constraints.indexOf(link.row);
    model.constraints.splice(index, 1);
    model.original_constraint_names?.splice(index, 1);
    model.stats.num_constraints = model.constraints.length;
    model.stats.num_nonzeros -= link.row.terms.length;
}

function renderPresolveSummary() {
    const section = document.getElementById('nonlinear-presolve');
    const info = modelData.presolve;
    section.replaceChildren();
    section.hidden = !info;
    if (!info) return;
    if (info.optimum != null) {
        const status = document.createElement('p');
        status.textContent = 'Solved in presolve · Optimal objective ' + formatNum(info.optimum);
        section.append(status);
    }
    const removed = info.eliminated;
    if (!removed.length) return;
    const fixed = removed.filter(([, value]) => value != null).length;
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = formatNumber(removed.length) + (removed.length === 1 ? ' variable' : ' variables') + ' eliminated · ' + formatNumber(fixed) + ' fixed';
    details.append(summary);
    const list = document.createElement('div');
    list.className = 'constraint-expr';
    details.append(list);
    details.addEventListener('toggle', () => {
        if (!details.open || list.hasChildNodes()) return;
        list.textContent = removed.map(([i, value]) => {
            const name = 'x' + i + ' (' + originalModelData.variables[i].name + ')';
            return value == null ? name + ' eliminated' : name + ' = ' + formatNum(value);
        }).join('\n');
    });
    section.append(details);
}

// The NL and LP readers place only the nonlinear part in a one-sided row.
// Recover an equivalent objective for display without changing solver indices.
function recoverObjective(model, filename) {
    if (!/\.(nl|lp)(\.gz)?$/i.test(filename)) return null;
    const lp = /\.lp(\.gz)?$/i.test(filename);
    const auxName = lp ? 'quadobjvar' : 'nlobjvar';
    const rowName = lp ? 'quadobj' : 'objcons';
    const transformed = !!model.presolve;
    const matchesAux = (v, i) => (transformed ? model.original_variable_names[i] : v.name) === auxName;
    // Upgrading a nonlinear link to a linear row can break the constraint
    // pointer link. Still require the verified auxiliary and its sole use.
    const matchesRow = (c, i) => (transformed ? model.original_constraint_names[i] ?? c.name : c.name) === rowName;
    const aux = model.variables.findIndex(matchesAux);
    if (aux < 0 || model.variables.some((v, i) => i !== aux && matchesAux(v, i))) return null;
    const v = model.variables[aux];
    if ((!transformed && v.var_type !== 'continuous') || v.obj !== 1) return null;
    if (!transformed && (v.lower !== null || v.upper !== null)) return null;
    const row = model.constraints.find(matchesRow);
    if (!row || row.native || (!transformed && !row.expression)) return null;
    if (model.constraints.some((c, i) => c !== row &&
        (matchesRow(c, i) || c.terms.some(t => t.var_index === aux)))) return null;
    const minimize = model.obj_sense === 'minimize';
    if ((row.lower === null) === (row.upper === null)) return null;
    const bound = row.lower ?? row.upper;

    // SCIP may have multiplied the link by -1 or shifted constants to the bound.
    const nodes = row.expression ? row.expression.slice(0, -1) : row.terms.map(t => ({ Var: t.var_index }));
    const sum = row.expression ? row.expression.at(-1).Sum : {
        constant: 0, terms: row.terms.map((t, i) => [t.coeff, i])
    };
    if (!sum) return null;
    const isAux = i => nodes[i].Var === aux;
    const links = sum.terms.filter(([, i]) => isAux(i));
    if (links.length !== 1 || links[0][0] === 0) return null;
    const coefficient = links[0][0];
    if (!transformed && (coefficient !== -1 || bound !== 0)) return null;
    if ((coefficient < 0) !== (minimize === (row.upper !== null))) return null;
    for (const node of nodes) {
        if (node.Sum?.terms.some(([, i]) => isAux(i)) || node.Product?.factors.some(isAux)
            || (node.Pow && isAux(node.Pow.base)) || (node.Unary && isAux(node.Unary.arg))) return null;
    }

    const terms = sum.terms.filter(([, i]) => !isAux(i))
        .map(([a, i]) => [-a / coefficient, i]);
    const linear = [];
    const solverTerms = [];
    model.variables.forEach((variable, i) => {
        if (variable.obj === 0) return;
        solverTerms.push([variable.obj, linear.length]);
        linear.push({ Var: i });
        if (i === aux) return;
        terms.push([variable.obj, nodes.length]);
        nodes.push({ Var: i });
    });
    linear.push({ Sum: { constant: model.obj_offset, terms: solverTerms } });
    nodes.push({ Sum: { constant: (bound - sum.constant) / coefficient + model.obj_offset, terms } });
    return { nodes, linear, row, aux };
}

function renderObjectiveLink(link, sense) {
    const { nodes, linear, row, aux } = link;
    const objective = document.getElementById('objective');
    const solver = document.getElementById('solver-objective');
    const constraint = document.getElementById('objective-row');
    const variable = 'x' + aux + ' (' + modelData.variables[aux].name + ')';
    document.getElementById('objective-explanation').textContent =
        'SCIP uses ' + variable + ' for the nonlinear part. The ' + row.name + ' constraint makes it '
        + (sense === 'min' ? 'an upper bound' : 'a lower bound') + ' on that expression.';
    if (mathMode) {
        const prefix = '\\' + sense + ' \\quad ';
        renderKatex(objective, prefix + formatNonlinear(nodes, true), false);
        renderKatex(solver, prefix + formatNonlinear(linear, true), false);
        const parts = formatConstraintLatex(row);
        renderKatex(constraint, parts.lhs + parts.bound, false);
    } else {
        objective.innerHTML = sense + ' ' + formatNonlinear(nodes, false);
        solver.innerHTML = sense + ' ' + formatNonlinear(linear, false);
        constraint.innerHTML = formatConstraint(row);
    }
}

// Objective
function renderObjective() {
    objectiveMatrix(modelData);
    const objEl = document.getElementById('objective');
    const sense = modelData.obj_sense === 'maximize' ? 'max' : 'min';
    const offset = modelData.obj_offset || 0;
    const hasOffset = Math.abs(offset) > 1e-10;

    // Update objective header with sense
    const objHeader = objEl.closest('.collapsible').querySelector('h3');
    if (modelData._objectiveLink) {
        objHeader.textContent = 'Objective';
        return renderObjectiveLink(modelData._objectiveLink, sense);
    }
    objHeader.textContent = 'Objective (' + sense + ')';

    const terms = modelData.variables
        .map((v, i) => ({ var_index: i, var_name: v.name, var_type: v.var_type, coeff: v.obj }))
        .filter(t => Math.abs(t.coeff) > 1e-10);

    if (mathMode) {
        const senseLatex = sense === 'max' ? '\\max' : '\\min';
        const offsetLatex = hasOffset ? formatNum(offset) + (terms.length > 0 ? ' + ' : '') : '';
        const termsLatex = terms.length === 0 && !hasOffset ? '0' : formatTermsLatex(terms);
        renderKatex(objEl, senseLatex + ' \\quad ' + offsetLatex + termsLatex, true);
    } else {
        let html = '';
        if (hasOffset) {
            html += '<span class="coeff">' + formatNum(offset) + '</span>';
            if (terms.length > 0) html += ' <span class="op">' + (terms[0].coeff >= 0 ? '+' : '') + '</span> ';
        }
        if (terms.length === 0 && !hasOffset) {
            html += '<span class="coeff">0</span>';
        } else {
            html += formatTermsCompressed(terms);
        }
        objEl.innerHTML = html;
    }
}

function formatTermsCompressed(terms) {
    if (terms.length === 0) return '<span class="coeff">0</span>';

    // Group all terms with the same coefficient and type
    var groupMap = {};
    var groupOrder = [];
    for (var i = 0; i < terms.length; i++) {
        var t = terms[i];
        var key = '' + t.coeff;
        if (groupMap[key] === undefined) {
            groupMap[key] = groupOrder.length;
            groupOrder.push({ coeff: t.coeff, terms: [t] });
        } else {
            groupOrder[groupMap[key]].terms.push(t);
        }
    }
    var groups = groupOrder;

    var html = '';
    var termIdx = 0;
    for (var gi = 0; gi < groups.length; gi++) {
        var g = groups[gi];
        var coeff = g.coeff;
        var absCoeff = Math.abs(coeff);
        var sign = coeff < 0 ? '\u2212' : '+';

        if (termIdx === 0) {
            if (coeff < 0) html += '<span class="op">\u2212</span>';
        } else {
            html += ' <span class="op">' + sign + '</span> ';
        }

        if (g.terms.length === 1) {
            // Single term — render normally
            var t = g.terms[0];
            var varClass = termVariableClass(t);
            if (Math.abs(absCoeff - 1) > 1e-10) {
                html += '<span class="coeff">' + formatNum(absCoeff) + '</span>';
            }
            var v = modelData.variables[t.var_index];
            var lo = v.lower === null || v.lower < -INF_THRESHOLD ? '-\u221E' : formatNum(v.lower);
            var hi = v.upper === null || v.upper > INF_THRESHOLD ? '\u221E' : formatNum(v.upper);
            var tooltip = escapeAttr('x' + t.var_index + ' (' + v.name + ') \u2208 [' + lo + ', ' + hi + '] \u00b7 ' + variableTypeTooltip(t.var_type, t.var_index) + ' \u00b7 obj: ' + formatNum(v.obj));
            html += '<span class="' + varClass + varFracClass(t.var_index) + ' var-hover" data-var="' + t.var_index + '" data-tip="' + tooltip + '"' + varTipLpAttr(t.var_index) + '>x' + t.var_index + '</span>';
        } else {
            // Group — render as compressed summation
            var count = g.terms.length;
            var groupId = 'obj-group-' + gi;

            if (Math.abs(absCoeff - 1) > 1e-10) {
                html += '<span class="coeff">' + formatNum(absCoeff) + '</span>';
            }
            // Count by type for colored breakdown
            var typeCounts = {};
            for (var ti2 = 0; ti2 < g.terms.length; ti2++) {
                var tt = g.terms[ti2].var_type;
                typeCounts[tt] = (typeCounts[tt] || 0) + 1;
            }
            var breakdownHtml = '';
            var typeKeys = ['binary', 'integer', 'continuous'];
            var first = true;
            for (var tk = 0; tk < typeKeys.length; tk++) {
                if (!typeCounts[typeKeys[tk]]) continue;
                if (!first) breakdownHtml += ' <span class="op">+</span> ';
                breakdownHtml += '<span class="var-' + typeKeys[tk] + '">' + typeCounts[typeKeys[tk]] + '</span>';
                first = false;
            }

            html += '<span class="obj-term-group" id="' + groupId + '">' +
                '<span class="obj-group-summary" title="Click to expand">' +
                    '<span class="obj-sigma">\u03A3</span>(' + breakdownHtml + ')' +
                '</span>' +
                '<span class="obj-group-expanded hidden"><span class="obj-group-collapse" title="Click to collapse">(';
            // Render individual terms inside
            for (var ti = 0; ti < g.terms.length; ti++) {
                var gt = g.terms[ti];
                var gv = modelData.variables[gt.var_index];
                var glo = gv.lower === null || gv.lower < -INF_THRESHOLD ? '-\u221E' : formatNum(gv.lower);
                var ghi = gv.upper === null || gv.upper > INF_THRESHOLD ? '\u221E' : formatNum(gv.upper);
                var gtip = escapeAttr('x' + gt.var_index + ' (' + gv.name + ') \u2208 [' + glo + ', ' + ghi + '] \u00b7 ' + variableTypeTooltip(gt.var_type, gt.var_index) + ' \u00b7 obj: ' + formatNum(gv.obj));
                if (ti > 0) html += ' <span class="op">+</span> ';
                html += '<span class="' + termVariableClass(gt) + varFracClass(gt.var_index) + ' var-hover" data-var="' + gt.var_index + '" data-tip="' + gtip + '"' + varTipLpAttr(gt.var_index) + '>x' + gt.var_index + '</span>';
            }
            html += ')</span></span></span>';
        }
        termIdx++;
    }
    return html;
}

// Toggle obj term groups
document.addEventListener('click', function(e) {
    // Collapse button inside expanded group
    var collapse = e.target.closest('.obj-group-collapse');
    if (collapse) {
        e.stopPropagation();
        var group = collapse.closest('.obj-term-group');
        group.querySelector('.obj-group-expanded').classList.add('hidden');
        group.querySelector('.obj-group-summary').classList.remove('hidden');
        return;
    }
    // Expand via summary click
    var group = e.target.closest('.obj-term-group');
    if (!group) return;
    if (e.target.closest('.var-hover')) return;
    var summary = group.querySelector('.obj-group-summary');
    var expanded = group.querySelector('.obj-group-expanded');
    if (!summary || !expanded) return;
    if (expanded.classList.contains('hidden')) {
        expanded.classList.remove('hidden');
        summary.classList.add('hidden');
    }
});

// Variables
let varsShown = 0;
let filteredVarIndices = null; // null = show all, array = filtered indices
let maxObjCoeff = 0;
let globalVarMin = 0;
let globalVarMax = 1;
let varSortKey = 'id';
let varSortAsc = true;
let varsCompressed = true;
let compressedGroups = null;
const VARS_BATCH = 500;
const variablesList = document.getElementById('variables-list');
const showMoreVarsBtn = document.getElementById('show-more-vars-btn');

showMoreVarsBtn.addEventListener('click', renderMoreVariables);

// Sort bar click handling
(function() {
    var bar = document.getElementById('variables-sort-bar');
    if (!bar) return;
    bar.addEventListener('click', function(e) {
        var btn = e.target.closest('.sort-btn');
        if (!btn) return;
        if (btn.id === 'vars-compress-btn') {
            varsCompressed = !varsCompressed;
            btn.classList.toggle('active', varsCompressed);
            if (modelData) renderVariablesInit();
            return;
        }
        var key = btn.dataset.sort;
        if (key === varSortKey) {
            varSortAsc = !varSortAsc;
        } else {
            varSortKey = key;
            varSortAsc = true;
        }
        bar.querySelectorAll('.sort-btn').forEach(function(b) { b.classList.remove('active', 'desc'); });
        btn.classList.add('active');
        if (!varSortAsc) btn.classList.add('desc');
        if (modelData) renderVariablesInit();
    });
})();

function isFractional(i) {
    if (!lpSolution || !lpSolution.col_values || i >= lpSolution.col_values.length) return false;
    var v = modelData.variables[i];
    if (v.var_type !== 'integer' && v.var_type !== 'binary') return false;
    return Math.abs(lpSolution.col_values[i] - Math.round(lpSolution.col_values[i])) > 1e-6;
}

function varFracClass(i) {
    return isFractional(i) ? ' var-fractional' : '';
}

function varTipLpAttr(i) {
    if (!lpSolution || !lpSolution.col_values || i == null || i >= lpSolution.col_values.length) return '';
    return ' data-tip-lp="' + formatNum(lpSolution.col_values[i]) + '"';
}

function refreshLpDependentViews() {
    if (typeof updateTableauVisibility === 'function') updateTableauVisibility();
    updateFractionalFilter();
    if (!modelData) return;
    updateFilterPill();
    renderVariablesInit();
    renderObjective();
    renderConstraintsInit();
    updateRootCutsBtn();
    if (typeof renderSavedList === 'function') renderSavedList();
}

const rootCutsBtn = document.getElementById('root-cuts-btn');
function updateRootCutsBtn() {
    if (!rootCutsBtn) return;
    if (lpSolution && !scipOnlyModel()) rootCutsBtn.classList.remove('hidden');
    else rootCutsBtn.classList.add('hidden');
    const label = currentSolver === 'scip' ? 'SCIP' : 'HiGHS';
    rootCutsBtn.title = 'Extract ' + label + ' root-node cuts';
}

if (rootCutsBtn) {
    rootCutsBtn.addEventListener('click', async function() {
        if (!currentUploadFile || !modelData) return;
        const oldText = rootCutsBtn.textContent;
        rootCutsBtn.textContent = 'Generating cuts…';
        rootCutsBtn.disabled = true;
        try {
            const useScip = currentSolver === 'scip';
            const result = useScip
                ? await API.getRootCutsScip(currentUploadFile, getActiveSolverParams())
                : await API.getRootCutsHighs(currentUploadFile, getActiveSolverParams());
            const cuts = (result && result.cuts) || [];
            const solverLabel = useScip ? 'SCIP' : 'HiGHS';
            const namePrefix = useScip ? 'scip_cut_' : 'highs_cut_';
            if (cuts.length === 0) {
                showToast('No root cuts produced by ' + solverLabel);
                return;
            }
            // Per-separator counter so SCIP cuts get nicer names like "gomory_3".
            const sepaCounters = {};
            for (let i = 0; i < cuts.length; i++) {
                const cut = cuts[i];
                const id = savedIdCounter++;
                const terms = (cut.coeffs || []).map(function(pair) {
                    const vi = pair[0];
                    const v = (modelData.variables && modelData.variables[vi]) || {};
                    return {
                        var_index: vi,
                        coeff: pair[1],
                        var_type: v.var_type,
                        var_name: v.name || ('x' + vi),
                    };
                });
                let cutName;
                if (useScip && cut.separator) {
                    sepaCounters[cut.separator] = (sepaCounters[cut.separator] || 0) + 1;
                    cutName = cut.separator + '_' + sepaCounters[cut.separator];
                } else {
                    cutName = namePrefix + (savedInequalities.size + 1);
                }
                savedInequalities.set(id, {
                    id: id,
                    name: cutName,
                    terms: terms,
                    lower: cut.lower == null ? null : cut.lower,
                    upper: cut.upper == null ? null : cut.upper,
                    separator: cut.separator || null,
                    cutSourceName: cut.name || null,
                    rank: typeof cut.rank === 'number' ? cut.rank : null,
                    isLocal: !!cut.is_local,
                });
            }
            renderSavedList();
            showToast('Added ' + cuts.length + ' ' + solverLabel + ' root cut' + (cuts.length === 1 ? '' : 's'));
        } catch (err) {
            showToast('Cut extraction error: ' + err.message);
        } finally {
            rootCutsBtn.textContent = oldText;
            rootCutsBtn.disabled = false;
        }
    });
}

function renderVariablesInit() {
    variablesList.innerHTML = '';
    varsShown = 0;
    if (activeConstraintVarFilter !== null) {
        const c = modelData.constraints[activeConstraintVarFilter];
        filteredVarIndices = c.terms.map(t => t.var_index).sort((a, b) => a - b);
    } else if (activeComponentFilter) {
        filteredVarIndices = Array.from(activeComponentFilter.colSet).sort(function(a, b) { return a - b; });
    } else {
        filteredVarIndices = null;
    }

    // Apply name filter on top
    if (activeVarNameFilter) {
        const base = filteredVarIndices
            ? filteredVarIndices
            : Array.from({ length: modelData.variables.length }, function(_, i) { return i; });
        const nameLower = activeVarNameFilter.toLowerCase();
        filteredVarIndices = base.filter(function(i) {
            return modelData.variables[i].name.toLowerCase().includes(nameLower);
        });
    }

    // When LP solution is shown, sort fractional variables first
    if (lpSolution && lpSolution.col_values) {
        var indices = filteredVarIndices
            ? filteredVarIndices.slice()
            : Array.from({ length: modelData.variables.length }, function(_, i) { return i; });
        indices.sort(function(a, b) {
            var fa = isFractional(a) ? 0 : 1;
            var fb = isFractional(b) ? 0 : 1;
            return fa - fb || a - b;
        });
        filteredVarIndices = indices;
    }

    const total = filteredVarIndices ? filteredVarIndices.length : modelData.variables.length;
    var countText = total.toLocaleString() + ' total';
    if (lpSolution && lpSolution.col_values) {
        var allIndices = filteredVarIndices || Array.from({ length: modelData.variables.length }, function(_, i) { return i; });
        var nFrac = allIndices.filter(isFractional).length;
        if (nFrac > 0) countText += ' \u00b7 ' + nFrac + ' fractional';
    }
    document.getElementById('variables-count').textContent = countText;

    // Apply user-selected sort
    if (varSortKey !== 'id' || !varSortAsc) {
        var sortIndices = filteredVarIndices
            ? filteredVarIndices.slice()
            : Array.from({ length: modelData.variables.length }, function(_, i) { return i; });
        var vars = modelData.variables;
        var dir = varSortAsc ? 1 : -1;
        var INF = INF_THRESHOLD;
        var sortVal = function(idx) {
            var v = vars[idx];
            switch (varSortKey) {
                case 'id': return idx;
                case 'name': return v.name.toLowerCase();
                case 'lb': return (v.lower === null || v.lower < -INF) ? -Infinity : v.lower;
                case 'ub': return (v.upper === null || v.upper > INF) ? Infinity : v.upper;
                case 'range': {
                    var lo = (v.lower === null || v.lower < -INF) ? -Infinity : v.lower;
                    var hi = (v.upper === null || v.upper > INF) ? Infinity : v.upper;
                    if (!isFinite(lo) || !isFinite(hi)) return Infinity;
                    return hi - lo;
                }
                case 'obj': return Math.abs(v.obj);
                default: return idx;
            }
        };
        sortIndices.sort(function(a, b) {
            var va = sortVal(a), vb = sortVal(b);
            if (va < vb) return -dir;
            if (va > vb) return dir;
            return a - b;
        });
        filteredVarIndices = sortIndices;
    }

    // Compute max |obj| and global bounds for shared number line
    maxObjCoeff = 0;
    globalVarMin = Infinity;
    globalVarMax = -Infinity;
    for (let k = 0; k < modelData.variables.length; k++) {
        const vk = modelData.variables[k];
        const a = Math.abs(vk.obj);
        if (a > maxObjCoeff) maxObjCoeff = a;
        const loOk = !(vk.lower === null || vk.lower < -INF_THRESHOLD);
        const hiOk = !(vk.upper === null || vk.upper > INF_THRESHOLD);
        if (loOk && vk.lower < globalVarMin) globalVarMin = vk.lower;
        if (hiOk && vk.upper > globalVarMax) globalVarMax = vk.upper;
    }
    if (!isFinite(globalVarMin)) globalVarMin = 0;
    if (!isFinite(globalVarMax)) globalVarMax = 1;
    if (globalVarMax - globalVarMin < 1e-10) globalVarMax = globalVarMin + 1;
    // Add 5% padding on each side so infinite-bound bars have visible arrow space
    var pad = (globalVarMax - globalVarMin) * 0.05;
    globalVarMin -= pad;
    globalVarMax += pad;

    // Build compressed groups if needed
    if (varsCompressed) {
        var indices = filteredVarIndices || Array.from({ length: modelData.variables.length }, function(_, i) { return i; });
        var groupMap = {};
        compressedGroups = [];
        for (var gi = 0; gi < indices.length; gi++) {
            var idx = indices[gi];
            var vg = modelData.variables[idx];
            var loRaw = (vg.lower === null || vg.lower < -INF_THRESHOLD) ? '-inf' : vg.lower;
            var hiRaw = (vg.upper === null || vg.upper > INF_THRESHOLD) ? 'inf' : vg.upper;
            var key = vg.var_type + '|' + loRaw + '|' + hiRaw + '|' + vg.obj;
            if (groupMap[key] === undefined) {
                groupMap[key] = compressedGroups.length;
                compressedGroups.push({ indices: [idx], type: vg.var_type, lower: vg.lower, upper: vg.upper, obj: vg.obj });
            } else {
                compressedGroups[groupMap[key]].indices.push(idx);
            }
        }
    } else {
        compressedGroups = null;
    }

    // Render number line axis header
    renderVarAxis();

    renderMoreVariables();
}

function renderVarAxis() {
    var existing = document.getElementById('var-axis');
    if (existing) existing.remove();
    var axis = document.createElement('div');
    axis.id = 'var-axis';
    axis.className = 'variable-row var-axis-row';

    // Generate ~5 nice tick marks with minimum spacing
    var range = globalVarMax - globalVarMin;
    var ticks = [];
    var step = Math.pow(10, Math.floor(Math.log10(range)));
    if (range / step < 3) step /= 2;
    if (range / step > 8) step *= 2;
    var first = Math.ceil(globalVarMin / step) * step;
    for (var t = first; t <= globalVarMax + step * 0.01; t += step) {
        var pct = (t - globalVarMin) / range * 100;
        if (pct >= 2 && pct <= 98) {
            // Skip if too close to previous tick (< 12% apart)
            if (ticks.length === 0 || pct - ticks[ticks.length - 1].pct >= 12) {
                ticks.push({ val: t, pct: pct });
            }
        }
    }

    var ticksHtml = '';
    for (var ti = 0; ti < ticks.length; ti++) {
        ticksHtml += '<div class="var-axis-tick" style="left:' + ticks[ti].pct.toFixed(2) + '%">' +
            '<div class="var-axis-tick-line"></div>' +
            '<span class="var-axis-tick-label">' + formatNum(ticks[ti].val) + '</span>' +
        '</div>';
    }

    // Pad left to match variable rows (name + original name columns)
    axis.innerHTML =
        '<span class="variable-label-area"></span>' +
        '<div class="variable-bar-track var-axis-track">' +
            '<div class="var-axis-line"></div>' +
            ticksHtml +
        '</div>' +
        '<span class="variable-obj"></span>';

    variablesList.parentNode.insertBefore(axis, variablesList);
}

function buildVarBarHtml(v, varClass, barH, loFinite, hiFinite, lo, hi, loLabel, hiLabel, markerHtml) {
    var range = globalVarMax - globalVarMin;
    var typeColor = v.var_type === 'continuous' ? 'var(--orange)' : v.var_type === 'integer' ? 'var(--green)' : 'var(--accent)';

    // Position on the shared number line
    var leftPct = loFinite ? ((lo - globalVarMin) / range * 100) : 0;
    var rightPct = hiFinite ? ((globalVarMax - hi) / range * 100) : 0;
    var barWidthPct = 100 - leftPct - rightPct;
    if (barWidthPct < 0.5) barWidthPct = 0.5; // minimum visible width

    // Arrows for infinite bounds
    var arrowH = barH + 4;
    var arrowW = Math.round(arrowH * 0.8);
    var leftCap = loFinite ? '' :
        '<svg class="variable-bar-arrow" style="left:-' + arrowW + 'px" width="' + arrowW + '" height="' + arrowH + '">' +
        '<polygon points="' + arrowW + ',0 ' + arrowW + ',' + arrowH + ' 0,' + (arrowH / 2) + '" fill="' + typeColor + '"/></svg>';
    var rightCap = hiFinite ? '' :
        '<svg class="variable-bar-arrow" style="right:-' + arrowW + 'px" width="' + arrowW + '" height="' + arrowH + '">' +
        '<polygon points="0,0 0,' + arrowH + ' ' + arrowW + ',' + (arrowH / 2) + '" fill="' + typeColor + '"/></svg>';

    var tip = '[' + loLabel + ', ' + hiLabel + ']';

    return '<div class="variable-bar-track">' +
            '<div class="variable-bar ' + varClass + ' var-bar-tip" data-tip="' + escapeAttr(tip) + '" style="height:' + barH + 'px;left:' + leftPct.toFixed(2) + '%;width:' + barWidthPct.toFixed(2) + '%">' +
                leftCap +
                markerHtml +
                rightCap +
            '</div>' +
        '</div>';
}

function varBarParams(v) {
    var loFinite = !(v.lower === null || v.lower < -INF_THRESHOLD);
    var hiFinite = !(v.upper === null || v.upper > INF_THRESHOLD);
    var lo = loFinite ? v.lower : null;
    var hi = hiFinite ? v.upper : null;
    var loLabel = loFinite ? formatNum(lo) : '-∞';
    var hiLabel = hiFinite ? formatNum(hi) : '∞';
    var barH = maxObjCoeff > 1e-10 && Math.abs(v.obj) > 1e-10
        ? Math.max(2, Math.round(2 + 6 * Math.abs(v.obj) / maxObjCoeff))
        : 2;
    return { loFinite: loFinite, hiFinite: hiFinite, lo: lo, hi: hi, loLabel: loLabel, hiLabel: hiLabel, barH: barH };
}

const originalVariableLookups = new WeakMap();
function appendOriginalVariable(row, idx) {
    if (!isPresolved || !originalModelData) return;
    let lookup = originalVariableLookups.get(originalModelData);
    if (!lookup) {
        lookup = new Map();
        for (const v of originalModelData.variables) {
            if (lookup.has(v.name)) lookup.set(v.name, null);
            else lookup.set(v.name, v);
        }
        originalVariableLookups.set(originalModelData, lookup);
    }
    const linkedName = modelData.original_variable_names?.[idx];
    const original = lookup.get(linkedName ?? modelData.variables[idx].name);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'constraint-tags-toggle variable-original-toggle';
    button.textContent = original && linkedName == null ? 'diff (same name)' : 'diff';
    button.disabled = !original;
    button.title = original ? (linkedName == null ?
        'Same unique name; no verified solver link' : 'Show original variable before presolve') :
        'Original variable unavailable';
    button.setAttribute('aria-expanded', 'false');
    const label = row.querySelector('.variable-label-area');
    (label || row).appendChild(button);
    if (!original) return;
    const detail = document.createElement('div');
    detail.className = 'variable-original-detail';
    detail.id = 'variable-original-' + idx;
    detail.hidden = true;
    button.setAttribute('aria-controls', detail.id);
    detail.innerHTML = variableDiffHtml(original, modelData.variables[idx], linkedName != null);
    button.addEventListener('click', function(e) {
        e.stopPropagation();
        detail.hidden = !detail.hidden;
        button.setAttribute('aria-expanded', String(!detail.hidden));
    });
    row.appendChild(detail);
}

function renderMoreVariables() {
    if (varsCompressed && compressedGroups) {
        renderMoreVariablesCompressed();
        return;
    }
    const vars = modelData.variables;
    const indices = filteredVarIndices;
    const totalCount = indices ? indices.length : vars.length;
    const end = Math.min(varsShown + VARS_BATCH, totalCount);
    const fragment = document.createDocumentFragment();

    for (let j = varsShown; j < end; j++) {
        const i = indices ? indices[j] : j;
        const v = vars[i];
        const row = document.createElement('div');
        row.className = 'variable-row';

        if (mathMode) {
            const lo = v.lower === null || v.lower < -INF_THRESHOLD ? '-\\infty' : formatNum(v.lower);
            const hi = v.upper === null || v.upper > INF_THRESHOLD ? '\\infty' : formatNum(v.upper);
            const vname = 'x_{' + i + '}';
            const typeSet = v.var_type === 'binary' ? '\\{0,1\\}' : v.var_type === 'integer' ? '\\mathbb{Z}' : '\\mathbb{R}';
            const latex = vname + ' \\in [' + lo + ',\\, ' + hi + '] \\subset ' + typeSet;
            renderKatex(row, latex, false);
            const origSpan = document.createElement('span');
            origSpan.className = 'variable-original-name';
            origSpan.textContent = v.name;
            row.appendChild(origSpan);
        } else {
            const varClass = 'var-' + v.var_type;
            const bp = varBarParams(v);

            // LP marker
            let markerHtml = '';
            let lpValHtml = '';
            if (lpSolution && lpSolution.col_values && i < lpSolution.col_values.length) {
                const val = lpSolution.col_values[i];
                const isInt = v.var_type === 'integer' || v.var_type === 'binary';
                const frac = isInt && Math.abs(val - Math.round(val)) > 1e-6;
                lpValHtml = '<span class="variable-lp-val' + (frac ? ' fractional' : '') + '">' + formatNum(val) + '</span>';
                if (bp.loFinite && bp.hiFinite && bp.hi - bp.lo > 1e-10) {
                    const pct = Math.max(0, Math.min(100, (val - bp.lo) / (bp.hi - bp.lo) * 100));
                    markerHtml = '<div class="variable-bar-marker' + (frac ? ' fractional' : '') + '" style="left:' + pct.toFixed(1) + '%"></div>';
                }
            }

            var varTip = escapeAttr('x' + i + ' (' + v.name + ') ∈ [' + bp.loLabel + ', ' + bp.hiLabel + '] · ' + variableTypeTooltip(v.var_type, i) + ' · obj: ' + formatNum(v.obj));

            row.innerHTML =
                '<span class="variable-label-area">' +
                    '<span class="variable-name var-link var-hover ' + varClass + varFracClass(i) + '" data-var="' + i + '" data-tip="' + varTip + '"' + varTipLpAttr(i) + '>x' + i + '</span>' +
                    '<span class="variable-original-name">' + escapeHtml(v.name) + '</span>' +
                '</span>' +
                buildVarBarHtml(v, varClass, bp.barH, bp.loFinite, bp.hiFinite, bp.lo, bp.hi, bp.loLabel, bp.hiLabel, markerHtml) +
                lpValHtml +
                (Math.abs(v.obj) > 1e-10 ? '<span class="variable-obj">' + formatNum(v.obj) + '</span>' : '');
        }

        appendOriginalVariable(row, i);
        fragment.appendChild(row);
    }
    variablesList.appendChild(fragment);
    varsShown = end;

    if (varsShown >= totalCount) {
        showMoreVarsBtn.classList.add('hidden');
    } else {
        showMoreVarsBtn.classList.remove('hidden');
        const remaining = totalCount - varsShown;
        showMoreVarsBtn.textContent = 'Show ' + Math.min(VARS_BATCH, remaining) + ' more of ' + remaining + ' remaining';
    }
}

function renderMoreVariablesCompressed() {
    const groups = compressedGroups;
    const vars = modelData.variables;
    const totalCount = groups.length;
    const end = Math.min(varsShown + VARS_BATCH, totalCount);
    const fragment = document.createDocumentFragment();

    for (let j = varsShown; j < end; j++) {
        const g = groups[j];
        const v = { var_type: g.type, lower: g.lower, upper: g.upper, obj: g.obj };
        const varClass = 'var-' + g.type;
        const bp = varBarParams(v);
        const ids = g.indices;

        const wrapper = document.createElement('div');
        wrapper.className = 'variable-group';

        // Header row
        const row = document.createElement('div');
        row.className = 'variable-row variable-group-header' + (ids.length > 1 ? ' expandable' : '');

        let label;
        if (ids.length === 1) {
            label = '<span class="variable-label-area">' +
                '<span class="variable-name var-link ' + varClass + '" data-var="' + ids[0] + '">x' + ids[0] + '</span>' +
                '<span class="variable-original-name">' + escapeHtml(vars[ids[0]].name) + '</span>' +
                '</span>';
        } else {
            label = '<span class="variable-label-area">' +
                '<span class="variable-group-toggle"></span>' +
                '<span class="variable-name ' + varClass + '">' + ids.length + ' vars</span>' +
                '</span>';
        }

        row.innerHTML = label +
            buildVarBarHtml(v, varClass, bp.barH, bp.loFinite, bp.hiFinite, bp.lo, bp.hi, bp.loLabel, bp.hiLabel, '') +
            (Math.abs(g.obj) > 1e-10 ? '<span class="variable-obj">' + formatNum(g.obj) + '</span>' : '');

        if (ids.length === 1) appendOriginalVariable(row, ids[0]);
        wrapper.appendChild(row);

        // Expandable children container (hidden by default)
        if (ids.length > 1) {
            const children = document.createElement('div');
            children.className = 'variable-group-children hidden';
            wrapper.appendChild(children);

            row.addEventListener('click', (function(childrenEl, idsArr) {
                return function(e) {
                    if (e.target.closest('.var-link')) return; // don't toggle when clicking a var link
                    var isOpen = !childrenEl.classList.contains('hidden');
                    if (isOpen) {
                        childrenEl.classList.add('hidden');
                        this.classList.remove('expanded');
                    } else {
                        // Populate on first open
                        if (childrenEl.children.length === 0) {
                            var frag = document.createDocumentFragment();
                            for (var ci = 0; ci < idsArr.length; ci++) {
                                var idx = idsArr[ci];
                                var cv = vars[idx];
                                var cClass = 'var-' + cv.var_type;
                                var cbp = varBarParams(cv);
                                var cMarker = '';
                                var cLpVal = '';
                                if (lpSolution && lpSolution.col_values && idx < lpSolution.col_values.length) {
                                    var val = lpSolution.col_values[idx];
                                    var isInt = cv.var_type === 'integer' || cv.var_type === 'binary';
                                    var frac = isInt && Math.abs(val - Math.round(val)) > 1e-6;
                                    cLpVal = '<span class="variable-lp-val' + (frac ? ' fractional' : '') + '">' + formatNum(val) + '</span>';
                                    if (cbp.loFinite && cbp.hiFinite && cbp.hi - cbp.lo > 1e-10) {
                                        var pct = Math.max(0, Math.min(100, (val - cbp.lo) / (cbp.hi - cbp.lo) * 100));
                                        cMarker = '<div class="variable-bar-marker' + (frac ? ' fractional' : '') + '" style="left:' + pct.toFixed(1) + '%"></div>';
                                    }
                                }
                                var cRow = document.createElement('div');
                                cRow.className = 'variable-row variable-group-child';
                                var cTip = escapeAttr('x' + idx + ' (' + cv.name + ') ∈ [' + cbp.loLabel + ', ' + cbp.hiLabel + '] · ' + variableTypeTooltip(cv.var_type, idx) + ' · obj: ' + formatNum(cv.obj));
                                cRow.innerHTML =
                                    '<span class="variable-label-area">' +
                                        '<span class="variable-name var-link var-hover ' + cClass + varFracClass(idx) + '" data-var="' + idx + '" data-tip="' + cTip + '"' + varTipLpAttr(idx) + '>x' + idx + '</span>' +
                                        '<span class="variable-original-name">' + escapeHtml(cv.name) + '</span>' +
                                    '</span>' +
                                    buildVarBarHtml(cv, cClass, cbp.barH, cbp.loFinite, cbp.hiFinite, cbp.lo, cbp.hi, cbp.loLabel, cbp.hiLabel, cMarker) +
                                    cLpVal +
                                    (Math.abs(cv.obj) > 1e-10 ? '<span class="variable-obj">' + formatNum(cv.obj) + '</span>' : '');
                                appendOriginalVariable(cRow, idx);
                                frag.appendChild(cRow);
                            }
                            childrenEl.appendChild(frag);
                        }
                        childrenEl.classList.remove('hidden');
                        this.classList.add('expanded');
                    }
                };
            })(children, ids));
        }

        fragment.appendChild(wrapper);
    }
    variablesList.appendChild(fragment);
    varsShown = end;

    if (varsShown >= totalCount) {
        showMoreVarsBtn.classList.add('hidden');
    } else {
        showMoreVarsBtn.classList.remove('hidden');
        const remaining = totalCount - varsShown;
        showMoreVarsBtn.textContent = 'Show ' + Math.min(VARS_BATCH, remaining) + ' more of ' + remaining + ' remaining';
    }
}

// Constraints
let filteredConIndices = null; // null = show all, array = filtered indices

function renderConstraintsInit() {
    constraintsList.innerHTML = '';
    constraintsShown = 0;
    buildConditions();

    // Evaluate the unified filter expression over all constraints.
    var condCount = Object.keys(conditionsById).length;
    if (condCount > 0) {
        filteredConIndices = [];
        for (var i = 0; i < modelData.constraints.length; i++) {
            if (constraintMatchesActiveFilters(modelData.constraints[i], i)) {
                filteredConIndices.push(i);
            }
        }
    } else {
        filteredConIndices = null;
    }

    const total = filteredConIndices ? filteredConIndices.length : modelData.constraints.length;
    constraintsCount.textContent = total.toLocaleString() + ' total';

    renderMoreConstraints();
}

function renderMoreConstraints() {
    const constraints = modelData.constraints;
    const indices = filteredConIndices;
    const totalCount = indices ? indices.length : constraints.length;
    const end = Math.min(constraintsShown + BATCH_SIZE, totalCount);

    const fragment = document.createDocumentFragment();
    const newRows = [];
    for (let j = constraintsShown; j < end; j++) {
        const i = indices ? indices[j] : j;
        const row = createConstraintRow(constraints[i], i);
        newRows.push(row);
        fragment.appendChild(row);
    }
    constraintsList.appendChild(fragment);
    constraintsShown = end;
    // Right-align the bound only when the LHS wraps to more than one line.
    newRows.forEach(maybeCollapseBound);

    if (constraintsShown >= totalCount) {
        showMoreBtn.classList.add('hidden');
    } else {
        showMoreBtn.classList.remove('hidden');
        const remaining = totalCount - constraintsShown;
        showMoreBtn.textContent = 'Show ' + Math.min(BATCH_SIZE, remaining) + ' more of ' + remaining + ' remaining';
    }
}

// If the LHS fits on a single line, drop the right-aligned bound so it sits inline
// right after the coefficients. Kept (right column) only for long constraints that wrap.
function maybeCollapseBound(row, retried) {
    const expr = row.querySelector('.constraint-expr');
    if (!expr) return;
    const lhs = expr.querySelector('.constraint-lhs');
    if (!lhs) return;
    const h = lhs.getBoundingClientRect().height;
    if (h === 0) {
        // Not laid out yet (constraints section may be collapsed); retry once.
        if (!retried) requestAnimationFrame(function() { maybeCollapseBound(row, true); });
        return;
    }
    const lineHeight = parseFloat(getComputedStyle(lhs).lineHeight) || 20;
    if (h <= lineHeight * 1.6) {
        expr.classList.remove('constraint-expr-split');
    }
}

// Keep original-space indices out of the presolved row's variable interactions.
const originalConstraintLookups = new WeakMap();
function linkedOriginalConstraint(idx) {
    if (!isPresolved || !originalModelData || !modelData.original_constraint_names) return null;
    let lookup = originalConstraintLookups.get(originalModelData);
    if (!lookup) {
        lookup = new Map();
        for (const c of originalModelData.constraints) {
            // Duplicate names cannot identify an original row unambiguously.
            if (lookup.has(c.name)) lookup.set(c.name, null);
            else lookup.set(c.name, c);
        }
        originalConstraintLookups.set(originalModelData, lookup);
    }
    const linkedName = modelData.original_constraint_names[idx];
    const name = linkedName == null ? modelData.constraints[idx]?.name : linkedName;
    return lookup.get(name) || null;
}

function diffHeading(verified) {
    return '<div class="presolve-diff-heading">Original → Presolved' +
        (verified ? '' : ' · same-name match, link unverified') +
        '<span class="presolve-diff-legend"><del>removed / previous</del> <ins>added / current</ins></span></div>';
}

function diffBound(value, lower) {
    return value == null || (lower ? value < -INF_THRESHOLD : value > INF_THRESHOLD)
        ? (lower ? '−∞' : '∞') : formatNum(value);
}

function variableDiffHtml(original, current, verified) {
    const properties = [
        ['Name', original.name, current.name],
        ['Lower bound', diffBound(original.lower, true), diffBound(current.lower, true)],
        ['Upper bound', diffBound(original.upper, false), diffBound(current.upper, false)],
        ['Type', original.var_type, current.var_type],
        ['Objective coefficient', formatNum(original.obj), formatNum(current.obj)]
    ];
    return diffHeading(verified) + '<table class="presolve-diff-table"><thead><tr>' +
        '<th>Property</th><th>Original</th><th>Presolved</th></tr></thead><tbody>' +
        properties.map(([label, before, after]) => {
            const changed = before !== after;
            return '<tr><th>' + label + '</th><td>' + (changed ? '<del>' : '') + escapeHtml(before) +
                (changed ? '</del>' : '') + '</td><td>' + (changed ? '<ins>' : '') + escapeHtml(after) +
                (changed ? '</ins>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
}

function constraintDiffHtml(original, current, verified) {
    // Compare terms by original identity, never by indices in different models.
    const identity = t => modelData.original_variable_names?.[t.var_index] ?? t.var_name;
    function coefficients(terms, key) {
        const map = new Map();
        for (const t of terms) map.set(key(t), (map.get(key(t)) || 0) + t.coeff);
        return map;
    }
    const nonlinear = original.expression || current.expression || original.native || current.native;
    const before = nonlinear ? null : coefficients(original.terms, t => t.var_name);
    const after = nonlinear ? null : coefficients(current.terms, identity);
    function mark(text, changed, tag) {
        return changed ? '<' + tag + '>' + escapeHtml(text) + '</' + tag + '>' : escapeHtml(text);
    }
    function equation(c, other, key, tag, isCurrent) {
        if (c.native) return formatNativeRow(c, true);
        const terms = c.expression ? formatNonlinear(c.expression, false, i => isCurrent
            ? modelData.original_variable_names?.[i] ?? modelData.variables[i].name
            : originalModelData.variables[i].name) : c.terms.map((t, i) => {
            const name = key(t);
            const changed = !nonlinear && (!other.has(name) || other.get(name) !== t.coeff);
            const sign = t.coeff < 0 ? '− ' : (i ? '+ ' : '');
            const coeff = Math.abs(t.coeff);
            // Use common original names so SCIP's t_ prefix does not obscure coefficient changes.
            return mark(sign + (coeff === 1 ? '' : formatNum(coeff) + ' ') + name, changed, tag);
        }).join(' ') || '0';
        const counterpart = isCurrent ? original : current;
        const low = diffBound(c.lower, true);
        const high = diffBound(c.upper, false);
        const lowChanged = !nonlinear && low !== diffBound(counterpart.lower, true);
        const highChanged = !nonlinear && high !== diffBound(counterpart.upper, false);
        if (low !== '−∞' && high !== '∞' && c.lower === c.upper) {
            return terms + ' = ' + mark(high, lowChanged || highChanged, tag);
        }
        return (low !== '−∞' ? mark(low + ' ≤', lowChanged, tag) + ' ' : '') + terms +
            (high !== '∞' ? ' ' + mark('≤ ' + high, highChanged, tag) : (low === '−∞' ? ' (free)' : ''));
    }
    const previous = equation(original, after, t => t.var_name, 'del', false);
    const next = equation(current, before, identity, 'ins', true);
    // Compare nonlinear expressions as a whole. A shared variable says
    // nothing about whether the function applied to it changed.
    const changed = nonlinear && previous !== next;
    return diffHeading(verified) +
        '<div class="presolve-diff-line"><span class="presolve-diff-label">− Original</span><span>' +
        (changed ? '<del class="expression-diff">' + previous + '</del>' : previous) + '</span></div>' +
        '<div class="presolve-diff-line"><span class="presolve-diff-label">+ Presolved</span><span>' +
        (changed ? '<ins class="expression-diff">' + next + '</ins>' : next) + '</span></div>';
}

function createConstraintRow(constraint, idx) {
    const row = document.createElement('div');
    row.className = 'constraint-row';
    row.dataset.conIdx = idx;
    if (selectedConIndices.has(idx)) row.classList.add('selected');
    const tags = constraint._tags || [];
    row.dataset.tags = tags.join(',');
    row.style.animationDelay = Math.min(idx - (constraintsShown), 30) * 3 + 'ms';

    const name = document.createElement('span');
    name.className = 'constraint-name constraint-link';
    name.textContent = constraint.name;
    name.dataset.constraintIdx = idx;
    name.addEventListener('click', function () {
        setConstraintVarFilter(idx);
    });

    const tagsContainer = document.createElement('span');
    tagsContainer.className = 'constraint-tags';
    tagsContainer.id = 'constraint-tags-' + idx;
    tagsContainer.hidden = true;
    const tagsToggle = document.createElement('button');
    tagsToggle.className = 'constraint-tags-toggle';
    tagsToggle.type = 'button';
    tagsToggle.textContent = 'tags ' + tags.length;
    tagsToggle.title = 'Show constraint tags';
    tagsToggle.setAttribute('aria-expanded', 'false');
    tagsToggle.setAttribute('aria-controls', tagsContainer.id);
    tagsToggle.addEventListener('click', function(e) {
        e.stopPropagation();
        tagsContainer.hidden = !tagsContainer.hidden;
        tagsToggle.setAttribute('aria-expanded', String(!tagsContainer.hidden));
        tagsToggle.title = tagsContainer.hidden ? 'Show constraint tags' : 'Hide constraint tags';
        tagsToggle.textContent = tagsContainer.hidden ? 'tags ' + tags.length : 'hide tags';
        const expr = row.querySelector('.constraint-expr');
        if (expr) expr.classList.add('constraint-expr-split');
        maybeCollapseBound(row);
    });
    for (const t of tags) {
        const tag = document.createElement('span');
        tag.className = 'constraint-type-tag';
        tag.dataset.type = t;
        tag.textContent = t;
        tagsContainer.appendChild(tag);
    }

    const expr = document.createElement('span');
    expr.className = 'constraint-expr constraint-expr-split';
    const lhsEl = document.createElement('span');
    lhsEl.className = 'constraint-lhs';
    const boundEl = document.createElement('span');
    boundEl.className = 'constraint-bound';
    let lowEl = null;

    if (mathMode && !constraint.native) {
        const parts = formatConstraintLatex(constraint);
        if (parts.low) {
            lowEl = document.createElement('span');
            lowEl.className = 'constraint-lowbound';
            renderKatex(lowEl, parts.low, false);
        }
        renderKatex(lhsEl, parts.lhs, false);
        renderKatex(boundEl, parts.bound, false);
    } else {
        const parts = formatConstraintParts(constraint, idx);
        if (parts.low) {
            lowEl = document.createElement('span');
            lowEl.className = 'constraint-lowbound';
            lowEl.innerHTML = parts.low;
        }
        lhsEl.innerHTML = parts.lhs;
        boundEl.innerHTML = parts.bound;
    }

    if (lowEl) expr.appendChild(lowEl);
    expr.appendChild(lhsEl);
    expr.appendChild(boundEl);
    if (!mathMode && !scipOnlyModel()) applyAggMarkers(row, expr, idx);

    // Single-constraint solve button
    const solveBtn = document.createElement('button');
    solveBtn.className = 'constraint-solve-btn';
    solveBtn.title = 'Solve relaxation with only this constraint';
    solveBtn.textContent = '▶';
    solveBtn.dataset.constraintIdx = idx;
    solveBtn.addEventListener('click', async function(e) {
        e.stopPropagation();
        if (!currentUploadFile) return;
        solveBtn.textContent = '…';
        solveBtn.disabled = true;
        try {
            const result = await API.solveConstraintSubset(currentUploadFile, [idx], true);
            const mipResult = await API.solveConstraintSubset(currentUploadFile, [idx], false);
            solveBtn.textContent = '▶';

            // Show results as a table under the constraint
            let tableEl = row.querySelector('.constraint-solve-table');
            if (tableEl) tableEl.remove();
            tableEl = document.createElement('div');
            tableEl.className = 'constraint-solve-table';

            var lpStatus = result.status || '';
            var mipStatus = mipResult.status || '';
            var lpOk = lpStatus === 'Optimal';
            var mipOk = mipStatus === 'Optimal';

            var header = '<tr><th>Variable</th><th>Type</th>' +
                (lpOk ? '<th>LP value</th>' : '') +
                (mipOk ? '<th>MIP value</th>' : '') + '</tr>';

            // Sort: nonzero values first, then by variable name
            var termsSorted = constraint.terms.slice().sort(function(a, b) {
                var aLp = lpOk ? Math.abs(result.col_values[a.var_index]) : 0;
                var bLp = lpOk ? Math.abs(result.col_values[b.var_index]) : 0;
                var aMip = mipOk ? Math.abs(mipResult.col_values[a.var_index]) : 0;
                var bMip = mipOk ? Math.abs(mipResult.col_values[b.var_index]) : 0;
                var aNz = (aLp > 1e-10 || aMip > 1e-10) ? 0 : 1;
                var bNz = (bLp > 1e-10 || bMip > 1e-10) ? 0 : 1;
                return aNz - bNz;
            });

            var rows = termsSorted.map(function(t) {
                var lpVal = lpOk ? result.col_values[t.var_index] : 0;
                var mipVal = mipOk ? mipResult.col_values[t.var_index] : 0;
                var isZero = Math.abs(lpVal) < 1e-10 && Math.abs(mipVal) < 1e-10;
                if (isZero) return '';
                var isInt = t.var_type === 'integer' || t.var_type === 'binary';
                var lpFrac = isInt && Math.abs(lpVal - Math.round(lpVal)) > 1e-6;
                return '<tr>' +
                    '<td class="var-' + t.var_type + '">' + escapeHtml(t.var_name) + '</td>' +
                    '<td>' + t.var_type + '</td>' +
                    (lpOk ? '<td class="' + (lpFrac ? 'fractional' : '') + '">' + formatNum(lpVal) + '</td>' : '') +
                    (mipOk ? '<td>' + formatNum(mipVal) + '</td>' : '') +
                    '</tr>';
            }).join('');

            var nZero = termsSorted.filter(function(t) {
                var lpVal = lpOk ? Math.abs(result.col_values[t.var_index]) : 0;
                var mipVal = mipOk ? Math.abs(mipResult.col_values[t.var_index]) : 0;
                return lpVal < 1e-10 && mipVal < 1e-10;
            }).length;
            if (nZero > 0) {
                rows += '<tr class="zero-summary"><td colspan="4">' + nZero + ' variables at zero</td></tr>';
            }

            tableEl.innerHTML = '<div class="constraint-solve-summary">' +
                'LP: <strong>' + (lpOk ? formatNum(result.objective_value) : lpStatus) + '</strong>' +
                ' &nbsp; MIP: <strong>' + (mipOk ? formatNum(mipResult.objective_value) : mipStatus) + '</strong></div>' +
                (lpOk || mipOk ? '<table>' + header + rows + '</table>' : '');
            row.appendChild(tableEl);
        } catch (err) {
            solveBtn.textContent = '!';
            solveBtn.title = 'Error: ' + err.message;
        } finally {
            solveBtn.disabled = false;
        }
    });

    // Filter-by-constraint button
    const filterBtn = document.createElement('button');
    filterBtn.className = 'constraint-filter-btn';
    filterBtn.title = 'Show only variables in this constraint';
    filterBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M1 2h14l-5 6v5l-4 2V8z"/></svg>';
    if (activeConstraintVarFilter === idx) filterBtn.classList.add('active');
    filterBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        setConstraintVarFilter(idx);
    });

    row.appendChild(name);
    if (constraint.expression || constraint.native) {
        const badge = document.createElement('span');
        badge.className = 'constraint-type-tag';
        badge.textContent = constraint.native?.handler || 'nonlinear';
        row.appendChild(badge);
    }
    if (!scipOnlyModel()) row.appendChild(solveBtn);
    row.appendChild(filterBtn);
    if (tags.length) row.appendChild(tagsToggle);
    row.appendChild(tagsContainer);
    row.appendChild(expr);
    if (isPresolved) {
        const original = linkedOriginalConstraint(idx);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'constraint-tags-toggle';
        const verified = !!modelData.original_constraint_names?.[idx];
        button.textContent = original && !verified ? 'diff (same name)' : 'diff';
        button.disabled = !original;
        button.title = original ? (verified ? 'Show linked original constraint (before presolve)' :
            'Show original row with the same unique name; SCIP did not retain a direct link') :
            'Original form unavailable: no surviving SCIP link or ambiguous original name';
        button.setAttribute('aria-expanded', 'false');
        row.insertBefore(button, tagsContainer);
        if (original) {
            const detail = document.createElement('div');
            detail.className = 'constraint-original-detail';
            detail.id = 'constraint-original-' + idx;
            detail.hidden = true;
            button.setAttribute('aria-controls', detail.id);
            detail.innerHTML = constraintDiffHtml(original, constraint, verified);
            detail.title = 'Linked original row, not a complete history of presolve reductions';
            button.addEventListener('click', function(e) {
                e.stopPropagation();
                detail.hidden = !detail.hidden;
                button.setAttribute('aria-expanded', String(!detail.hidden));
            });
            row.appendChild(detail);
        }
    }
    return row;
}

// SCIP expressions are stored in postorder. Parenthesize by precedence so
// a signed sum, a product and a power remain distinct in both display modes.
function formatNonlinear(nodes, latex, variableName = null) {
    const times = latex ? ' \\cdot ' : ' · ';
    const number = n => latex ? String(n).replace(/e([+-]?\d+)/, '\\times 10^{$1}') : String(n);
    const parts = [];
    const operand = (i, precedence) => parts[i].precedence < precedence
        ? '(' + parts[i].text + ')' : parts[i].text;
    for (const node of nodes) {
        let text, precedence = 4;
        if (node.Var !== undefined) {
            if (variableName) {
                text = escapeHtml(variableName(node.Var));
            } else {
                const term = { var_index: node.Var, var_type: modelData.variables[node.Var].var_type, coeff: 1 };
                text = latex ? formatTermsLatex([term]) : formatTerms([term]);
            }
        } else if (node.Value !== undefined) {
            text = number(node.Value);
            if (node.Value < 0 || /e/i.test(String(node.Value))) precedence = 2;
        } else if (node.Sum) {
            precedence = 1;
            const { constant, terms } = node.Sum;
            text = constant ? number(constant) : '';
            for (const [a, i] of terms) {
                if (a === 0) continue;
                text += a < 0 ? (text ? ' - ' : '-') : text ? ' + ' : '';
                if (Math.abs(a) !== 1) text += number(Math.abs(a)) + times;
                text += operand(i, 2);
            }
            if (!text) text = '0';
        } else if (node.Product) {
            precedence = 2;
            const { coefficient, factors } = node.Product;
            const values = factors.map(i => operand(i, 2));
            if (coefficient !== 1 || !values.length) values.unshift(number(coefficient));
            text = values.join(times);
        } else if (node.Pow) {
            precedence = 3;
            const { base, exponent } = node.Pow;
            const power = number(exponent);
            text = operand(base, 4) + (latex ? '^{' + power + '}' : '<sup>' + power + '</sup>');
        } else {
            const { op, arg } = node.Unary;
            text = (latex ? '\\operatorname{' + op + '}' : op) + '(' + operand(arg, 0) + ')';
        }
        parts.push({ text, precedence });
    }
    return parts.at(-1).text;
}

// Preserve the handler's operators, order and negations. Only link names
// confirmed by SCIP's support, and escape all other printed model text.
function formatNativeRow(c, compare = false) {
    const byName = new Map(c.terms.map(t => [t.var_name, t]));
    const { handler, text } = c.native;
    const tokens = [...text.matchAll(/<([^<>]+)>(?:\[[BICM]\])?/g)];
    // Parse only SCIP's flat literal lists. Commas inside variable names
    // are part of the token, never operand separators.
    if (handler === 'and' || handler === 'or' || handler === 'logicor') {
        const clause = handler === 'logicor';
        const operands = tokens.slice(clause ? 0 : 1);
        const expected = (clause ? '' : tokens[0]?.[0] + ' == ') +
            handler + '(' + operands.map(m => m[0]).join(',') + ')';
        if (text === expected) {
            const rhs = operands.map(renderLiteral).join(handler === 'and' ? ' ∧ ' : ' ∨ ') ||
                (handler === 'and' ? '1' : '0');
            return clause ? rhs + ' = 1' : renderLiteral(tokens[0]) + ' = ' + rhs;
        }
    }
    function renderLiteral(match) {
        const name = match[1];
        const negated = name.startsWith('~') && !byName.has(name);
        const t = byName.get(negated ? name.slice(1) : name);
        if (!t) return escapeHtml(match[0]);
        const variable = compare ? escapeHtml(t.var_name) : formatTerms([{ ...t, coeff: 1 }]);
        return negated ? '<span class="negated-literal" title="NOT">' + variable + '</span>' : variable;
    }
    const pieces = [];
    let start = 0;
    for (const match of tokens) {
        pieces.push(escapeHtml(text.slice(start, match.index)), renderLiteral(match));
        start = match.index + match[0].length;
    }
    pieces.push(escapeHtml(text.slice(start)));
    return pieces.join('');
}

function formatConstraintParts(c, idx) {
    if (c.native) return { lhs: formatNativeRow(c), bound: '', low: '' };
    const terms = c.terms;
    const lhsHtml = c.expression ? formatNonlinear(c.expression, false) : formatTerms(terms);
    const canGrab = !scipOnlyModel() && !mathMode && idx !== undefined && idx !== null;

    const lowInf = c.lower === null || c.lower < -INF_THRESHOLD;
    const upInf = c.upper === null || c.upper > INF_THRESHOLD;

    // Bound chunk with relation on the right (e.g. "≤ 60"). Grabbed as one unit.
    const wrapRhsChunk = function(side, relSym, num) {
        const inner = '<span class="relation">' + relSym + '</span> <span class="bound-val">' + formatNum(num) + '</span>';
        if (!canGrab) return inner;
        return '<span class="agg-grab agg-rhs" data-side="' + side + '" data-con-idx="' + idx + '">' + inner + '</span>';
    };
    // Bound chunk with relation on the left (ranged rows: "lower ≤ ").
    const wrapLhsChunk = function(side, num, relSym) {
        const inner = '<span class="bound-val">' + formatNum(num) + '</span> <span class="relation">' + relSym + '</span>';
        if (!canGrab) return inner;
        return '<span class="agg-grab agg-rhs" data-side="' + side + '" data-con-idx="' + idx + '">' + inner + '</span>';
    };

    let lowHtml = '';
    let boundHtml;
    if (lowInf && upInf) {
        boundHtml = '<span class="relation">free</span>';
    } else if (!lowInf && !upInf && Math.abs(c.lower - c.upper) < 1e-10) {
        boundHtml = wrapRhsChunk('upper', '=', c.lower);
    } else if (lowInf) {
        boundHtml = wrapRhsChunk('upper', '&le;', c.upper);
    } else if (upInf) {
        boundHtml = wrapRhsChunk('lower', '&ge;', c.lower);
    } else {
        lowHtml = wrapLhsChunk('lower', c.lower, '&le;');
        boundHtml = wrapRhsChunk('upper', '&le;', c.upper);
    }
    return { lhs: lhsHtml, bound: boundHtml, low: lowHtml };
}

function formatConstraint(c, idx) {
    const p = formatConstraintParts(c, idx);
    return (p.low ? '<span class="constraint-lowbound">' + p.low + '</span>' : '')
        + '<span class="constraint-lhs">' + p.lhs + '</span>'
        + '<span class="constraint-bound">' + p.bound + '</span>';
}

function formatTerms(terms) {
    if (terms.length === 0) return '<span class="coeff">0</span>';

    let html = '';
    for (let i = 0; i < terms.length; i++) {
        const t = terms[i];
        const coeff = t.coeff;
        const absCoeff = Math.abs(coeff);
        const sign = coeff < 0 ? '−' : '+';
        const varClass = termVariableClass(t);

        if (i === 0) {
            // First term: show minus sign attached, no plus
            if (coeff < 0) {
                html += '<span class="op">−</span>';
            }
        } else {
            html += ' <span class="op">' + sign + '</span> ';
        }

        if (Math.abs(absCoeff - 1) > 1e-10) {
            html += '<span class="coeff">' + formatNum(absCoeff) + '</span>';
        }

        const v = modelData.variables[t.var_index];
        const lo = v.lower === null || v.lower < -INF_THRESHOLD ? '-∞' : formatNum(v.lower);
        const hi = v.upper === null || v.upper > INF_THRESHOLD ? '∞' : formatNum(v.upper);
        const tooltip = escapeAttr('x' + t.var_index + ' (' + v.name + ') ∈ [' + lo + ', ' + hi + '] · ' + variableTypeTooltip(t.var_type, t.var_index) + ' · obj: ' + formatNum(v.obj));
        html += '<span class="' + varClass + varFracClass(t.var_index) + ' var-hover" data-var="' + t.var_index + '" data-tip="' + tooltip + '"' + varTipLpAttr(t.var_index) + '>x' + t.var_index + '</span>';
    }
    return html;
}

function formatNum(n) {
    if (Number.isInteger(n) || Math.abs(n - Math.round(n)) < 1e-10) {
        return Math.round(n).toString();
    }
    // Up to 6 significant digits, trim trailing zeros
    return parseFloat(n.toPrecision(6)).toString();
}

// ─── Constraint aggregation playground ───────────────────────────────────────
// Grounded in HiGHS's HighsLpAggregator: every row is carried in the implicit
// equation form
//
//     a_r · x − s_r = 0,        s_r ∈ [rowLower_r, rowUpper_r]
//
// where s_r is the row's slack (its activity). Aggregating rows with signed
// weights λ_r gives
//
//     (Σ λ_r a_r) · x = Σ λ_r s_r.
//
// The right-hand side is a linear combination of slacks with known bounds, so
// it is an interval [L, U]. Reading the finite ends of that interval yields the
// valid inequalities  Σ λ a · x ≤ U  and/or  Σ λ a · x ≥ L  (an equality when
// L == U). No row is ever "stuck" on one side: the sign of λ_r alone decides
// which end of s_r's interval is used, and equality rows (s fixed) can be used
// in either direction. This mirrors HiGHS's `HighsLpAggregator::addRow` and the
// slack-bound substitution in `HighsTransformedLp::transform`.

const aggState = {
    terms: new Map(),     // string key -> { scale: signed λ, side, syntheticConstraint? }
    globalScale: 1,       // multiplier applied to the whole aggregate
    cgApplied: false,     // true → display floor/ceil of coeffs and rhs
    mirApplied: false,    // true → display MIR-rounded form (mutex with cgApplied)
    displaySide: 'upper', // which finite end of [L,U] to show: 'upper' (≤) | 'lower' (≥)
    complemented: new Set(), // substitute x → (ub − x)  [requires finite upper]
    shifted: new Set()       // substitute x → (x − lb)  [mutually exclusive with complement]
};

// Saved "derived" inequalities — snapshots of past aggregations that can be
// grabbed and re-aggregated into new rows. Keyed by a stable id, referenced
// in aggState.terms by the key `'s:' + id`.
const savedInequalities = new Map();  // id -> { id, name, terms, lower, upper }
let savedIdCounter = 0;
const savedListEl = document.getElementById('saved-list');

// Look up a constraint-like object by map key: 's:<id>' for saved inequalities,
// numeric string for real model constraints.
function resolveConstraint(key) {
    const s = String(key);
    if (s.startsWith('s:')) {
        const id = parseInt(s.slice(2), 10);
        return savedInequalities.get(id);
    }
    return modelData ? modelData.constraints[s] : undefined;
}
let aggPanelEl = null;

// Slack bounds of a row: s ∈ [lower, upper], with ±∞ for missing bounds.
function rowSlackBounds(c) {
    const lowInf = c.lower === null || c.lower < -INF_THRESHOLD;
    const upInf = c.upper === null || c.upper > INF_THRESHOLD;
    return {
        lower: lowInf ? -Infinity : c.lower,
        upper: upInf ? Infinity : c.upper,
    };
}

function onGrab(conIdx, side) {
    const key = String(conIdx);
    const c = resolveConstraint(key);
    if (!c) return;
    const sb = rowSlackBounds(c);
    if (!isFinite(sb.lower) && !isFinite(sb.upper)) return;  // free row: nothing to bound

    if (aggState.terms.has(key)) {
        aggState.terms.delete(key);  // re-grab toggles the row off
    } else {
        // Pick the sign that keeps the aggregate's finite side finite. The user
        // can still override it by typing a different signed weight.
        aggState.terms.set(key, { scale: preferredContributionScale(c), side: side });
    }
    refreshAllAggMarkers();
    renderAggPanel();
}

// Signed slack contribution of a row with weight `mult`.
function slackIntervalContribution(c, mult) {
    const sb = rowSlackBounds(c);
    if (mult > 0) return { lower: mult * sb.lower, upper: mult * sb.upper };
    return { lower: mult * sb.upper, upper: mult * sb.lower };
}

// Default weight sign for a newly grabbed row: keep whichever side of the
// current slack interval is finite (the old auto-negation, but now explicit and
// editable). Falls back to +1 when both sides are finite or the interval is free.
function preferredContributionScale(c, cur) {
    if (!cur) cur = combineAggregate();
    const hasLower = isFinite(cur.lower);
    const hasUpper = isFinite(cur.upper);
    const sb = rowSlackBounds(c);
    const rowHasLower = isFinite(sb.lower);
    const rowHasUpper = isFinite(sb.upper);
    if (hasUpper && !hasLower) {
        return (rowHasLower && !rowHasUpper) ? -1 : 1;
    }
    if (hasLower && !hasUpper) {
        return (rowHasUpper && !rowHasLower) ? -1 : 1;
    }
    return 1;
}

function clearAggregation() {
    aggState.terms.clear();
    aggState.globalScale = 1;
    aggState.cgApplied = false;
    aggState.mirApplied = false;
    aggState.displaySide = 'upper';
    aggState.complemented.clear();
    aggState.shifted.clear();
    refreshAllAggMarkers();
    renderAggPanel();
}

// Called whenever the underlying model changes (file upload, presolve toggle,
// random instance). Clears aggregation state AND the saved inequalities list,
// since saved rows reference variable indices that may no longer be valid.
function resetPlaygroundState() {
    if (typeof resetTableau === 'function') resetTableau();
    if (typeof closeZeroOutMenu === 'function') closeZeroOutMenu();
    clearAggregation();
    if (typeof clearConstraintSelection === 'function') clearConstraintSelection();
    if (savedInequalities) savedInequalities.clear();
    savedIdCounter = 0;
    if (typeof renderSavedList === 'function') renderSavedList();
}

// Clear all constraint/variable filters and the filter input elements.
// Does not re-render — callers typically re-render the whole model anyway.
function resetConstraintFilters() {
    resetFractionalFilter();
    activeTypeFilter.clear();
    activeVarFilter.clear();
    typeFilterOp = 'or';
    varFilterOp = 'and';
    filteredConIndices = null;
    filteredVarIndices = null;
    activeConNameFilter = '';
    activeVarNameFilter = '';
    activeNzFilterValue = null;
    activeNzFilterOp = '<=';
    activeComponentFilter = null;
    activeConstraintVarFilter = null;
    filterGroups = [];
    negatedFilterIds.clear();
    topLevelOp = 'and';
    selectedGroupIds = new Set();
    selectedChipIds = new Set();
    const cnf = document.getElementById('con-name-filter');
    if (cnf) cnf.value = '';
    const cnz = document.getElementById('con-nz-filter');
    if (cnz) cnz.value = '';
    const cnzo = document.getElementById('con-nz-op');
    if (cnzo) cnzo.value = '<=';
    const vnf = document.getElementById('var-name-filter');
    if (vnf) vnf.value = '';
    ['component-filter-banner', 'constraint-var-filter-banner'].forEach(function(id) {
        const banner = document.getElementById(id);
        if (banner) banner.classList.add('hidden');
    });
    document.querySelectorAll('.type-tag.active').forEach(function(tag) { tag.classList.remove('active'); });
    document.querySelectorAll('.var-highlight-persist').forEach(function(v) { v.classList.remove('var-highlight-persist'); });
    updateFilterPill();
}

// Pick the canonical-direction bound side for a row: `upper` for ≤ / equality,
// `lower` for ≥, null for free or ranged (ambiguous).
function canonicalSide(c) {
    const lowInf = c.lower === null || c.lower < -INF_THRESHOLD;
    const upInf = c.upper === null || c.upper > INF_THRESHOLD;
    if (lowInf && upInf) return null;
    if (!lowInf && !upInf && Math.abs(c.lower - c.upper) >= 1e-10) return null;  // ranged
    if (lowInf) return 'upper';   // expr ≤ upper
    if (upInf) return 'lower';    // expr ≥ lower
    return 'upper';               // equality
}

// Bulk-add every currently visible (filtered) constraint to the aggregation.
// Each new row gets the default sign that keeps the aggregate's finite side
// finite. Skips free rows and already-included rows.
function addAllVisibleToAggregation() {
    if (!modelData) return;
    const indices = filteredConIndices || modelData.constraints.map(function(_, i) { return i; });
    addIndicesToAggregation(indices);
}

// Add a specific list of constraint indices to the current aggregation. Keeps a
// running slack interval so the preferred sign stays O(1) per row. Returns the
// number of rows actually added.
function addIndicesToAggregation(indices) {
    if (!modelData || !indices || indices.length === 0) return 0;

    let added = 0;
    // Maintain the running slack interval so the preferred sign stays O(1) per row.
    const cur = combineAggregate();
    const g = (typeof aggState.globalScale === 'number' && aggState.globalScale >= 0) ? aggState.globalScale : 1;
    for (let i = 0; i < indices.length; i++) {
        const idx = indices[i];
        const key = String(idx);
        if (aggState.terms.has(key)) continue;
        const c = modelData.constraints[idx];
        if (!c) continue;
        const sb = rowSlackBounds(c);
        if (!isFinite(sb.lower) && !isFinite(sb.upper)) continue;  // free row
        const scale = preferredContributionScale(c, cur);
        aggState.terms.set(key, { scale: scale, side: canonicalSide(c) || 'upper' });
        const contrib = slackIntervalContribution(c, g * scale);
        cur.lower += contrib.lower;
        cur.upper += contrib.upper;
        added++;
    }
    if (added === 0) return 0;
    refreshAllAggMarkers();
    renderAggPanel();
    return added;
}

// ── Drag-to-aggregate constraints ───────────────────────────────────────────
// A plain click toggles one row in the current aggregation; press and drag
// sweeps a rubber-band block of rows and adds them to the aggregation on
// release. There is no separate "aggregate" step.

function applyConstraintSelectionClasses() {
    if (!constraintsList) return;
    constraintsList.querySelectorAll('.constraint-row').forEach(function(row) {
        const idx = parseInt(row.dataset.conIdx, 10);
        row.classList.toggle('selected', selectedConIndices.has(idx));
    });
}

function clearConstraintSelection() {
    selectedConIndices.clear();
    applyConstraintSelectionClasses();
}

// Add a set of rows to the aggregation, revealing the panel if it was empty.
function _commitRowsToAggregation(hits) {
    if (!hits || hits.size === 0) return;
    const wasEmpty = aggState.terms.size === 0;
    const indices = Array.from(hits).filter(function(i) { return !isNaN(i); }).sort(function(a, b) { return a - b; });
    const added = addIndicesToAggregation(indices);
    if (added > 0 && wasEmpty && aggPanelEl) {
        aggPanelEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
}

// Click: toggle this row in the aggregation (add if absent, remove if present).
function _toggleRowAggregation(idx) {
    const c = modelData && modelData.constraints[idx];
    if (!c) return;
    const wasEmpty = aggState.terms.size === 0;
    const wasIn = aggState.terms.has(String(idx));
    onGrab(idx, canonicalSide(c) || 'upper');
    if (!wasIn && wasEmpty && aggState.terms.size > 0 && aggPanelEl) {
        aggPanelEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
}

// Elements that keep their own click/drag behaviour instead of starting a sweep.
const CON_SELECT_EXCLUDE = '.agg-grab, .var-hover, .constraint-link, button, input, select, a, .constraint-tags, .constraint-solve-table';
const CON_MARQUEE_THRESHOLD_SQ = 16;  // 4px before a click becomes a drag
let _conMarquee = null;   // { startPageX, startPageY, lastPageX, lastPageY, idx, active, hits }
let _conMarqueeEl = null; // floating selection rectangle

// Marquee geometry is tracked in page coordinates so auto-scrolling during a
// sweep extends the selection instead of sliding the anchor out from under it.
function _marqueePageRect(m) {
    return {
        left: Math.min(m.startPageX, m.lastPageX),
        right: Math.max(m.startPageX, m.lastPageX),
        top: Math.min(m.startPageY, m.lastPageY),
        bottom: Math.max(m.startPageY, m.lastPageY),
    };
}

function _marqueeHits(m) {
    const r = _marqueePageRect(m);
    const sx = window.scrollX;
    const sy = window.scrollY;
    const hits = new Set();
    constraintsList.querySelectorAll('.constraint-row').forEach(function(row) {
        const rr = row.getBoundingClientRect();
        const left = rr.left + sx;
        const right = rr.right + sx;
        const top = rr.top + sy;
        const bottom = rr.bottom + sy;
        if (bottom >= r.top && top <= r.bottom && right >= r.left && left <= r.right) {
            hits.add(parseInt(row.dataset.conIdx, 10));
        }
    });
    return hits;
}

function _previewMarqueeSelection(m) {
    m.hits = _marqueeHits(m);
    constraintsList.querySelectorAll('.constraint-row').forEach(function(row) {
        row.classList.toggle('selected', m.hits.has(parseInt(row.dataset.conIdx, 10)));
    });
}

function _updateMarqueeOverlay(m) {
    if (!_conMarqueeEl) return;
    const r = _marqueePageRect(m);
    _conMarqueeEl.style.left = (r.left - window.scrollX) + 'px';
    _conMarqueeEl.style.top = (r.top - window.scrollY) + 'px';
    _conMarqueeEl.style.width = (r.right - r.left) + 'px';
    _conMarqueeEl.style.height = (r.bottom - r.top) + 'px';
}

function _endConMarquee(commit) {
    const m = _conMarquee;
    if (!m) return;
    _conMarquee = null;
    document.body.classList.remove('con-marquee-active');
    if (_conMarqueeEl) { _conMarqueeEl.remove(); _conMarqueeEl = null; }

    if (m.active) {
        // Released after a sweep — fold the swept rows straight into the aggregate.
        if (commit) _commitRowsToAggregation(_marqueeHits(m));
        clearConstraintSelection();
    } else if (commit) {
        // No movement — treat it as a click.
        _toggleRowAggregation(m.idx);
    }
}

if (constraintsList) {
    constraintsList.addEventListener('pointerdown', function(e) {
        if (scipOnlyModel()) return;
        if (e.button !== 0) return;
        if (e.target.closest(CON_SELECT_EXCLUDE)) return;
        const row = e.target.closest('.constraint-row');
        if (!row || !constraintsList.contains(row)) return;
        const idx = parseInt(row.dataset.conIdx, 10);
        if (isNaN(idx)) return;
        e.preventDefault();  // don't start a native text selection while sweeping
        _conMarquee = {
            startPageX: e.clientX + window.scrollX,
            startPageY: e.clientY + window.scrollY,
            lastPageX: e.clientX + window.scrollX,
            lastPageY: e.clientY + window.scrollY,
            idx: idx,
            active: false,
            hits: new Set(),
        };
    });
}

document.addEventListener('pointermove', function(e) {
    const m = _conMarquee;
    if (!m) return;
    m.lastPageX = e.clientX + window.scrollX;
    m.lastPageY = e.clientY + window.scrollY;
    if (!m.active) {
        const dx = m.lastPageX - m.startPageX;
        const dy = m.lastPageY - m.startPageY;
        if (dx * dx + dy * dy < CON_MARQUEE_THRESHOLD_SQ) return;
        m.active = true;
        document.body.classList.add('con-marquee-active');
        _conMarqueeEl = document.createElement('div');
        _conMarqueeEl.className = 'con-marquee';
        document.body.appendChild(_conMarqueeEl);
    }
    _updateMarqueeOverlay(m);
    _previewMarqueeSelection(m);
});

document.addEventListener('pointerup', function() { _endConMarquee(true); });
document.addEventListener('pointercancel', function() { _endConMarquee(false); });

// Show the other finite end of the aggregate's slack interval. This is the
// analogue of HiGHS's `negate` flag: it displays the same aggregation multiplied
// by −1, so it never changes the contributors' weights.
function cycleAggDisplaySide() {
    const combined = combineAggregate();
    if (!isFinite(combined.lower) || !isFinite(combined.upper)) return;
    if (Math.abs(combined.upper - combined.lower) < 1e-9) return;  // equality
    aggState.displaySide = aggState.displaySide === 'upper' ? 'lower' : 'upper';
    aggState.cgApplied = false;
    aggState.mirApplied = false;
    refreshAllAggMarkers();
    renderAggPanel();
}

// Combine the contributed rows in the form  Σ λ_r (a_r·x − s_r) = 0.
// Returns the activity coefficients plus the interval [lower, upper] of the
// slack combination Σ λ_r s_r (which is also the interval of the activity).
function combineAggregate() {
    const coefByVar = new Map();
    let lower = 0;
    let upper = 0;
    const g = (typeof aggState.globalScale === 'number' && aggState.globalScale >= 0) ? aggState.globalScale : 1;
    // Keep shared row activities shared: combine B^-1 source multipliers before
    // substituting their bounds, so cancellation across tableau/model rows works.
    const contributions = new Map();
    function contribute(key, c, scale) {
        const previous = contributions.get(key);
        if (previous) previous.scale += scale;
        else contributions.set(key, {c: c, scale: scale});
    }
    for (const [key, term] of aggState.terms) {
        const c = term.syntheticConstraint || resolveConstraint(key);
        if (c.tableauSources) {
            for (const source of c.tableauSources) {
                const modelIndex = source.model_index === undefined ? source.index : source.model_index;
                const mapped = source.model_scale != null && modelIndex != null && !!modelData.constraints[modelIndex];
                const saved = source.saved_id == null ? null : savedInequalities.get(source.saved_id);
                const rowSignature = row => JSON.stringify([row.lower, row.upper, row.terms.map(t => [t.var_index,t.coeff])]);
                const savedMapped = source.model_scale != null && saved && source.cut_row
                    && rowSignature(saved) === rowSignature(source.cut_row);
                contribute(mapped ? String(modelIndex) : savedMapped ? 's:' + source.saved_id
                    : 'lp-source:' + JSON.stringify(source.aggregation_row),
                    mapped ? modelData.constraints[modelIndex] : savedMapped ? saved : source.aggregation_row,
                    term.scale * source.coeff * (mapped || savedMapped ? source.model_scale : 1));
            }
        } else contribute(key, c, term.scale);
    }
    for (const {c, scale} of contributions.values()) {
        const mult = g * scale;
        if (Math.abs(mult) < 1e-15) continue;
        for (const t of c.terms) {
            const prev = coefByVar.get(t.var_index);
            if (prev) {
                prev.coeff += mult * t.coeff;
            } else {
                coefByVar.set(t.var_index, { var_index: t.var_index, coeff: mult * t.coeff, var_type: t.var_type, var_name: t.var_name });
            }
        }
        // mult > 0 reads the upper end of s_r for the upper bound and the lower
        // end for the lower bound; a negative mult swaps them.
        const sb = rowSlackBounds(c);
        if (mult > 0) {
            lower += mult * sb.lower;
            upper += mult * sb.upper;
        } else {
            lower += mult * sb.upper;
            upper += mult * sb.lower;
        }
    }
    // Apply complement substitutions x → (ub − x): coef flips and the whole
    // interval shifts by `−coef·ub`. Binary is the ub=1 special case; any
    // variable with a finite upper bound can be complemented the same way.
    for (const varIdx of aggState.complemented) {
        const info = coefByVar.get(varIdx);
        if (!info) continue;
        const v = modelData.variables[varIdx];
        if (!v) continue;
        const ub = v.upper;
        if (ub === null || ub > INF_THRESHOLD) continue;  // no finite upper → can't complement
        lower -= info.coeff * ub;
        upper -= info.coeff * ub;
        info.coeff = -info.coeff;
        info.complemented = true;
        info.complementUb = ub;
    }
    // Apply shifts x → (x − lb): coef unchanged, interval shifts by `−coef·lb`.
    // Mutually exclusive with complement per variable.
    for (const varIdx of aggState.shifted) {
        if (aggState.complemented.has(varIdx)) continue;
        const info = coefByVar.get(varIdx);
        if (!info) continue;
        const v = modelData.variables[varIdx];
        if (!v) continue;
        const lb = v.lower;
        if (lb === null || lb < -INF_THRESHOLD) continue;
        lower -= info.coeff * lb;
        upper -= info.coeff * lb;
        info.shifted = true;
        info.shiftLb = lb;
    }
    const terms = [];
    for (const info of coefByVar.values()) {
        if (Math.abs(info.coeff) > 1e-10) terms.push(info);
    }
    terms.sort(function(a, b) { return a.var_index - b.var_index; });
    return { terms: terms, lower: lower, upper: upper };
}

// Which end of the slack interval [L, U] is currently shown. 'eq' when both
// ends coincide; null when neither end is finite (the aggregation is then a
// free equation and cannot be read as an inequality without more rows).
function aggregateDisplaySide(combined) {
    const hasLower = isFinite(combined.lower);
    const hasUpper = isFinite(combined.upper);
    const scale = Math.max(1, Math.abs(combined.lower), Math.abs(combined.upper));
    if (hasLower && hasUpper && Math.abs(combined.upper - combined.lower) <= 1e-9 * scale) return 'eq';
    if (hasUpper && hasLower) return aggState.displaySide === 'lower' ? 'lower' : 'upper';
    if (hasUpper) return 'upper';
    if (hasLower) return 'lower';
    return null;
}

// Display variant: applies CG/MIR strengthening on top of combineAggregate.
// CG: for `Σ a_i x_i ≤ U` with x_i ∈ ℤ_{≥0}, `Σ ⌊a_i⌋ x_i ≤ ⌊U⌋` is valid.
// For the ≥ end, ceil instead of floor. Only the rounded end stays valid, so the
// other end is opened up.
function combineDisplay() {
    const r = combineAggregate();
    if (aggState.cgApplied) return applyCgRounding(r);
    if (aggState.mirApplied) return applyMirRounding(r);
    return r;
}

function _copyTermMeta(t, coeff) {
    return {
        var_index: t.var_index,
        coeff: coeff,
        var_type: t.var_type,
        var_name: t.var_name,
        complemented: t.complemented,
        complementUb: t.complementUb,
        shifted: t.shifted,
        shiftLb: t.shiftLb,
    };
}

function applyCgRounding(r) {
    const side = aggregateDisplaySide(r);
    if (side !== 'upper' && side !== 'lower' && side !== 'eq') return r;
    const round = side === 'lower' ? Math.ceil : Math.floor;
    const rounded = [];
    for (const t of r.terms) {
        const c = round(t.coeff);
        if (Math.abs(c) > 1e-10) rounded.push(_copyTermMeta(t, c));
    }
    if (side === 'lower') return { terms: rounded, lower: round(r.lower), upper: Infinity };
    return { terms: rounded, lower: -Infinity, upper: round(r.upper) };
}

// Standard MIR (≤ case): given `Σ aᵢ xᵢ + Σ cⱼ yⱼ ≤ b` with all vars ≥ 0,
// yield `Σ a'ᵢ xᵢ + Σ c'ⱼ yⱼ ≤ ⌊b⌋` where, with f = frac(b) and ϕ = 1/(1−f):
//   integer:     a'ᵢ = ⌊aᵢ⌋ + max(0, (frac(aᵢ) − f) · ϕ)
//   continuous:  positive coefs → 0 (relaxed); negative coefs → cⱼ · ϕ.
// Follows HiGHS HighsCutGeneration.cpp lines 690–717 with δ = 1.
function applyMirRounding(r) {
    const b = r.upper;
    if (!isFinite(b)) return r;
    const bFloor = Math.floor(b);
    const f0 = b - bFloor;
    if (f0 < 1e-9 || f0 > 1 - 1e-9) {
        // No fractional rhs → MIR produces the same inequality.
        return { terms: r.terms, lower: -Infinity, upper: bFloor };
    }
    const phi = 1 / (1 - f0);
    const rounded = [];
    for (const t of r.terms) {
        const isInt = t.var_type === 'integer' || t.var_type === 'binary';
        let newCoef;
        if (isInt) {
            const a = t.coeff;
            const aFloor = Math.floor(a);
            const fj = a - aFloor;
            newCoef = aFloor + (fj > f0 + 1e-12 ? (fj - f0) * phi : 0);
        } else if (t.coeff < 0) {
            newCoef = t.coeff * phi;
        } else {
            newCoef = 0;  // positive continuous coefs are relaxed
        }
        if (Math.abs(newCoef) > 1e-10) rounded.push(_copyTermMeta(t, newCoef));
    }
    return { terms: rounded, lower: -Infinity, upper: bFloor };
}

// Evaluate the displayed aggregate at the current LP solution. Returns null
// when there's no LP solution, no aggregate, or any variable value is missing.
function evalAggregateAtLp(combined) {
    if (!lpSolution || !lpSolution.col_values || aggState.terms.size === 0) return null;
    if (!combined || combined.terms.length === 0) return null;
    const side = aggregateDisplaySide(combined);
    if (!side) return null;
    let lhsVal = 0;
    let normSq = 0;
    for (const t of combined.terms) {
        const x = lpSolution.col_values[t.var_index];
        if (x === undefined) return null;
        // Displayed form may use complemented variable (ub − x).
        const v = t.complemented
            ? ((t.complementUb !== undefined ? t.complementUb : 0) - x)
            : x;
        lhsVal += t.coeff * v;
        normSq += t.coeff * t.coeff;
    }
    let bound, slack, violated;
    if (side === 'upper') {
        bound = combined.upper;
        slack = bound - lhsVal;
        violated = slack < -1e-9;
    } else if (side === 'lower') {
        bound = combined.lower;
        slack = lhsVal - bound;
        violated = slack < -1e-9;
    } else {
        bound = combined.upper;
        slack = -Math.abs(lhsVal - bound);
        violated = Math.abs(lhsVal - bound) > 1e-9;
    }
    const norm = Math.sqrt(normSq);
    // Efficacy = |violation| / ‖a‖₂ — Euclidean distance from the LP point to
    // the hyperplane. Only meaningful for violated cuts.
    const efficacy = (violated && norm > 1e-12) ? (Math.abs(slack) / norm) : null;
    return { lhsVal: lhsVal, bound: bound, side: side, slack: slack, violated: violated, efficacy: efficacy };
}

function formatViolationLine(evalRes) {
    if (!evalRes) return '';
    const rel = evalRes.side === 'upper' ? '&le;' : evalRes.side === 'lower' ? '&ge;' : '=';
    let status;
    if (evalRes.side === 'eq') {
        const off = Math.abs(evalRes.lhsVal - evalRes.bound);
        status = off <= 1e-9
            ? '<span class="agg-slack">holds</span>'
            : '<span class="agg-violated">off by ' + formatNum(off) + '</span>';
    } else {
        const mag = Math.abs(evalRes.slack);
        if (evalRes.violated) {
            const effTxt = evalRes.efficacy !== null
                ? ' <span class="agg-efficacy" title="Efficacy = violation / ‖a‖₂">eff ' + formatNum(evalRes.efficacy) + '</span>'
                : '';
            status = '<span class="agg-violated">violated by ' + formatNum(mag) + '</span>' + effTxt;
        } else {
            status = '<span class="agg-slack">slack ' + formatNum(mag) + '</span>';
        }
    }
    return '<div class="agg-violation">'
        + '<span class="agg-violation-label">@ LP:</span> '
        + '<span class="agg-violation-val">' + formatNum(evalRes.lhsVal) + '</span> '
        + '<span class="relation">' + rel + '</span> '
        + '<span class="agg-violation-val">' + formatNum(evalRes.bound) + '</span> '
        + status
        + '</div>';
}

function aggregateIsCgEligible() {
    if (aggState.terms.size === 0) return false;
    const combined = combineAggregate();
    if (combined.terms.length === 0) return false;
    const side = aggregateDisplaySide(combined);
    if (side !== 'upper' && side !== 'lower' && side !== 'eq') return false;
    for (const t of combined.terms) {
        if (t.var_type !== 'integer' && t.var_type !== 'binary') return false;
        // Complemented or shifted vars have effective lower 0 after transform.
        if (t.complemented || t.shifted) continue;
        const v = modelData.variables[t.var_index];
        if (v.lower === null || v.lower < -1e-12) return false;
    }
    return true;
}

// MIR needs every (displayed) variable to have effective lower bound 0 and the
// aggregate shown in its ≤ form. Integer and continuous vars are both allowed.
function aggregateIsMirEligible() {
    if (aggState.terms.size === 0) return false;
    const combined = combineAggregate();
    if (combined.terms.length === 0) return false;
    if (aggregateDisplaySide(combined) !== 'upper'
        && aggregateDisplaySide(combined) !== 'eq') return false;
    for (const t of combined.terms) {
        if (t.complemented || t.shifted) continue;
        const v = modelData.variables[t.var_index];
        if (v.lower === null) return false;
        if (Math.abs(v.lower) > 1e-9) return false;  // not at 0 → not eligible
    }
    return true;
}

function applyAggMarkers(row, expr, idx) {
    const key = String(idx);
    if (!aggState.terms.has(key)) return;
    const term = aggState.terms.get(key);
    row.classList.add('agg-contributing');
    const handle = expr.querySelector('.agg-grab[data-side="' + term.side + '"]');
    if (handle) {
        handle.classList.add('agg-grabbed');
        handle.dataset.aggScalar = aggScalarLabel(term);
    }
}

function aggScalarLabel(term) {
    if (Math.abs(term.scale - 1) < 1e-10) return '×1';
    return '×' + formatNum(term.scale);
}

function refreshAllAggMarkers() {
    // Clear all prior agg markers, then re-apply from state.
    const roots = [constraintsList];
    if (savedListEl) roots.push(savedListEl);
    for (const r of roots) {
        r.querySelectorAll('.agg-contributing').forEach(function(el) { el.classList.remove('agg-contributing'); });
        r.querySelectorAll('.agg-grabbed').forEach(function(el) {
            el.classList.remove('agg-grabbed');
            delete el.dataset.aggScalar;
        });
    }
    for (const [key, term] of aggState.terms) {
        if (term.syntheticConstraint) continue;  // bound substitution — no DOM row
        const isSaved = String(key).startsWith('s:');
        const root = isSaved ? savedListEl : constraintsList;
        if (!root) continue;
        const selector = (isSaved ? '.saved-row' : '.constraint-row') + '[data-con-idx="' + key + '"]';
        const row = root.querySelector(selector);
        if (!row) continue;
        row.classList.add('agg-contributing');
        const handle = row.querySelector('.agg-grab[data-side="' + term.side + '"]');
        if (handle) {
            handle.classList.add('agg-grabbed');
            handle.dataset.aggScalar = aggScalarLabel(term);
        }
    }
}

// ── Saved-inequalities panel ─────────────────────────────────────────────────

function saveCurrentAggregate() {
    if (aggState.terms.size === 0 || !modelData) return;
    const combined = combineDisplay();
    if (combined.terms.length === 0) return;
    if (!aggregateDisplaySide(combined)) return;  // free equation: nothing to save
    const id = savedIdCounter++;
    const name = 'derived_' + (savedInequalities.size + 1);

    // Undo any complement/shift transforms before storing so the saved row is
    // expressed in the original variables. The display bounds satisfy
    // B_display = B_original + shift, so the original bounds are B_display − shift.
    let shift = 0;
    const savedTerms = combined.terms.map(function(t) {
        let coeff = t.coeff;
        if (t.complemented) {
            const U = t.complementUb !== undefined ? t.complementUb : 0;
            shift += t.coeff * U;
            coeff = -t.coeff;
        } else if (t.shifted) {
            const L = t.shiftLb !== undefined ? t.shiftLb : 0;
            shift -= t.coeff * L;
        }
        return { var_index: t.var_index, coeff: coeff, var_type: t.var_type, var_name: t.var_name };
    });

    const saved = {
        id: id,
        name: name,
        terms: savedTerms,
        lower: isFinite(combined.lower) ? combined.lower - shift : null,
        upper: isFinite(combined.upper) ? combined.upper - shift : null,
        tableauProvenance: Array.from(aggState.terms, function([key, term]) {
            const source = term.syntheticConstraint || resolveConstraint(key);
            return source && (source.tableauSources || source.tableauProvenance) ? {
                name: source.name, weight: term.scale * aggState.globalScale,
                scope: source.tableauScope, sources: source.tableauSources,
                parents: source.tableauProvenance,
            } : null;
        }).filter(Boolean),
    };
    savedInequalities.set(id, saved);
    renderSavedList();
}

function deleteSavedInequality(id) {
    const key = 's:' + id;
    if (aggState.terms.has(key)) aggState.terms.delete(key);
    savedInequalities.delete(id);
    renderSavedList();
    refreshAllAggMarkers();
    renderAggPanel();
}

// Violation of a saved row at the current LP solution.
//   For a ≤ b cut: violation = a·x* − b   (positive ⇒ separates x*).
//   For a ≥ b cut: violation = b − a·x*.
//   Two-sided rows: the larger of the two.
// Efficacy is the Euclidean distance from x* to the cut hyperplane:
// violation / ‖a‖₂. Returns null when no LP solution is loaded.
function computeCutMetrics(saved) {
    if (!lpSolution || !lpSolution.col_values) return null;
    const cv = lpSolution.col_values;
    let dot = 0;
    let normSq = 0;
    for (const t of saved.terms) {
        const x = cv[t.var_index];
        if (x === undefined) return null;
        dot += t.coeff * x;
        normSq += t.coeff * t.coeff;
    }
    if (normSq === 0) return null;
    let viol = -Infinity;
    if (saved.upper != null) viol = Math.max(viol, dot - saved.upper);
    if (saved.lower != null) viol = Math.max(viol, saved.lower - dot);
    if (!isFinite(viol)) return null;
    const eff = viol / Math.sqrt(normSq);
    return { violation: viol, efficacy: eff };
}

// Separator-filter chips: null ⇒ show all; otherwise a Set of separator
// names (with the empty string standing in for "no separator", i.e. user
// aggregates and HiGHS cuts).
let savedSeparatorFilter = null;

function renderSavedList() {
    if (!savedListEl) return;
    if (savedInequalities.size === 0) {
        savedListEl.classList.add('hidden');
        savedListEl.innerHTML = '';
        savedSeparatorFilter = null;
        return;
    }
    savedListEl.classList.remove('hidden');

    // Histogram by separator. Empty string = no separator info.
    const sepaHist = new Map();
    for (const s of savedInequalities.values()) {
        const k = s.separator || '';
        sepaHist.set(k, (sepaHist.get(k) || 0) + 1);
    }
    // Drop stale filter entries that no longer correspond to any cut.
    if (savedSeparatorFilter) {
        for (const k of Array.from(savedSeparatorFilter)) {
            if (!sepaHist.has(k)) savedSeparatorFilter.delete(k);
        }
        if (savedSeparatorFilter.size === 0) savedSeparatorFilter = null;
    }

    const sepaKeys = Array.from(sepaHist.keys()).sort();
    const showFilter = sepaKeys.length > 1
        || (sepaKeys.length === 1 && sepaKeys[0] !== ''); // skip when only user aggregates

    const isVisible = (saved) => {
        if (!savedSeparatorFilter) return true;
        return savedSeparatorFilter.has(saved.separator || '');
    };
    const visibleCount = Array.from(savedInequalities.values()).filter(isVisible).length;

    const canResolve = !!currentUploadFile && visibleCount > 0;
    const resolveTitle = 'Resolve LP relaxation with the visible cuts added';
    let html = '<div class="saved-list-header">'
        + '<span>Saved inequalities</span>'
        + '<button class="saved-resolve-btn" ' + (canResolve ? '' : 'disabled') + ' title="' + resolveTitle + '">Resolve LP (+' + visibleCount + ' cuts)</button>'
        + '</div>';

    if (showFilter) {
        const allSelected = !savedSeparatorFilter;
        html += '<div class="saved-filter-row">';
        html += '<button class="saved-filter-chip ' + (allSelected ? 'active' : '') + '" data-sepa="__all__">All (' + savedInequalities.size + ')</button>';
        for (const k of sepaKeys) {
            const label = k || 'other';
            const active = !allSelected && savedSeparatorFilter.has(k);
            html += '<button class="saved-filter-chip ' + (active ? 'active' : '') + '" data-sepa="' + escapeHtml(k) + '">'
                + escapeHtml(label) + ' (' + sepaHist.get(k) + ')</button>';
        }
        html += '</div>';
    }

    for (const saved of savedInequalities.values()) {
        if (!isVisible(saved)) continue;
        const key = 's:' + saved.id;
        const expr = formatConstraint(saved, key);
        const m = computeCutMetrics(saved);
        let metricsHtml = '';
        if (m) {
            const viol = m.violation;
            const sep = viol > 1e-9;
            const cls = sep ? 'cut-metric-sep' : 'cut-metric-nonsep';
            metricsHtml = '<span class="cut-metrics ' + cls
                + '" title="violation a·x*−b (or b−a·x*); efficacy = violation / ‖a‖₂">'
                + 'viol ' + formatNum(viol) + ' · eff ' + formatNum(m.efficacy)
                + '</span>';
        }
        let metaHtml = '';
        if (saved.separator || (saved.rank != null && saved.rank > 0)) {
            const parts = [];
            if (saved.separator) parts.push(escapeHtml(saved.separator));
            if (saved.rank != null && saved.rank > 0) parts.push('rank ' + saved.rank);
            const tooltip = saved.cutSourceName ? 'SCIP row: ' + saved.cutSourceName : '';
            metaHtml = '<span class="cut-meta" title="' + escapeHtml(tooltip) + '">'
                + parts.join(' · ') + '</span>';
        }
        html += '<div class="saved-row" data-con-idx="' + key + '">'
            + '<span class="constraint-name saved-name">' + escapeHtml(saved.name) + '</span>'
            + metaHtml
            + metricsHtml
            + '<button class="saved-delete" data-saved-id="' + saved.id + '" title="Delete">&times;</button>'
            + '<span class="constraint-expr constraint-expr-split">' + expr + '</span>'
            + '</div>';
    }
    savedListEl.innerHTML = html;
    // Right-align the bound only when the LHS wraps; keep short saved cuts inline.
    savedListEl.querySelectorAll('.saved-row').forEach(function(row) { maybeCollapseBound(row); });
    // Wire delete buttons
    savedListEl.querySelectorAll('.saved-delete').forEach(function(btn) {
        btn.addEventListener('click', function(e) {
            e.stopPropagation();
            const id = parseInt(btn.dataset.savedId, 10);
            if (!isNaN(id)) deleteSavedInequality(id);
        });
    });
    const resolveBtn = savedListEl.querySelector('.saved-resolve-btn');
    if (resolveBtn && canResolve) {
        resolveBtn.addEventListener('click', resolveLpWithSavedCuts);
    }
    // Filter chips
    savedListEl.querySelectorAll('.saved-filter-chip').forEach(function(chip) {
        chip.addEventListener('click', function() {
            const k = chip.dataset.sepa;
            if (k === '__all__') {
                savedSeparatorFilter = null;
            } else {
                if (!savedSeparatorFilter) savedSeparatorFilter = new Set();
                if (savedSeparatorFilter.has(k)) savedSeparatorFilter.delete(k);
                else savedSeparatorFilter.add(k);
                if (savedSeparatorFilter.size === 0) savedSeparatorFilter = null;
            }
            renderSavedList();
        });
    });
    // Reapply agg markers on the new DOM
    refreshAllAggMarkers();
}

async function resolveLpWithSavedCuts() {
    if (!currentUploadFile || savedInequalities.size === 0) return;
    const isVisible = (saved) => {
        if (!savedSeparatorFilter) return true;
        return savedSeparatorFilter.has(saved.separator || '');
    };
    const extraRows = [];
    const tableauCuts = [];
    for (const saved of savedInequalities.values()) {
        if (!isVisible(saved)) continue;
        tableauCuts.push(structuredClone(saved));
        extraRows.push({
            lower: saved.lower,
            upper: saved.upper,
            coeffs: saved.terms.map(function(t) { return [t.var_index, t.coeff]; }),
        });
    }
    if (extraRows.length === 0) return;
    const tableauContext = {
        model: {...modelData, constraints: [...modelData.constraints, ...tableauCuts]},
        baseCount: modelData.constraints.length,
        cuts: tableauCuts,
    };
    const btn = savedListEl.querySelector('.saved-resolve-btn');
    const oldLabel = btn ? btn.textContent : '';
    if (btn) { btn.textContent = 'Solving…'; btn.disabled = true; }
    try {
        const result = await API.solveLpWithExtraRows(currentUploadFile, isPresolved, currentSolver, extraRows, loadSolverParams('highs'));
        if (typeof resetTableau === 'function') resetTableau();
        lpSolution = {...result, is_lp: true, tableau_context: tableauContext};
        if (solveLpBtn) {
            solveLpBtn.textContent = 'Hide LP (obj: ' + formatNum(result.objective_value) + ')';
            solveLpBtn.classList.add('active');
        }
        refreshLpDependentViews();
        renderAggPanel();
    } catch (err) {
        alert('LP resolve failed: ' + err.message);
    } finally {
        if (btn) { btn.textContent = oldLabel; btn.disabled = false; }
    }
}

function ensureAggPanel() {
    if (aggPanelEl) return;
    aggPanelEl = document.createElement('div');
    aggPanelEl.className = 'aggregation-panel hidden';
    constraintsList.parentNode.insertBefore(aggPanelEl, constraintsList);
    // Click on a coefficient in the aggregate line to open zero-out menu
    aggPanelEl.addEventListener('click', function(e) {
        const target = e.target.closest('.agg-zero');
        if (!target || !aggPanelEl.contains(target)) return;
        e.stopPropagation();
        const varIndex = parseInt(target.dataset.varIndex, 10);
        if (isNaN(varIndex)) return;
        showZeroOutMenu(varIndex, target);
    });
    // Double-click a variable to complement it (shortcut for the menu option).
    aggPanelEl.addEventListener('dblclick', function(e) {
        const target = e.target.closest('.agg-zero');
        if (!target || !aggPanelEl.contains(target)) return;
        e.stopPropagation();
        e.preventDefault();
        const varIndex = parseInt(target.dataset.varIndex, 10);
        if (isNaN(varIndex)) return;
        const v = modelData && modelData.variables[varIndex];
        if (!v) return;
        const upInf = v.upper === null || v.upper > INF_THRESHOLD;
        if (upInf) return;  // no finite upper — can't complement
        closeZeroOutMenu();
        if (aggState.complemented.has(varIndex)) aggState.complemented.delete(varIndex);
        else aggState.complemented.add(varIndex);
        refreshAllAggMarkers();
        renderAggPanel();
    });
}

// Aggregate-line term renderer: wraps each (coeff + var) in a clickable .agg-zero
function formatAggregateTerms(terms) {
    if (terms.length === 0) return '<span class="coeff">0</span>';
    let html = '';
    for (let i = 0; i < terms.length; i++) {
        const t = terms[i];
        const coeff = t.coeff;
        const absCoeff = Math.abs(coeff);
        const sign = coeff < 0 ? '−' : '+';
        const varClass = termVariableClass(t);
        if (i === 0) {
            if (coeff < 0) html += '<span class="op">−</span>';
        } else {
            html += ' <span class="op">' + sign + '</span> ';
        }
        let inner = '';
        if (Math.abs(absCoeff - 1) > 1e-10) {
            inner += '<span class="coeff">' + formatNum(absCoeff) + '</span>';
        }
        const varInner = 'x' + t.var_index;
        let varCls = varClass;
        let stateTip = '';
        if (t.complemented) { varCls += ' var-negated'; stateTip = ' (complemented)'; }
        else if (t.shifted) { varCls += ' var-shifted'; stateTip = ' (shifted by ' + formatNum(t.shiftLb) + ')'; }
        const varHtml = '<span class="' + varCls + '">' + varInner + '</span>';
        inner += varHtml;
        const title = 'Click to transform x' + t.var_index + stateTip;
        html += '<span class="agg-zero" data-var-index="' + t.var_index + '" title="' + title + '">' + inner + '</span>';
    }
    return html;
}

// Build a synthetic single-variable bound constraint (used for substitution).
function _boundSyntheticConstraint(varIndex, bkind) {
    const v = modelData.variables[varIndex];
    const bound = bkind === 'lb' ? v.lower : v.upper;
    return {
        name: v.name + (bkind === 'ub' ? ' \u2264 ' : ' \u2265 ') + formatNum(bound),
        terms: [{ var_index: varIndex, coeff: 1, var_type: v.var_type, var_name: v.name }],
        lower: bkind === 'lb' ? bound : null,
        upper: bkind === 'ub' ? bound : null,
    };
}

// Two ways to cancel a variable from the aggregate:
// (1) adjust an existing contributor's signed scale to make the var's coefficient sum to 0
// (2) substitute the variable with a finite lower/upper bound (adds a synthetic bound row)
function computeZeroOutOptions(varIndex) {
    let aggCoef = 0;
    const contribs = [];
    for (const [key, term] of aggState.terms) {
        const c = term.syntheticConstraint || resolveConstraint(key);
        let varCoef = 0;
        for (const t of c.terms) {
            if (t.var_index === varIndex) { varCoef = t.coeff; break; }
        }
        aggCoef += term.scale * varCoef;
        if (Math.abs(varCoef) > 1e-12) {
            contribs.push({ key: key, term: term, varCoef: varCoef, name: c.name });
        }
    }

    // Signed scales are allowed now, so every scalar adjustment is feasible.
    const scalarOptions = contribs.map(function(x) {
        const newScale = x.term.scale - aggCoef / x.varCoef;
        return {
            kind: 'scalar',
            key: x.key,
            name: x.name,
            curScale: x.term.scale,
            newScale: newScale,
            feasible: true,
        };
    });

    // A bound row `x ≤ ub` (or `x ≥ lb`) has activity coefficient 1, so adding it
    // with weight −aggCoef cancels the variable. Its slack bound then flows into
    // the aggregate interval automatically.
    const boundOptions = [];
    if (Math.abs(aggCoef) > 1e-12) {
        const v = modelData.variables[varIndex];
        const lowInf = v.lower === null || v.lower < -INF_THRESHOLD;
        const upInf = v.upper === null || v.upper > INF_THRESHOLD;
        ['lb', 'ub'].forEach(function(bkind) {
            if (bkind === 'lb' && lowInf) return;
            if (bkind === 'ub' && upInf) return;
            const synth = _boundSyntheticConstraint(varIndex, bkind);
            const key = bkind + ':' + varIndex;
            boundOptions.push({
                kind: 'bound',
                key: key,
                bkind: bkind,
                varIndex: varIndex,
                synth: synth,
                side: bkind === 'ub' ? 'upper' : 'lower',
                newScale: -aggCoef,
                feasible: true,
                name: synth.name,
                alreadyApplied: aggState.terms.has(key),
            });
        });
    }

    // Complement x → (ub − x). Requires a finite upper bound.
    const complementOptions = [];
    // Shift x → (x − lb). Requires a finite non-zero lower bound.
    const shiftOptions = [];
    const v = modelData.variables[varIndex];
    if (v) {
        const upInf = v.upper === null || v.upper > INF_THRESHOLD;
        const lowInf = v.lower === null || v.lower < -INF_THRESHOLD;
        if (!upInf) {
            complementOptions.push({
                kind: 'complement',
                varIndex: varIndex,
                currentlyComplemented: aggState.complemented.has(varIndex),
                name: v.name,
                upper: v.upper,
            });
        }
        if (!lowInf && Math.abs(v.lower) > 1e-12) {
            shiftOptions.push({
                kind: 'shift',
                varIndex: varIndex,
                currentlyShifted: aggState.shifted.has(varIndex),
                name: v.name,
                lower: v.lower,
            });
        }
    }

    return {
        scalarOptions: scalarOptions,
        boundOptions: boundOptions,
        complementOptions: complementOptions,
        shiftOptions: shiftOptions,
    };
}

let _zeroMenuEl = null;
function _zeroMenuOutsideClick(e) {
    if (_zeroMenuEl && !_zeroMenuEl.contains(e.target)) closeZeroOutMenu();
}
function closeZeroOutMenu() {
    if (_zeroMenuEl) {
        _zeroMenuEl.remove();
        _zeroMenuEl = null;
        document.removeEventListener('mousedown', _zeroMenuOutsideClick, true);
        document.removeEventListener('keydown', _zeroMenuKeydown, true);
    }
}
function _zeroMenuKeydown(e) {
    if (e.key === 'Escape') closeZeroOutMenu();
}
function showZeroOutMenu(varIndex, anchorEl) {
    closeZeroOutMenu();
    const opts = computeZeroOutOptions(varIndex);
    const hasAny = opts.scalarOptions.length + opts.boundOptions.length
        + opts.complementOptions.length + opts.shiftOptions.length > 0;
    if (!hasAny) return;

    const menu = document.createElement('div');
    menu.className = 'agg-zero-menu';
    let html = '<div class="agg-zero-menu-header">Transform x' + varIndex + '</div>';

    if (opts.scalarOptions.length > 0) {
        html += '<div class="agg-zero-section">re-scale a contributor</div>';
        opts.scalarOptions.forEach(function(opt, i) {
            const cls = 'agg-zero-option' + (opt.feasible ? '' : ' agg-zero-infeasible');
            const scaleCls = 'agg-zero-scale' + (opt.feasible ? '' : ' infeasible');
            const titleHint = opt.feasible ? '' : ' title="Negative — applying flips this contributor\'s sign"';
            html += '<div class="' + cls + '" data-opt-kind="scalar" data-opt-idx="' + i + '"' + titleHint + '>'
                + '<span class="agg-zero-name">' + escapeHtml(opt.name) + '</span>'
                + '<span class="' + scaleCls + '">\u00d7' + formatNum(opt.newScale) + '</span>'
                + '</div>';
        });
    }
    if (opts.boundOptions.length > 0) {
        html += '<div class="agg-zero-section">substitute with bound</div>';
        opts.boundOptions.forEach(function(opt, i) {
            const cls = 'agg-zero-option' + (opt.feasible ? '' : ' agg-zero-infeasible');
            const scaleCls = 'agg-zero-scale' + (opt.feasible ? '' : ' infeasible');
            const tag = opt.alreadyApplied ? ' <span class="agg-zero-tag">re-apply</span>' : '';
            html += '<div class="' + cls + '" data-opt-kind="bound" data-opt-idx="' + i + '">'
                + '<span class="agg-zero-name">' + escapeHtml(opt.name) + tag + '</span>'
                + '<span class="' + scaleCls + '">\u00d7' + formatNum(opt.newScale) + '</span>'
                + '</div>';
        });
    }
    if (opts.shiftOptions.length > 0 || opts.complementOptions.length > 0) {
        html += '<div class="agg-zero-section">shift to lb=0</div>';
        opts.shiftOptions.forEach(function(opt, i) {
            const label = opt.currentlyShifted
                ? 'Undo shift ' + opt.name
                : 'Shift ' + opt.name + ' from lb';
            const arrow = opt.currentlyShifted
                ? 'back to x'
                : 'x \u2192 x\u2212' + formatNum(opt.lower);
            html += '<div class="agg-zero-option" data-opt-kind="shift" data-opt-idx="' + i + '">'
                + '<span class="agg-zero-name">' + escapeHtml(label) + '</span>'
                + '<span class="agg-zero-scale">' + arrow + '</span>'
                + '</div>';
        });
        opts.complementOptions.forEach(function(opt, i) {
            const label = opt.currentlyComplemented
                ? 'Undo shift ' + opt.name
                : 'Shift ' + opt.name + ' from ub (flips)';
            const arrow = opt.currentlyComplemented
                ? 'back to x'
                : 'x \u2192 ' + formatNum(opt.upper) + '\u2212x';
            html += '<div class="agg-zero-option" data-opt-kind="complement" data-opt-idx="' + i + '">'
                + '<span class="agg-zero-name">' + escapeHtml(label) + '</span>'
                + '<span class="agg-zero-scale">' + arrow + '</span>'
                + '</div>';
        });
    }

    menu.innerHTML = html;
    document.body.appendChild(menu);
    _zeroMenuEl = menu;

    const r = anchorEl.getBoundingClientRect();
    let left = r.left;
    const top = r.bottom + 4;
    const menuW = menu.offsetWidth;
    const vpW = document.documentElement.clientWidth;
    if (left + menuW > vpW - 8) left = Math.max(8, vpW - menuW - 8);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';

    menu.querySelectorAll('.agg-zero-option').forEach(function(o) {
        o.addEventListener('click', function() {
            const optKind = o.dataset.optKind;
            const optIdx = parseInt(o.dataset.optIdx, 10);
            const list = optKind === 'scalar' ? opts.scalarOptions
                       : optKind === 'bound' ? opts.boundOptions
                       : optKind === 'complement' ? opts.complementOptions
                       : opts.shiftOptions;
            const opt = list[optIdx];
            if (!opt) return;
            applyZeroOutOption(opt);
            closeZeroOutMenu();
        });
    });

    setTimeout(function() {
        document.addEventListener('mousedown', _zeroMenuOutsideClick, true);
        document.addEventListener('keydown', _zeroMenuKeydown, true);
    }, 0);
}

function applyZeroOutOption(opt) {
    if (opt.kind === 'scalar') {
        const term = aggState.terms.get(opt.key);
        if (!term || isNaN(opt.newScale)) return;
        term.scale = parseFloat(opt.newScale.toPrecision(10));
    } else if (opt.kind === 'bound') {
        aggState.terms.set(opt.key, {
            scale: parseFloat(opt.newScale.toPrecision(10)),
            side: opt.side,
            syntheticConstraint: opt.synth,
        });
    } else if (opt.kind === 'complement') {
        if (aggState.complemented.has(opt.varIndex)) {
            aggState.complemented.delete(opt.varIndex);
        } else {
            aggState.complemented.add(opt.varIndex);
            aggState.shifted.delete(opt.varIndex);  // mutex
        }
    } else if (opt.kind === 'shift') {
        if (aggState.shifted.has(opt.varIndex)) {
            aggState.shifted.delete(opt.varIndex);
        } else {
            aggState.shifted.add(opt.varIndex);
            aggState.complemented.delete(opt.varIndex);  // mutex
        }
    }
    refreshAllAggMarkers();
    renderAggPanel();
}

function showEmptyAggPanel() {
    ensureAggPanel();
    aggPanelEl.classList.remove('hidden');
    aggPanelEl.classList.add('empty');
    aggPanelEl.innerHTML = '<div class="agg-empty-state">Drop a constraint side here to start an aggregation</div>';
}

function renderAggPanel() {
    if (typeof refreshTableauAggregationMarkers === 'function') refreshTableauAggregationMarkers();
    if (aggState.terms.size === 0) {
        if (aggPanelEl) aggPanelEl.classList.add('hidden');
        return;
    }
    ensureAggPanel();
    aggPanelEl.classList.remove('hidden', 'empty');

    const cgEligible = aggregateIsCgEligible();
    if (!cgEligible && aggState.cgApplied) aggState.cgApplied = false;
    const mirEligible = aggregateIsMirEligible();
    if (!mirEligible && aggState.mirApplied) aggState.mirApplied = false;
    // CG and MIR are mutually exclusive as display transforms.
    if (aggState.cgApplied && aggState.mirApplied) aggState.mirApplied = false;

    const combined = combineDisplay();
    const displaySide = aggregateDisplaySide(combined);
    const relSym = displaySide === 'lower' ? '&ge;' : displaySide === 'eq' ? '=' : '&le;';
    const boundVal = displaySide === 'lower' ? combined.lower
                   : displaySide === 'upper' ? combined.upper
                   : displaySide === 'eq' ? combined.upper : null;
    const hasBothSides = isFinite(combined.lower) && isFinite(combined.upper)
        && Math.abs(combined.upper - combined.lower) > 1e-9;
    const toggleDisabled = !hasBothSides;
    const toggleTitle = toggleDisabled
        ? 'Only one end of the slack interval is finite'
        : 'Show the other end of the slack interval (≤ / ≥)';

    let rowsHtml = '';
    for (const [key, term] of aggState.terms) {
        const c = term.syntheticConstraint || resolveConstraint(key);
        const isSaved = String(key).startsWith('s:');
        const nameClass = term.syntheticConstraint
            ? 'agg-con-name agg-bound-name'
            : (isSaved ? 'agg-con-name agg-saved-name' : 'agg-con-name');
        rowsHtml += '<div class="agg-term" data-con-idx="' + key + '">'
            + '<input type="number" class="agg-scalar-input" step="any" value="' + term.scale + '" data-con-idx="' + key + '" aria-label="signed weight" title="Signed weight — a negative value uses the other end of the row\'s range">'
            + '<span class="agg-times">×</span>'
            + '<span class="' + nameClass + '">' + escapeHtml(c.name) + '</span>'
            + '<button class="agg-remove" data-con-idx="' + key + '" title="Remove">&times;</button>'
            + '</div>';
    }

    const globalRow = '<div class="agg-global-row">'
        + '<input type="number" class="agg-scalar-input agg-global-input" step="any" min="0" value="' + (aggState.globalScale || 1) + '" aria-label="overall scale">'
        + '<span class="agg-times">\u00d7 whole aggregate</span>'
        + '</div>';

    const aggLhsHtml = formatAggregateTerms(combined.terms);
    const boundHtml = boundVal === null
        ? '<span class="agg-unbounded">unbounded slack — no finite side</span>'
        : '<span class="relation">' + relSym + '</span> <span class="bound-val">' + formatNum(boundVal) + '</span>';
    const aggLine = '<div class="agg-result">'
        + '<span class="agg-result-label">&Sigma;:</span> '
        + '<span class="constraint-expr constraint-expr-split">'
        + '<span class="constraint-lhs">' + aggLhsHtml + '</span>'
        + '<span class="constraint-bound"> ' + boundHtml + '</span>'
        + '</span></div>'
        + formatViolationLine(evalAggregateAtLp(combined));

    const cgLabel = aggState.cgApplied ? 'Undo CG' : 'Apply CG';
    const cgTitle = cgEligible
        ? (aggState.cgApplied ? 'Show raw aggregate' : 'Floor coefficients (Chvátal–Gomory rounding)')
        : 'CG requires a bounded aggregate with all variables non-negative integer/binary';
    const cgBtn = '<button class="agg-cg-btn" ' + (cgEligible ? '' : 'disabled') + ' title="' + cgTitle + '">' + cgLabel + '</button>';

    const mirLabel = aggState.mirApplied ? 'Undo MIR' : 'Apply MIR';
    const mirTitle = mirEligible
        ? (aggState.mirApplied ? 'Show raw aggregate' : 'Mixed-integer rounding cut from the current ≤ aggregate')
        : 'MIR needs a ≤ aggregate with every variable at effective lower bound 0 (shift or complement as needed)';
    const mirBtn = '<button class="agg-mir-btn" ' + (mirEligible ? '' : 'disabled') + ' title="' + mirTitle + '">' + mirLabel + '</button>';

    const saveBtn = '<button class="agg-save-btn" ' + (displaySide ? '' : 'disabled') + ' title="Save this inequality for reuse in other aggregations">Save</button>';

    aggPanelEl.innerHTML = '<div class="agg-header">'
        + '<span class="agg-title">Aggregation</span>'
        + '<button class="agg-mode-toggle" ' + (toggleDisabled ? 'disabled ' : '') + 'title="' + toggleTitle + '">' + relSym + '</button>'
        + '<span class="agg-spacer"></span>'
        + cgBtn
        + mirBtn
        + saveBtn
        + '<button class="agg-clear" title="Clear">Clear</button>'
        + '</div>'
        + '<div class="agg-terms">' + rowsHtml + '</div>'
        + globalRow
        + aggLine;

    const aggResultEl = aggPanelEl.querySelector('.agg-result');
    if (aggResultEl) maybeCollapseBound(aggResultEl);

    const toggleEl = aggPanelEl.querySelector('.agg-mode-toggle');
    if (toggleEl && !toggleDisabled) toggleEl.addEventListener('click', cycleAggDisplaySide);
    aggPanelEl.querySelector('.agg-clear').addEventListener('click', clearAggregation);
    const saveBtnEl = aggPanelEl.querySelector('.agg-save-btn');
    if (saveBtnEl && !saveBtnEl.disabled) saveBtnEl.addEventListener('click', saveCurrentAggregate);
    const cgBtnEl = aggPanelEl.querySelector('.agg-cg-btn');
    if (cgBtnEl && !cgBtnEl.disabled) {
        cgBtnEl.addEventListener('click', function() {
            aggState.cgApplied = !aggState.cgApplied;
            if (aggState.cgApplied) aggState.mirApplied = false;
            renderAggPanel();
        });
    }
    const mirBtnEl = aggPanelEl.querySelector('.agg-mir-btn');
    if (mirBtnEl && !mirBtnEl.disabled) {
        mirBtnEl.addEventListener('click', function() {
            aggState.mirApplied = !aggState.mirApplied;
            if (aggState.mirApplied) aggState.cgApplied = false;
            renderAggPanel();
        });
    }
    const globalInp = aggPanelEl.querySelector('.agg-global-input');
    if (globalInp) {
        globalInp.addEventListener('change', function() {
            const v = parseFloat(globalInp.value);
            if (isNaN(v) || v < 0) globalInp.value = aggState.globalScale;
        });
        globalInp.addEventListener('input', function() {
            const v = parseFloat(globalInp.value);
            if (isNaN(v) || v < 0) return;
            aggState.globalScale = v;
            _updateAggResultInPlace();
        });
    }
    aggPanelEl.querySelectorAll('.agg-remove').forEach(function(btn) {
        btn.addEventListener('click', function() {
            const key = btn.dataset.conIdx;
            aggState.terms.delete(key);
            refreshAllAggMarkers();
            renderAggPanel();
        });
    });
    aggPanelEl.querySelectorAll('.agg-scalar-input').forEach(function(inp) {
        inp.addEventListener('change', function() {
            const key = inp.dataset.conIdx;
            const term = aggState.terms.get(key);
            if (!term) return;
            const v = parseFloat(inp.value);
            if (isNaN(v)) inp.value = term.scale;
        });
        inp.addEventListener('input', function() {
            const key = inp.dataset.conIdx;
            const v = parseFloat(inp.value);
            const term = aggState.terms.get(key);
            if (!term || isNaN(v)) return;
            term.scale = v;
            if (!term.syntheticConstraint) {
                const row = constraintsList.querySelector('.constraint-row[data-con-idx="' + key + '"]');
                if (row) {
                    const handle = row.querySelector('.agg-grab.agg-grabbed[data-side="' + term.side + '"]');
                    if (handle) handle.dataset.aggScalar = aggScalarLabel(term);
                }
            }
            _updateAggResultInPlace();
        });
    });
}

// Refresh the aggregate Σ line and violation line without a full re-render
// (used by live inputs so the focused field keeps its caret).
function _updateAggResultInPlace() {
    if (!aggPanelEl) return;
    const recombined = combineDisplay();
    const side = aggregateDisplaySide(recombined);
    const relSym = side === 'lower' ? '&ge;' : side === 'eq' ? '=' : '&le;';
    const boundVal = side === 'lower' ? recombined.lower
                   : side === 'upper' ? recombined.upper
                   : side === 'eq' ? recombined.upper : null;
    const resultEl = aggPanelEl.querySelector('.agg-result .constraint-expr');
    if (resultEl) {
        const boundHtml = boundVal === null
            ? '<span class="agg-unbounded">unbounded slack — no finite side</span>'
            : '<span class="relation">' + relSym + '</span> <span class="bound-val">' + formatNum(boundVal) + '</span>';
        resultEl.innerHTML = '<span class="constraint-lhs">' + formatAggregateTerms(recombined.terms) + '</span>'
            + '<span class="constraint-bound"> ' + boundHtml + '</span>';
        maybeCollapseBound(aggPanelEl.querySelector('.agg-result'));
    }
    const oldViol = aggPanelEl.querySelector('.agg-violation');
    if (oldViol) oldViol.remove();
    const violHtml = formatViolationLine(evalAggregateAtLp(recombined));
    if (violHtml) {
        const resultWrap = aggPanelEl.querySelector('.agg-result');
        if (resultWrap) resultWrap.insertAdjacentHTML('afterend', violHtml);
    }
}

// Unified pointer-based grab/drag (more reliable than HTML5 DnD on inline spans)
let _aggDrag = null;  // { conIdx, side, startX, startY, dragging, preview }
const AGG_DRAG_THRESHOLD_SQ = 16;  // 4px

function _aggOnPointerDown(e) {
    if (e.button !== 0) return;
    const handle = e.target.closest('.agg-grab');
    if (!handle) return;
    const conIdx = handle.dataset.conIdx;
    const side = handle.dataset.side;
    if (!conIdx || !side) return;
    // Only accept handles rooted in the constraints list or the saved list.
    if (!(constraintsList.contains(handle) || (savedListEl && savedListEl.contains(handle)))) return;
    _aggDrag = {
        conIdx: conIdx,
        side: side,
        startX: e.clientX,
        startY: e.clientY,
        dragging: false,
        preview: null,
        labelText: handle.textContent.trim(),
    };
}
constraintsList.addEventListener('pointerdown', _aggOnPointerDown);
if (savedListEl) savedListEl.addEventListener('pointerdown', _aggOnPointerDown);

document.addEventListener('pointermove', function(e) {
    if (!_aggDrag) return;
    if (!_aggDrag.dragging) {
        const dx = e.clientX - _aggDrag.startX;
        const dy = e.clientY - _aggDrag.startY;
        if (dx * dx + dy * dy < AGG_DRAG_THRESHOLD_SQ) return;
        // Threshold crossed → start drag
        _aggDrag.dragging = true;
        document.body.classList.add('agg-dragging');
        if (aggState.terms.size === 0) showEmptyAggPanel();
        _aggDrag.preview = document.createElement('div');
        _aggDrag.preview.className = 'agg-drag-preview';
        _aggDrag.preview.textContent = _aggDrag.labelText;
        document.body.appendChild(_aggDrag.preview);
    }
    _aggDrag.preview.style.left = e.clientX + 'px';
    _aggDrag.preview.style.top = e.clientY + 'px';
    const overPanel = aggPanelEl && aggPanelEl.contains(document.elementFromPoint(e.clientX, e.clientY));
    if (aggPanelEl) aggPanelEl.classList.toggle('drag-over', !!overPanel);
});

function _aggDragCleanup() {
    document.body.classList.remove('agg-dragging');
    if (aggPanelEl) aggPanelEl.classList.remove('drag-over');
    if (_aggDrag && _aggDrag.preview) _aggDrag.preview.remove();
}

document.addEventListener('pointerup', function(e) {
    if (!_aggDrag) return;
    const ds = _aggDrag;
    if (ds.dragging) {
        const overPanel = aggPanelEl && aggPanelEl.contains(document.elementFromPoint(e.clientX, e.clientY));
        _aggDragCleanup();
        if (overPanel) {
            onGrab(ds.conIdx, ds.side);
        } else if (aggState.terms.size === 0 && aggPanelEl) {
            // Aborted drag, panel was just empty placeholder → hide it
            aggPanelEl.classList.add('hidden');
            aggPanelEl.classList.remove('empty');
        }
    } else {
        // No movement → treat as click
        onGrab(ds.conIdx, ds.side);
    }
    _aggDrag = null;
});

document.addEventListener('pointercancel', function() {
    if (!_aggDrag) return;
    _aggDragCleanup();
    if (aggState.terms.size === 0 && aggPanelEl) {
        aggPanelEl.classList.add('hidden');
        aggPanelEl.classList.remove('empty');
    }
    _aggDrag = null;
});
// ─────────────────────────────────────────────────────────────────────────────

function formatNumber(n) {
    return n.toLocaleString();
}

// LaTeX rendering
function renderKatex(el, latex, displayMode) {
    try {
        katex.render(latex, el, { displayMode: displayMode, throwOnError: false });
    } catch (e) {
        el.textContent = latex;
    }
}

function latexVarName(name) {
    // Try to split name into letters + digits for subscript: x1 -> x_{1}
    const m = name.match(/^([a-zA-Z]+)(\d+)$/);
    if (m) return m[1] + '_{' + m[2] + '}';
    // Escape underscores for LaTeX
    return '\\text{' + name.replace(/_/g, '\\_') + '}';
}

function formatTermsLatex(terms) {
    if (terms.length === 0) return '0';
    let s = '';
    for (let i = 0; i < terms.length; i++) {
        const t = terms[i];
        const coeff = t.coeff;
        const absCoeff = Math.abs(coeff);
        const vname = 'x_{' + t.var_index + '}';

        if (i === 0) {
            if (coeff < 0) s += '-';
        } else {
            s += coeff < 0 ? ' - ' : ' + ';
        }

        if (Math.abs(absCoeff - 1) > 1e-10) {
            s += formatNum(absCoeff);
        }
        s += t.var_type === 'continuous' && isImpliedIntegerVariable(t.var_index)
            ? '\\textcolor{#22d3ee}{' + vname + '}' : vname;
    }
    return s;
}

function formatConstraintLatex(c) {
    const lhs = c.expression ? formatNonlinear(c.expression, true) : formatTermsLatex(c.terms);
    const lowInf = c.lower === null || c.lower < -INF_THRESHOLD;
    const upInf = c.upper === null || c.upper > INF_THRESHOLD;

    if (lowInf && upInf) return { lhs: lhs, bound: '\\;\\text{free}', low: '' };
    if (!lowInf && !upInf && Math.abs(c.lower - c.upper) < 1e-10)
        return { lhs: lhs, bound: '=' + formatNum(c.lower), low: '' };
    if (lowInf) return { lhs: lhs, bound: '\\leq ' + formatNum(c.upper), low: '' };
    if (upInf) return { lhs: lhs, bound: '\\geq ' + formatNum(c.lower), low: '' };
    return { lhs: lhs, bound: '\\leq ' + formatNum(c.upper), low: formatNum(c.lower) + ' \\leq ' };
}

function escapeHtml(s) {
    const div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
}

function escapeAttr(s) {
    return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Variable highlighting
document.addEventListener('mouseover', (e) => {
    const el = e.target.closest('.var-hover[data-var]');
    if (!el) return;
    const varIdx = el.dataset.var;
    if (activeVarFilter.has(varIdx)) return;
    document.querySelectorAll('.var-hover[data-var="' + varIdx + '"]').forEach(s => {
        s.classList.add('var-highlight-hover');
    });
});

document.addEventListener('mouseout', (e) => {
    const el = e.target.closest('.var-hover[data-var]');
    if (!el) return;
    const varIdx = el.dataset.var;
    document.querySelectorAll('.var-hover[data-var="' + varIdx + '"]').forEach(s => {
        s.classList.remove('var-highlight-hover');
    });
});

document.addEventListener('click', (e) => {
    const el = e.target.closest('.var-hover[data-var]') || e.target.closest('.var-link[data-var]');
    if (!el) return;
    const varIdx = el.dataset.var;
    if (activeVarFilter.has(varIdx)) {
        activeVarFilter.delete(varIdx);
        document.querySelectorAll('.var-hover[data-var="' + varIdx + '"]').forEach(s => {
            s.classList.remove('var-highlight-persist');
        });
    } else {
        activeVarFilter.add(varIdx);
        document.querySelectorAll('.var-hover[data-var="' + varIdx + '"]').forEach(s => {
            s.classList.remove('var-highlight-hover');
            s.classList.add('var-highlight-persist');
        });
    }
    applyFilters();
    // Open constraints section if collapsed
    const constraintsDetails = constraintsList.closest('details');
    if (constraintsDetails && !constraintsDetails.open) {
        constraintsDetails.open = true;
    }
});

// Union-Find for connected components
function findComponents(constraints, numRows, numCols) {
    const n = numRows + numCols;
    const parent = new Int32Array(n);
    const rank = new Uint8Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;

    function find(x) {
        while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
        return x;
    }
    function unite(a, b) {
        a = find(a); b = find(b);
        if (a === b) return;
        if (rank[a] < rank[b]) { const t = a; a = b; b = t; }
        parent[b] = a;
        if (rank[a] === rank[b]) rank[a]++;
    }

    for (let r = 0; r < numRows; r++) {
        const terms = constraints[r].terms;
        for (let t = 0; t < terms.length; t++) {
            unite(r, numRows + terms[t].var_index);
        }
    }

    // Group rows and cols by component
    const compMap = new Map();
    for (let r = 0; r < numRows; r++) {
        const root = find(r);
        if (!compMap.has(root)) compMap.set(root, { rows: [], cols: [] });
        compMap.get(root).rows.push(r);
    }
    for (let c = 0; c < numCols; c++) {
        const root = find(numRows + c);
        if (!compMap.has(root)) compMap.set(root, { rows: [], cols: [] });
        compMap.get(root).cols.push(c);
    }

    // Sort components by size (largest first)
    const components = Array.from(compMap.values())
        .filter(comp => comp.rows.length > 0 || comp.cols.length > 0)
        .sort((a, b) => (b.rows.length + b.cols.length) - (a.rows.length + a.cols.length));

    // Build permutations: row order and col order
    const rowOrder = [];
    const colOrder = [];
    for (const comp of components) {
        for (const r of comp.rows) rowOrder.push(r);
        for (const c of comp.cols) colOrder.push(c);
    }

    // Inverse map: new col index for each original col
    const colNewIndex = new Int32Array(numCols);
    for (let i = 0; i < colOrder.length; i++) colNewIndex[colOrder[i]] = i;

    return { components, rowOrder, colOrder, colNewIndex };
}

// Build rich stats for each component
function buildComponentStats(components, constraints, variables) {
    return components.map(function(comp, idx) {
        let nz = 0;
        const conTags = {};
        for (const r of comp.rows) {
            nz += constraints[r].terms.length;
            const tags = constraints[r]._tags || [];
            for (const t of tags) conTags[t] = (conTags[t] || 0) + 1;
        }
        let nCont = 0, nInt = 0, nBin = 0;
        for (const c of comp.cols) {
            const vt = variables[c].var_type;
            if (vt === 'continuous') nCont++;
            else if (vt === 'integer') nInt++;
            else if (vt === 'binary') nBin++;
        }
        return {
            index: idx + 1,
            rows: comp.rows.length,
            cols: comp.cols.length,
            nz: nz,
            nCont: nCont,
            nInt: nInt,
            nBin: nBin,
            conTags: conTags
        };
    });
}

// Shared: cumulative row boundaries for component hover lookup
// Returns array of { cumRows, cumCols } (end boundaries, exclusive)
function buildCompBoundaries(components) {
    const bounds = [];
    let cumR = 0, cumC = 0;
    for (const comp of components) {
        cumR += comp.rows.length;
        cumC += comp.cols.length;
        bounds.push({ cumRows: cumR, cumCols: cumC });
    }
    return bounds;
}

function compIndexFromPixel(py, scaleR, boundaries) {
    const row = py * scaleR;
    for (let i = 0; i < boundaries.length; i++) {
        if (row < boundaries[i].cumRows) return i;
    }
    return boundaries.length - 1;
}

// Shared: render sparsity to a canvas, return metadata for hover
function renderSparsityToCanvas(canvas, maxPx) {
    const constraints = modelData.constraints;
    const variables = modelData.variables;
    const numRows = constraints.length;
    const numCols = variables.length;
    if (numRows === 0 || numCols === 0) { canvas.width = 0; canvas.height = 0; return null; }

    const { components, rowOrder, colOrder, colNewIndex } = findComponents(constraints, numRows, numCols);
    const numComponents = components.length;

    const scaleR = Math.max(1, Math.ceil(numRows / maxPx));
    const scaleC = Math.max(1, Math.ceil(numCols / maxPx));
    const canvasH = Math.ceil(numRows / scaleR);
    const canvasW = Math.ceil(numCols / scaleC);

    canvas.width = canvasW;
    canvas.height = canvasH;

    const density = new Uint16Array(canvasH * canvasW);
    for (let newR = 0; newR < numRows; newR++) {
        const origR = rowOrder[newR];
        const terms = constraints[origR].terms;
        const gr = Math.floor(newR / scaleR);
        for (let t = 0; t < terms.length; t++) {
            const newC = colNewIndex[terms[t].var_index];
            const gc = Math.floor(newC / scaleC);
            const idx = gr * canvasW + gc;
            if (density[idx] < 65535) density[idx]++;
        }
    }

    let maxDensity = 0;
    for (let i = 0; i < density.length; i++) {
        if (density[i] > maxDensity) maxDensity = density[i];
    }

    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(canvasW, canvasH);
    const data = imgData.data;
    for (let i = 0; i < density.length; i++) {
        const d = density[i];
        if (d > 0) {
            const alpha = maxDensity === 1 ? 220 : Math.round(60 + 195 * (d / maxDensity));
            const off = i * 4;
            data[off] = 37; data[off + 1] = 99; data[off + 2] = 235; data[off + 3] = alpha;
        }
    }
    ctx.putImageData(imgData, 0, 0);

    if (numComponents > 1) {
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
        ctx.lineWidth = 1;
        let cumRows = 0, cumCols = 0;
        for (let i = 0; i < numComponents - 1; i++) {
            cumRows += components[i].rows.length;
            cumCols += components[i].cols.length;
            const y = Math.floor(cumRows / scaleR);
            const x = Math.floor(cumCols / scaleC);
            ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(canvasW, y + 0.5); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, canvasH); ctx.stroke();
        }
    }

    const compStats = buildComponentStats(components, constraints, variables);
    const boundaries = buildCompBoundaries(components);

    return { numRows, numCols, scaleR, scaleC, canvasH, canvasW, numComponents, compStats, boundaries, components };
}

// Sparsity tooltip element
const sparsityTip = document.createElement('div');
sparsityTip.className = 'sparsity-tooltip';
document.body.appendChild(sparsityTip);

function buildCompTooltipHtml(stat) {
    let html = '<div class="stt-header">Component ' + stat.index + '</div>';
    html += '<div class="stt-row"><span class="stt-label">Size</span><span>' + formatNumber(stat.rows) + ' \u00d7 ' + formatNumber(stat.cols) + '</span></div>';
    html += '<div class="stt-row"><span class="stt-label">Nonzeros</span><span>' + formatNumber(stat.nz) + '</span></div>';
    // Variable types
    const vtParts = [];
    if (stat.nCont) vtParts.push('<span class="stt-var continuous">' + formatNumber(stat.nCont) + ' cont</span>');
    if (stat.nInt) vtParts.push('<span class="stt-var integer">' + formatNumber(stat.nInt) + ' int</span>');
    if (stat.nBin) vtParts.push('<span class="stt-var binary">' + formatNumber(stat.nBin) + ' bin</span>');
    if (vtParts.length) html += '<div class="stt-row"><span class="stt-label">Variables</span><span>' + vtParts.join(' ') + '</span></div>';
    // Constraint tags
    const tagEntries = Object.entries(stat.conTags).sort(function(a, b) { return b[1] - a[1]; });
    if (tagEntries.length) {
        html += '<div class="stt-tags">';
        for (const [tag, count] of tagEntries) {
            html += '<span class="stt-tag">' + count + ' ' + tag + '</span>';
        }
        html += '</div>';
    }
    html += '<div class="stt-hint">Click to filter</div>';
    return html;
}

function attachSparsityHover(canvas, metaGetter) {
    canvas.addEventListener('mousemove', function(e) {
        const meta = metaGetter();
        if (!meta || meta.numComponents <= 1) { sparsityTip.classList.remove('visible'); return; }
        const rect = canvas.getBoundingClientRect();
        const px = (e.clientX - rect.left) / rect.width * meta.canvasW;
        const py = (e.clientY - rect.top) / rect.height * meta.canvasH;
        if (px < 0 || py < 0 || px >= meta.canvasW || py >= meta.canvasH) { sparsityTip.classList.remove('visible'); return; }
        const ci = compIndexFromPixel(Math.floor(py), meta.scaleR, meta.boundaries);
        const stat = meta.compStats[ci];
        sparsityTip.innerHTML = buildCompTooltipHtml(stat);
        sparsityTip.classList.add('visible');
        // Position tooltip
        const tipW = sparsityTip.offsetWidth;
        const tipH = sparsityTip.offsetHeight;
        let tx = e.clientX + 12;
        let ty = e.clientY + 12;
        if (tx + tipW > window.innerWidth - 8) tx = e.clientX - tipW - 12;
        if (ty + tipH > window.innerHeight - 8) ty = e.clientY - tipH - 12;
        sparsityTip.style.left = tx + 'px';
        sparsityTip.style.top = ty + 'px';
    });
    canvas.addEventListener('mouseleave', function() {
        sparsityTip.classList.remove('visible');
    });
}

// Store latest render metadata for hover
var sparsityMeta = null;
var sparsityFullMeta = null;

// Sparsity plot (inline)
function renderSparsityPlot() {
    const canvas = document.getElementById('sparsity-canvas');
    const info = document.getElementById('sparsity-info');
    const compInfo = document.getElementById('components-info');

    const numRows = modelData.constraints.length;
    const numCols = modelData.variables.length;
    if (numRows === 0 || numCols === 0) {
        canvas.width = 0; canvas.height = 0;
        info.textContent = '';
        if (compInfo) compInfo.innerHTML = '';
        sparsityMeta = null;
        return;
    }

    sparsityMeta = renderSparsityToCanvas(canvas, 500);
    const m = sparsityMeta;

    let text = numRows + ' \u00d7 ' + numCols;
    if (m.scaleR > 1 || m.scaleC > 1) {
        text += ' (aggregated ' + m.scaleR + '\u00d7' + m.scaleC + ')';
    }
    info.textContent = text;

    // Component statistics
    if (compInfo) {
        if (m.numComponents === 1) {
            compInfo.innerHTML = '<span class="comp-summary">1 connected component (fully connected)</span>';
        } else {
            let html = '<span class="comp-summary">' + m.numComponents + ' disconnected components</span>';
            html += '<div class="comp-table-wrap"><table class="comp-table"><thead><tr><th>#</th><th>Constraints</th><th>Variables</th><th>Nonzeros</th></tr></thead><tbody>';
            for (const stat of m.compStats) {
                html += '<tr><td>' + stat.index + '</td><td>' + formatNumber(stat.rows) + '</td><td>' + formatNumber(stat.cols) + '</td><td>' + formatNumber(stat.nz) + '</td></tr>';
            }
            html += '</tbody></table></div>';
            compInfo.innerHTML = html;
        }
    }
}

// Attach hover to inline canvas (once)
attachSparsityHover(document.getElementById('sparsity-canvas'), function() { return sparsityMeta; });

// Component filter activation
function setComponentFilter(compIndex, meta) {
    if (!meta || compIndex < 0 || compIndex >= meta.components.length) return;
    const comp = meta.components[compIndex];
    const stat = meta.compStats[compIndex];
    // Toggle off if same component
    if (activeComponentFilter && activeComponentFilter.index === stat.index) {
        clearComponentFilter();
        showToast('Component filter cleared');
        return;
    }
    showToast('Filtering by component ' + (compIndex + 1));
    activeComponentFilter = {
        index: stat.index,
        rowSet: new Set(comp.rows),
        colSet: new Set(comp.cols),
        stat: stat
    };
    renderComponentBanner();
    updateFilterPill();
    renderVariablesInit();
    renderConstraintsInit();
    renderStats(modelData.stats);
    // Open both sections
    var cd = constraintsList.closest('details'); if (cd && !cd.open) cd.open = true;
    var vd = variablesList.closest('details'); if (vd && !vd.open) vd.open = true;
}

function clearComponentFilter() {
    activeComponentFilter = null;
    renderComponentBanner();
    updateFilterPill();
    renderVariablesInit();
    renderConstraintsInit();
    renderStats(modelData.stats);
}

function renderComponentBanner() {
    var banner = document.getElementById('component-filter-banner');
    if (!activeComponentFilter) {
        if (banner) banner.classList.add('hidden');
        return;
    }
    if (!banner) return;
    const s = activeComponentFilter.stat;
    banner.innerHTML = 'Showing <strong>Component ' + s.index + '</strong> &mdash; ' +
        formatNumber(s.rows) + ' constraints, ' + formatNumber(s.cols) + ' variables, ' +
        formatNumber(s.nz) + ' nonzeros ' +
        '<button class="comp-banner-clear" onclick="clearComponentFilter()">&times; Clear</button>';
    banner.classList.remove('hidden');
}

function setConstraintVarFilter(conIdx) {
    if (activeConstraintVarFilter === conIdx) {
        clearConstraintVarFilter();
        showToast('Constraint filter cleared');
        return;
    }
    activeConstraintVarFilter = conIdx;
    showToast('Filtering by constraint ' + modelData.constraints[conIdx].name);
    const c = modelData.constraints[conIdx];
    const varSet = new Set(c.terms.map(t => t.var_index));
    filteredVarIndices = Array.from(varSet).sort((a, b) => a - b);
    // Filter constraints to those sharing any of these variables
    const conIndices = [];
    modelData.constraints.forEach((con, i) => {
        if (con.terms.some(t => varSet.has(t.var_index))) conIndices.push(i);
    });
    filteredConIndices = conIndices;
    renderConstraintVarFilterBanner(c, conIdx, varSet.size, conIndices.length);
    updateFilterPill();
    renderVariablesInit();
    renderConstraintsInit();
    var vd = variablesList.closest('details'); if (vd && !vd.open) vd.open = true;
}

function clearConstraintVarFilter() {
    activeConstraintVarFilter = null;
    var banner = document.getElementById('constraint-var-filter-banner');
    if (banner) banner.classList.add('hidden');
    filteredVarIndices = null;
    filteredConIndices = null;
    updateFilterPill();
    renderVariablesInit();
    renderConstraintsInit();
}

function renderConstraintVarFilterBanner(c, idx, nVars, nCons) {
    var banner = document.getElementById('constraint-var-filter-banner');
    if (!banner) return;
    banner.innerHTML = 'Filtering by <strong>' + escapeHtml(c.name) + '</strong> &mdash; ' +
        nVars + ' variables, ' + nCons + ' constraints ' +
        '<button class="comp-banner-clear" onclick="clearConstraintVarFilter()">&times; Clear</button>';
    banner.classList.remove('hidden');
}

function getCompIndexFromEvent(e, canvas, meta) {
    if (!meta || meta.numComponents <= 1) return -1;
    const rect = canvas.getBoundingClientRect();
    const py = (e.clientY - rect.top) / rect.height * meta.canvasH;
    if (py < 0 || py >= meta.canvasH) return -1;
    return compIndexFromPixel(Math.floor(py), meta.scaleR, meta.boundaries);
}

// Sparsity fullscreen modal with pan/zoom
(function() {
    var modal = document.createElement('div');
    modal.className = 'sparsity-modal';
    modal.innerHTML = '<div class="sparsity-modal-backdrop"></div>' +
        '<canvas id="sparsity-canvas-full"></canvas>' +
        '<button class="sparsity-modal-close">&times;</button>';
    document.body.appendChild(modal);

    var canvas = document.getElementById('sparsity-canvas-full');
    var ctx = canvas.getContext('2d');
    var offscreen = null; // OffscreenCanvas or regular canvas holding the rendered image
    var imgW = 0, imgH = 0;
    var zoom = 1, panX = 0, panY = 0;
    var MIN_ZOOM = 0.1, MAX_ZOOM = 500;
    var dragging = false, dragStartX = 0, dragStartY = 0, dragPanX = 0, dragPanY = 0;
    var dragMoved = false;
    var isOpen = false;

    function closeModal() {
        modal.classList.remove('open');
        isOpen = false;
        sparsityTip.classList.remove('visible');
    }
    modal.querySelector('.sparsity-modal-backdrop').addEventListener('click', closeModal);
    modal.querySelector('.sparsity-modal-close').addEventListener('click', closeModal);

    function resizeCanvas() {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
    }

    function fitToScreen() {
        if (!imgW || !imgH) return;
        var cw = canvas.width, ch = canvas.height;
        var pad = 40;
        zoom = Math.min((cw - pad * 2) / imgW, (ch - pad * 2) / imgH, MAX_ZOOM);
        zoom = Math.max(zoom, MIN_ZOOM);
        panX = (cw - imgW * zoom) / 2;
        panY = (ch - imgH * zoom) / 2;
    }

    function fmtCoeff(v) {
        if (v === null) return 'NL';
        if (Number.isInteger(v)) return String(v);
        var s = v.toPrecision(4);
        // Remove trailing zeros after decimal
        if (s.indexOf('.') !== -1) s = s.replace(/\.?0+$/, '');
        return s;
    }

    function redraw() {
        if (!offscreen || !isOpen) return;
        var cw = canvas.width, ch = canvas.height;
        ctx.clearRect(0, 0, cw, ch);
        var isLight = document.documentElement.classList.contains('light');

        // Check if we're zoomed past aggregation and should render at real resolution
        // Each image pixel covers scaleR real rows. If zoom > scaleR, one real row
        // is more than 1 screen pixel, so we can resolve individual cells.
        var realCellScreenH = zoom / fullScaleR;
        var realCellScreenW = zoom / fullScaleC;
        var useDetail = sparseRows && realCellScreenH >= 3 && realCellScreenW >= 3;

        function drawMatrixBorder() {
            var numR = sparsityFullMeta.numRows;
            var numC = sparsityFullMeta.numCols;
            var x0 = panX;
            var y0 = panY;
            var x1 = panX + (numC / fullScaleC) * zoom;
            var y1 = panY + (numR / fullScaleR) * zoom;
            ctx.strokeStyle = isLight ? 'rgba(0,0,0,0.25)' : 'rgba(255,255,255,0.35)';
            ctx.lineWidth = 2;
            ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
        }

        if (!useDetail) {
            // Standard: draw scaled offscreen image
            ctx.imageSmoothingEnabled = zoom < 1;
            ctx.save();
            ctx.translate(panX, panY);
            ctx.scale(zoom, zoom);
            ctx.drawImage(offscreen, 0, 0);
            ctx.restore();
            drawMatrixBorder();
            return;
        }

        // Detail mode: render visible real cells directly
        var numRealRows = sparsityFullMeta.numRows;
        var numRealCols = sparsityFullMeta.numCols;

        // Visible area in real row/col coordinates
        // Screen (sx, sy) → real coords: realR = (sy - panY) / zoom * scaleR, realC = (sx - panX) / zoom * scaleC
        var rr0 = Math.max(0, Math.floor((-panY) / zoom * fullScaleR));
        var rr1 = Math.min(numRealRows, Math.ceil((ch - panY) / zoom * fullScaleR));
        var rc0 = Math.max(0, Math.floor((-panX) / zoom * fullScaleC));
        var rc1 = Math.min(numRealCols, Math.ceil((cw - panX) / zoom * fullScaleC));

        // Safety cap
        if ((rr1 - rr0) > 4000 || (rc1 - rc0) > 4000) {
            // Fallback to offscreen
            ctx.imageSmoothingEnabled = zoom < 1;
            ctx.save();
            ctx.translate(panX, panY);
            ctx.scale(zoom, zoom);
            ctx.drawImage(offscreen, 0, 0);
            ctx.restore();
            drawMatrixBorder();
            return;
        }

        // Coordinate helpers: real row r → screen y
        // Image pixel for real row r is r/scaleR. Screen y = panY + (r/scaleR) * zoom
        // Simplify: screen y = panY + r * zoom / scaleR = panY + r * realCellScreenH
        var cellW = realCellScreenW;
        var cellH = realCellScreenH;
        function scrX(c) { return panX + c * cellW; }
        function scrY(r) { return panY + r * cellH; }

        // Draw nonzero cells as filled rectangles
        var blueR = 37, blueG = 99, blueB = 235;
        for (var r = rr0; r < rr1; r++) {
            var entries = sparseRows[r];
            if (!entries) continue;
            var sy = scrY(r);
            for (var e = 0; e < entries.length; e++) {
                var ec = entries[e].col;
                if (ec >= rc0 && ec < rc1) {
                    ctx.fillStyle = 'rgba(' + blueR + ',' + blueG + ',' + blueB + ',0.55)';
                    ctx.fillRect(scrX(ec), sy, cellW, cellH);
                }
            }
        }

        // Component separator lines
        if (sparsityFullMeta.numComponents > 1) {
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
            ctx.lineWidth = 1;
            var bounds = sparsityFullMeta.boundaries;
            for (var i = 0; i < bounds.length - 1; i++) {
                var sy = scrY(bounds[i].cumRows);
                var sx = scrX(bounds[i].cumCols);
                ctx.beginPath(); ctx.moveTo(scrX(rc0), sy); ctx.lineTo(scrX(rc1), sy); ctx.stroke();
                ctx.beginPath(); ctx.moveTo(sx, scrY(rr0)); ctx.lineTo(sx, scrY(rr1)); ctx.stroke();
            }
        }

        // Grid lines — fade in from 3px, thicken with zoom
        if (cellH >= 3 && cellW >= 3) {
            var minCell = Math.min(cellH, cellW);
            var gridAlpha = Math.min(1, (minCell - 3) / 20);
            var gridWidth = Math.max(0.25, Math.min(1, minCell / 40));
            ctx.strokeStyle = isLight
                ? 'rgba(180,180,180,' + (gridAlpha * 0.3).toFixed(3) + ')'
                : 'rgba(200,200,200,' + (gridAlpha * 0.15).toFixed(3) + ')';
            ctx.lineWidth = gridWidth;
            for (var r = rr0; r <= rr1; r++) {
                var y = scrY(r);
                ctx.beginPath(); ctx.moveTo(scrX(rc0), y); ctx.lineTo(scrX(rc1), y); ctx.stroke();
            }
            for (var c = rc0; c <= rc1; c++) {
                var x = scrX(c);
                ctx.beginPath(); ctx.moveTo(x, scrY(rr0)); ctx.lineTo(x, scrY(rr1)); ctx.stroke();
            }
        }

        // Coefficient numbers when cells are at least 20px
        if (cellH >= 20 && cellW >= 20) {
            var fontSize = Math.max(8, Math.min(cellH * 0.55, 14));
            ctx.font = fontSize + 'px JetBrains Mono, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = isLight ? 'rgba(0,0,0,0.85)' : 'rgba(232,234,237,0.9)';
            for (var r = rr0; r < rr1; r++) {
                var entries = sparseRows[r];
                if (!entries) continue;
                var cy = scrY(r) + cellH / 2;
                for (var e = 0; e < entries.length; e++) {
                    var ec = entries[e].col;
                    if (ec >= rc0 && ec < rc1) {
                        ctx.fillText(fmtCoeff(entries[e].coeff), scrX(ec) + cellW / 2, cy);
                    }
                }
            }
        }

        // Row/col labels when cells are at least 40px
        if (cellH >= 40 && cellW >= 40) {
            var labelFontSize = Math.max(6, Math.min(cellH * 0.35, 11));
            ctx.font = labelFontSize + 'px JetBrains Mono, monospace';
            ctx.fillStyle = isLight ? 'rgba(0,0,0,0.5)' : 'rgba(200,200,200,0.5)';
            // Row labels
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            var labelX = scrX(rc0) - 4;
            for (var r = rr0; r < rr1; r++) {
                ctx.fillText(reorderedRowNames[r], labelX, scrY(r) + cellH / 2);
            }
            // Col labels (rotated)
            ctx.textAlign = 'left';
            var labelY = scrY(rr0) - 4;
            for (var c = rc0; c < rc1; c++) {
                ctx.save();
                ctx.translate(scrX(c) + cellW / 2, labelY);
                ctx.rotate(-Math.PI / 2);
                ctx.fillText(reorderedColNames[c], 0, 0);
                ctx.restore();
            }
        }

        drawMatrixBorder();
    }

    var fullScaleR = 1, fullScaleC = 1;
    // Sparse coefficient data in reordered coords: sparseRows[newRow] = [{col, coeff}, ...]
    var sparseRows = null;
    // Row/col names in reordered order
    var reorderedRowNames = null, reorderedColNames = null;

    function buildOffscreen() {
        var constraints = modelData.constraints;
        var variables = modelData.variables;
        var numRows = constraints.length;
        var numCols = variables.length;
        if (numRows === 0 || numCols === 0) { offscreen = null; sparseRows = null; return; }

        var result = findComponents(constraints, numRows, numCols);
        var components = result.components;
        var rowOrder = result.rowOrder;
        var colOrder = result.colOrder;
        var colNewIndex = result.colNewIndex;
        var numComponents = components.length;

        // Cap at 4000px per dimension to avoid blowing up memory
        var MAX_IMG = 4000;
        fullScaleR = Math.max(1, Math.ceil(numRows / MAX_IMG));
        fullScaleC = Math.max(1, Math.ceil(numCols / MAX_IMG));
        imgH = Math.ceil(numRows / fullScaleR);
        imgW = Math.ceil(numCols / fullScaleC);

        var buf = document.createElement('canvas');
        buf.width = imgW;
        buf.height = imgH;
        var bctx = buf.getContext('2d');

        // Build sparse row data in reordered coordinates (always, for zoom detail)
        sparseRows = new Array(numRows);
        reorderedRowNames = new Array(numRows);
        reorderedColNames = new Array(numCols);
        for (var r = 0; r < numRows; r++) {
            var origR = rowOrder[r];
            reorderedRowNames[r] = constraints[origR].name;
            var terms = constraints[origR].terms;
            var entries = [];
            for (var t = 0; t < terms.length; t++) {
                entries.push({ col: colNewIndex[terms[t].var_index], coeff: terms[t].coeff });
            }
            sparseRows[r] = entries;
        }
        for (var c = 0; c < numCols; c++) {
            reorderedColNames[c] = variables[colOrder[c]].name;
        }

        var density = new Uint16Array(imgH * imgW);
        for (var newR = 0; newR < numRows; newR++) {
            var origR = rowOrder[newR];
            var terms = constraints[origR].terms;
            var gr = Math.floor(newR / fullScaleR);
            for (var t = 0; t < terms.length; t++) {
                var newC = colNewIndex[terms[t].var_index];
                var gc = Math.floor(newC / fullScaleC);
                var idx = gr * imgW + gc;
                if (density[idx] < 65535) density[idx]++;
            }
        }

        var maxDensity = 0;
        for (var i = 0; i < density.length; i++) {
            if (density[i] > maxDensity) maxDensity = density[i];
        }

        var imgData = bctx.createImageData(imgW, imgH);
        var data = imgData.data;
        for (var i = 0; i < density.length; i++) {
            var d = density[i];
            if (d > 0) {
                var alpha = maxDensity === 1 ? 220 : Math.round(60 + 195 * (d / maxDensity));
                var off = i * 4;
                data[off] = 37; data[off + 1] = 99; data[off + 2] = 235; data[off + 3] = alpha;
            }
        }
        bctx.putImageData(imgData, 0, 0);

        // Separator lines
        if (numComponents > 1) {
            bctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
            bctx.lineWidth = 1;
            var cumRows = 0, cumCols = 0;
            for (var i = 0; i < numComponents - 1; i++) {
                cumRows += components[i].rows.length;
                cumCols += components[i].cols.length;
                var y = Math.floor(cumRows / fullScaleR);
                var x = Math.floor(cumCols / fullScaleC);
                bctx.beginPath(); bctx.moveTo(0, y + 0.5); bctx.lineTo(imgW, y + 0.5); bctx.stroke();
                bctx.beginPath(); bctx.moveTo(x + 0.5, 0); bctx.lineTo(x + 0.5, imgH); bctx.stroke();
            }
        }

        offscreen = buf;

        // Build meta for hover/click
        var compStats = buildComponentStats(components, constraints, variables);
        var boundaries = buildCompBoundaries(components);
        sparsityFullMeta = {
            numRows: numRows, numCols: numCols,
            scaleR: fullScaleR, scaleC: fullScaleC,
            canvasH: imgH, canvasW: imgW,
            numComponents: numComponents,
            compStats: compStats,
            boundaries: boundaries,
            components: components
        };
    }

    // Mouse → image coordinates
    function mouseToImg(e) {
        var rect = canvas.getBoundingClientRect();
        return {
            x: (e.clientX - rect.left - panX) / zoom,
            y: (e.clientY - rect.top - panY) / zoom
        };
    }

    function compIndexFromImg(iy) {
        if (!sparsityFullMeta || sparsityFullMeta.numComponents <= 1) return -1;
        return compIndexFromPixel(Math.floor(iy), fullScaleR, sparsityFullMeta.boundaries);
    }

    // Open modal
    document.getElementById('sparsity-canvas').addEventListener('click', function() {
        if (!modelData) return;
        isOpen = true;
        modal.classList.add('open');
        resizeCanvas();
        buildOffscreen();
        fitToScreen();
        redraw();
    });

    // Zoom
    canvas.addEventListener('wheel', function(e) {
        e.preventDefault();
        var factor = e.deltaY > 0 ? 0.9 : 1.1;
        var rect = canvas.getBoundingClientRect();
        var mx = e.clientX - rect.left;
        var my = e.clientY - rect.top;
        var newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom * factor));
        panX = mx - (mx - panX) * (newZoom / zoom);
        panY = my - (my - panY) * (newZoom / zoom);
        zoom = newZoom;
        redraw();
    }, { passive: false });

    // Pan
    canvas.addEventListener('mousedown', function(e) {
        dragging = true;
        dragMoved = false;
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        dragPanX = panX;
        dragPanY = panY;
        canvas.style.cursor = 'grabbing';
    });
    window.addEventListener('mousemove', function(e) {
        if (!dragging) return;
        var dx = e.clientX - dragStartX;
        var dy = e.clientY - dragStartY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragMoved = true;
        panX = dragPanX + dx;
        panY = dragPanY + dy;
        redraw();
    });
    window.addEventListener('mouseup', function() {
        dragging = false;
        if (isOpen) canvas.style.cursor = 'grab';
    });

    // Hover
    canvas.addEventListener('mousemove', function(e) {
        if (dragging || !isOpen) return;
        var meta = sparsityFullMeta;
        if (!meta || meta.numComponents <= 1) { sparsityTip.classList.remove('visible'); return; }
        var p = mouseToImg(e);
        if (p.x < 0 || p.y < 0 || p.x >= imgW || p.y >= imgH) { sparsityTip.classList.remove('visible'); return; }
        var ci = compIndexFromImg(p.y);
        if (ci < 0) { sparsityTip.classList.remove('visible'); return; }
        sparsityTip.innerHTML = buildCompTooltipHtml(meta.compStats[ci]);
        sparsityTip.classList.add('visible');
        var tipW = sparsityTip.offsetWidth, tipH = sparsityTip.offsetHeight;
        var tx = e.clientX + 12, ty = e.clientY + 12;
        if (tx + tipW > window.innerWidth - 8) tx = e.clientX - tipW - 12;
        if (ty + tipH > window.innerHeight - 8) ty = e.clientY - tipH - 12;
        sparsityTip.style.left = tx + 'px';
        sparsityTip.style.top = ty + 'px';
    });
    canvas.addEventListener('mouseleave', function() { sparsityTip.classList.remove('visible'); });

    // Click to filter component
    canvas.addEventListener('click', function(e) {
        if (dragMoved) return;
        var meta = sparsityFullMeta;
        if (!meta || meta.numComponents <= 1) return;
        var p = mouseToImg(e);
        if (p.x < 0 || p.y < 0 || p.x >= imgW || p.y >= imgH) return;
        var ci = compIndexFromImg(p.y);
        if (ci < 0) return;
        setComponentFilter(ci, meta);
        closeModal();
    });

    // Keyboard
    document.addEventListener('keydown', function(e) {
        if (!isOpen) return;
        if (e.key === 'Escape') closeModal();
        if (e.key === 'f' || e.key === 'F') { fitToScreen(); redraw(); }
    });

    // Resize
    window.addEventListener('resize', function() {
        if (!isOpen) return;
        resizeCanvas();
        redraw();
    });

    canvas.style.cursor = 'grab';
})();

// Tooltip
const tip = document.createElement('div');
tip.className = 'var-tooltip';
document.body.appendChild(tip);

document.addEventListener('mouseover', (e) => {
    const el = e.target.closest('.var-hover') || e.target.closest('.var-bar-tip');
    if (!el || !el.dataset.tip) return;
    tip.textContent = el.dataset.tip;
    if (el.dataset.tipLp != null) {
        tip.appendChild(document.createTextNode(' \u00b7 '));
        const lpSpan = document.createElement('span');
        lpSpan.className = 'tip-lp';
        lpSpan.textContent = el.dataset.tipLp;
        tip.appendChild(lpSpan);
    }
    tip.classList.add('visible');
    const rect = el.getBoundingClientRect();
    tip.style.left = rect.left + rect.width / 2 + 'px';
    tip.style.top = rect.top - 6 + 'px';
});

document.addEventListener('mouseout', (e) => {
    if (e.target.closest('.var-hover') || e.target.closest('.var-bar-tip')) {
        tip.classList.remove('visible');
    }
});

// Theme toggle handled by theme.js

// Handle back/forward navigation
window.addEventListener('popstate', (e) => {
    if (e.state && e.state.instance) {
        loadInstanceFromUrl(e.state.instance);
    } else {
        resultsSection.classList.add('hidden');
        uploadSection.classList.remove('hidden'); heroSection.classList.remove('hidden');

        uploadStatus.classList.add('hidden');
        document.title = 'mipviz';
    }
});

// MIPVIZ_INSTANCES_BASE and MIPVIZ_INSTANCES_LFS are defined in config.js

// Apply filters from URL hash params after model is loaded and rendered
function applyHashFilters(params) {
    if (!params) params = parseHashParams();
    if (!params.type && !params.var) return;
    filterGroups = [];
    negatedFilterIds.clear();
    selectedGroupIds = new Set();
    selectedChipIds = new Set();
    topLevelOp = 'and';
    if (params.type && modelData) {
        params.type.split(',').forEach(function(t) {
            if (!t) return;
            activeTypeFilter.add(t);
            var tag = document.querySelector('.type-tag[data-type="' + CSS.escape(t) + '"]');
            if (tag) tag.classList.add('active');
        });
        if (params.typeOp === 'and' || params.typeOp === 'or') typeFilterOp = params.typeOp;
    }
    if (params.var && modelData) {
        params.var.split(',').forEach(function(v) {
            if (!v) return;
            activeVarFilter.add(v);
            document.querySelectorAll('.var-hover[data-var="' + v + '"]').forEach(function(s) {
                s.classList.add('var-highlight-persist');
            });
        });
        if (params.varOp === 'and' || params.varOp === 'or') varFilterOp = params.varOp;
    }
    // Preserve legacy per-kind operators by seeding default groups on URL load.
    if (activeTypeFilter.size >= 2) {
        filterGroups.push({ id: 'g' + (filterGroupIdCounter++), op: typeFilterOp, memberIds: Array.from(activeTypeFilter).map(function(t) { return 'type:' + t; }) });
    }
    if (activeVarFilter.size >= 2) {
        filterGroups.push({ id: 'g' + (filterGroupIdCounter++), op: varFilterOp, memberIds: Array.from(activeVarFilter).map(function(v) { return 'var:' + v; }) });
    }
    applyFilters();
    var constraintsDetails = constraintsList.closest('details');
    if (constraintsDetails && !constraintsDetails.open) constraintsDetails.open = true;
}

// Load instance from URL on page load
(function() {
    var params = parseHashParams();
    if (['#parameters', '#parameters=limits'].includes(location.hash)) {
        openScipParameters();
    } else if (params.url !== undefined || params.from !== undefined) {
        modelImport.load(params);
    } else if (params.instance) {
        // Save filter params before loadInstanceFromUrl overwrites the hash
        var savedParams = params;
        loadInstanceFromUrl(params.instance).then(function() {
            applyHashFilters(savedParams);
        });
    }
    // Handle hash changes while on the same page (e.g. nav search)
    window.addEventListener('hashchange', function() {
        var p = parseHashParams();
        if (['#parameters', '#parameters=limits'].includes(location.hash)) {
            openScipParameters();
        } else if (p.url !== undefined || p.from !== undefined) {
            location.reload();
        } else if (p.instance) {
            var saved = p;
            loadInstanceFromUrl(p.instance).then(function() {
                applyHashFilters(saved);
            });
        }
    });
})();

// "Try a random instance"
(function() {
    var smallInstances = null;
    var btn = document.getElementById('try-random-btn');
    if (!btn) return;

    var statsUrl = MIPVIZ_INSTANCES_BASE + 'instance-stats.json';
    fetch(statsUrl).then(function(r) { return r.json(); }).then(function(stats) {
        smallInstances = stats
            .filter(function(s) { return s.num_constraints <= 5000 && s.num_vars <= 5000; })
            .map(function(s) { return s.name; });
    }).catch(function() {});

    function loadRandom() {
        if (!smallInstances || smallInstances.length === 0) return;
        var name = smallInstances[Math.floor(Math.random() * smallInstances.length)];
        loadInstanceFromUrl(name);
    }

    btn.addEventListener('click', function(e) {
        e.preventDefault();
        loadRandom();
    });

    document.addEventListener('keydown', function(e) {
        if (e.key === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            var tag = document.activeElement && document.activeElement.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            loadRandom();
        }
    });
})();

// Keyboard navigation: sections then rows
(function() {
    var mode = 'sections'; // 'sections' or 'rows'
    var sectionIdx = -1;
    var rowIdx = -1;

    function getSections() {
        var results = document.getElementById('results-section');
        if (!results || results.classList.contains('hidden')) return [];
        return Array.from(results.querySelectorAll('details.collapsible'));
    }

    function getRows(section) {
        var list = section.querySelector('.constraints-list, .variables-list');
        if (!list) return [];
        return Array.from(list.querySelectorAll('.constraint-row:not(.filtered-out), .variable-row'));
    }

    function clearAll() {
        document.querySelectorAll('.kb-section-selected').forEach(function(el) { el.classList.remove('kb-section-selected'); });
        document.querySelectorAll('.kb-selected').forEach(function(el) { el.classList.remove('kb-selected'); });
    }

    function selectSection(idx) {
        var sections = getSections();
        if (sections.length === 0) return;
        clearAll();
        sectionIdx = Math.max(0, Math.min(idx, sections.length - 1));
        rowIdx = -1;
        mode = 'sections';
        var s = sections[sectionIdx];
        s.querySelector('summary').classList.add('kb-section-selected');
        s.querySelector('summary').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    function selectRow(idx) {
        var sections = getSections();
        if (sectionIdx < 0 || sectionIdx >= sections.length) return;
        var rows = getRows(sections[sectionIdx]);
        if (rows.length === 0) return;
        document.querySelectorAll('.kb-selected').forEach(function(el) { el.classList.remove('kb-selected'); });
        rowIdx = Math.max(0, Math.min(idx, rows.length - 1));
        rows[rowIdx].classList.add('kb-selected');
        rows[rowIdx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    document.addEventListener('keydown', function(e) {
        if (!modelData) return;
        var tag = document.activeElement && document.activeElement.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;

        var sections = getSections();
        if (sections.length === 0) return;

        if (mode === 'sections') {
            if (e.key === 'ArrowDown' || e.key === 'j') {
                e.preventDefault();
                selectSection(sectionIdx + 1);
            } else if (e.key === 'ArrowUp' || e.key === 'k') {
                e.preventDefault();
                selectSection(sectionIdx - 1);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                if (sectionIdx >= 0 && sectionIdx < sections.length) {
                    var s = sections[sectionIdx];
                    s.open = !s.open;
                    if (s.open) {
                        // Drill into rows if there are any
                        var rows = getRows(s);
                        if (rows.length > 0) {
                            mode = 'rows';
                            selectRow(0);
                        }
                    }
                }
            } else if (e.key === 'Escape') {
                clearAll();
                sectionIdx = -1;
                mode = 'sections';
            }
        } else if (mode === 'rows') {
            if (e.key === 'ArrowDown' || e.key === 'j') {
                e.preventDefault();
                selectRow(rowIdx + 1);
            } else if (e.key === 'ArrowUp' || e.key === 'k') {
                e.preventDefault();
                if (rowIdx <= 0) {
                    // Back to section level
                    document.querySelectorAll('.kb-selected').forEach(function(el) { el.classList.remove('kb-selected'); });
                    mode = 'sections';
                    rowIdx = -1;
                    selectSection(sectionIdx);
                } else {
                    selectRow(rowIdx - 1);
                }
            } else if (e.key === 'Enter') {
                e.preventDefault();
                var sections2 = getSections();
                if (sectionIdx >= 0 && sectionIdx < sections2.length) {
                    var rows = getRows(sections2[sectionIdx]);
                    if (rowIdx >= 0 && rowIdx < rows.length) {
                        var link = rows[rowIdx].querySelector('.var-link, .var-hover');
                        if (link) link.click();
                    }
                }
            } else if (e.key === 'Escape') {
                // Back to section level
                document.querySelectorAll('.kb-selected').forEach(function(el) { el.classList.remove('kb-selected'); });
                mode = 'sections';
                rowIdx = -1;
                selectSection(sectionIdx);
            }
        }
    });
})();

// Keyboard shortcut: I to open instance bank
document.addEventListener('keydown', function(e) {
    if (e.key === 'i' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        var tag = document.activeElement && document.activeElement.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        window.location.href = './instances.html';
    }
});
