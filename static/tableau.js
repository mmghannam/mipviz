// A snapshot belongs to the displayed model, independently of any HiGHS solution.
let tableauSnapshot = null;
let tableauEpoch = 0;
let tableauWorker = null;
let tableauBusy = false;
let tableauAllRows = null;
const tableauCache = new Map();
const tableauSolve = document.getElementById('tableau-solve');
const tableauAllButton = document.getElementById('tableau-add-all');
const tableauFilter = document.getElementById('tableau-fractional');
const tableauSelect = document.getElementById('tableau-rows');
const tableauStatus = document.getElementById('tableau-status');
const tableauDetail = document.getElementById('tableau-detail');
const tableauBrowser = document.getElementById('tableau-browser');

function resetTableau() {
    if (typeof resetTableauGmi === 'function') resetTableauGmi();
    document.getElementById('tableau-section').classList.add('hidden');
    tableauEpoch++;
    if (tableauWorker) tableauWorker.terminate();
    tableauWorker = null;
    tableauBusy = false;
    tableauSnapshot = null;
    tableauCache.clear();
    tableauAllRows = null;
    tableauAllButton.disabled = false;
    tableauAllButton.textContent = 'Add all fractional rows';
    tableauBrowser.classList.add('hidden');
    tableauDetail.innerHTML = '';
    tableauStatus.textContent = '';
    tableauFilter.disabled = false;
    tableauSelect.disabled = false;
    tableauSelect.innerHTML = '';
    tableauSolve.disabled = false;
    tableauSolve.textContent = 'Explore tableau';
}

// Use the constraint renderer so the same variable ids, types, tooltips,
// highlighting and click-to-filter behavior work throughout the explorer.
function tableauVariables(terms, result) {
    const host = document.createElement('span');
    host.innerHTML = formatTerms(terms.map(t => ({
        var_index: t.var_index == null ? t.index : t.var_index,
        var_name: t.var_name || t.name, var_type: t.var_type, coeff: t.coeff,
    })));
    host.querySelectorAll('.var-hover[data-var]').forEach(el => {
        const i = Number(el.dataset.var);
        const value = result.solution.col_values[i];
        el.dataset.tipLp = formatNum(value);
        el.classList.toggle('var-fractional', modelData.variables[i].var_type !== 'continuous'
            && Math.abs(value - Math.round(value)) > 1e-6);
    });
    return host.innerHTML;
}

function tableauSourceLink(source) {
    const target = source.saved_id != null ? 'data-saved-id="' + source.saved_id + '"'
        : 'data-index="' + (source.model_index == null ? source.index : source.model_index) + '"';
    return '<button type="button" class="constraint-name constraint-link tableau-source" ' + target
        + ' title="Show source row">' + escapeHtml(source.name) + '</button>';
}

function tableauActivity(source, result) {
    const captured = result.sources.find(row => row.index === source.index);
    const row = captured ? captured.aggregation_row : modelData.constraints[source.index];
    return '<details class="tableau-activity"><summary title="Expand constraint activity">activity('
        + escapeHtml(source.name) + ')</summary><div class="tableau-activity-expansion">'
        + tableauSourceLink(captured || source) + tableauConstraint(row, result) + '</div></details>';
}

function tableauExpression(terms, symbol) {
    if (!terms.length) return '<span class="coeff">0</span>';
    return terms.map((t, i) => (t.coeff < 0 ? '<span class="op">−</span> ' : (i ? '<span class="op">+</span> ' : ''))
        + (Math.abs(Math.abs(t.coeff) - 1) > 1e-10 ? '<span class="coeff">' + formatNum(Math.abs(t.coeff)) + '</span> ' : '')
        + symbol(t)).join(' ');
}

function tableauConstraint(row, result) {
    const parts = formatConstraintParts(row);
    return '<span class="constraint-expr constraint-expr-split">'
        + (parts.low ? '<span class="constraint-lowbound">' + parts.low + '</span>' : '')
        + '<span class="constraint-lhs">' + tableauVariables(row.terms, result) + '</span>'
        + '<span class="constraint-bound">' + parts.bound + '</span></span>';
}

function renderTableauOptions() {
    if (!tableauSnapshot) return;
    const basics = tableauSnapshot.basics.filter(b => !tableauFilter.checked || b.fractional);
    const previous = Number(tableauSelect.value);
    tableauSelect.innerHTML = basics.map(b => '<option value="' + b.row + '">'
        + escapeHtml((b.kind === 'activity' ? 'activity(' + b.name + ')' : b.name)
            + ' = ' + formatNum(b.value) + (b.fractional ? ' · fractional' : '')) + '</option>').join('');
    if (basics.some(b => b.row === previous)) tableauSelect.value = String(previous);
    else if (basics.some(b => b.row === tableauSnapshot.selected)) tableauSelect.value = String(tableauSnapshot.selected);
    tableauSelect.disabled = basics.length === 0;
    if (!basics.length) {
        tableauDetail.textContent = 'No fractional basic integer variables. Clear the filter to inspect all basic variables and row activities.';
    } else {
        loadTableauRow(Number(tableauSelect.value));
    }
}

async function loadTableauRow(row) {
    if (tableauCache.has(row)) {
        renderTableauDetail(tableauCache.get(row));
        return;
    }
    await solveTableau(row);
}

async function solveTableau(row) {
    if (!modelData || tableauBusy) return;
    tableauBusy = true;
    const epoch = tableauEpoch;
    const currentModel = modelData;
    tableauSolve.disabled = false;
    tableauSolve.textContent = 'Cancel solve';
    tableauSelect.disabled = true;
    tableauFilter.disabled = true;
    tableauAllButton.disabled = true;
    tableauStatus.textContent = 'Solving the displayed relaxation with SCIP…';
    tableauDetail.innerHTML = '';
    try {
        const result = await requestTableau(currentModel, row);
        if (epoch !== tableauEpoch || currentModel !== modelData) return;
        tableauSnapshot = result;
        tableauCache.set(result.selected, result);
        tableauBrowser.classList.remove('hidden');
        const count = result.basics.filter(b => b.fractional).length;
        tableauStatus.textContent = (isPresolved ? 'Presolved' : 'Original') + ' displayed LP' + (lpSolution.tableau_context ? ' + ' + lpSolution.tableau_context.cuts.length + ' cuts' : '') + ' · SCIP · objective '
            + formatNum(result.solution.objective_value) + ' · ' + count + ' fractional basic integer variables / '
            + result.basics.length + ' basis rows. The tableau uses its own LP solution.';
        tableauSelect.disabled = false;
        // Release busy before populating options, which may request an uncached row.
        tableauBusy = false;
        if (row == null) renderTableauOptions();
        else renderTableauDetail(result);
    } catch (error) {
        if (epoch === tableauEpoch) {
            tableauStatus.textContent = error.message;
            tableauDetail.innerHTML = '';
            tableauSelect.disabled = !tableauSnapshot;
        }
    } finally {
        if (epoch === tableauEpoch) {
            tableauBusy = false;
            tableauSolve.disabled = false;
            tableauFilter.disabled = false;
            tableauAllButton.disabled = false;
            tableauSolve.textContent = 'Recompute tableau';
        }
    }
}

function renderTableauDetail(result) {
    const b = result.basics[result.selected];
    const bounded = result.aggregate.lower != null || result.aggregate.upper != null;
    const aggregationKey = 'tableau:' + tableauEpoch + ':' + result.selected;
    const interactiveRow = 'class="constraint-row tableau-expression-row tableau-aggregation-source" data-tableau-key="' + aggregationKey + '" tabindex="0" title="Click to add or remove this tableau row from the aggregation"';
    const bound = x => x == null ? 'unbounded' : formatNum(x);
    const table = (terms, source) => '<div class="tableau-scroll"><table class="tableau-table"><thead><tr><th>'
        + (source ? 'LP row activity' : 'Variable') + '</th><th>' + (source ? 'B⁻¹ multiplier' : 'B⁻¹A coefficient')
        + '</th><th>LP value</th><th>Basis status</th>' + (source ? '' : '<th>Reduced cost</th>') + '<th>Lower</th><th>Upper</th></tr></thead><tbody>'
        + terms.map(t => '<tr><td>' + (source ? tableauSourceLink(t) : tableauVariables([{...t, coeff: 1}], result)) + '</td><td>' + formatNum(t.coeff) + '</td><td>'
            + formatNum(t.value) + '</td><td>' + escapeHtml(t.status) + '</td>'
            + (source ? '' : '<td>' + (t.reduced_cost == null ? 'unavailable' : formatNum(t.reduced_cost)) + '</td>') + '<td>' + bound(t.lower)
            + '</td><td>' + bound(t.upper) + '</td></tr>').join('') + '</tbody></table></div>';
    const frac = b.fraction == null ? '' : ' · fractional part ' + formatNum(b.fraction);
    // Orient nonbasic deviations into the feasible direction at an active bound.
    const deviations = [];
    const definitions = [];
    function deviation(t, activity, weight) {
        if (t.status === 'basic') return;
        const name = activity ? tableauActivity(t, result) : tableauVariables([{...t, coeff: 1}], result);
        const d = '<span class="coeff">d<sub>' + (definitions.length + 1) + '</sub></span>';
        const upper = t.status === 'upper';
        deviations.push({name: d, coeff: weight * (upper ? -1 : 1)});
        definitions.push(d + ' = ' + (upper ? formatNum(t.value) + ' − ' + name : name + ' − ' + formatNum(t.value))
            + (t.status === 'zero' ? ' (free)' : ' ≥ 0'));
    }
    const pivot = b.kind === 'variable'
        ? result.coefficients.find(t => t.index === b.index)
        : result.sources.find(t => t.index === b.index);
    const divisor = pivot ? pivot.coeff * (b.kind === 'variable' ? 1 : -1) : 0;
    if (divisor) {
        result.coefficients.forEach(t => deviation(t, false, -t.coeff / divisor));
        result.sources.forEach(t => deviation(t, true, t.coeff / divisor));
    }
    const basicSymbol = b.kind === 'activity' ? tableauActivity(b, result)
        : tableauVariables([{index: b.index, var_type: b.var_type, coeff: 1}], result);
    const shifted = divisor ? '<details class="tableau-directions tableau-basis-detail"><summary>Nonbasic directions</summary><div class="constraint-row tableau-expression-row"><span class="constraint-name">Deviations</span><span class="constraint-expr">'
        + basicSymbol + ' <span class="relation">=</span> <span class="bound-val">' + formatNum(b.value) + '</span>'
        + (deviations.length ? ' <span class="op">+</span> (' + tableauExpression(deviations, t => t.name) + ')' : '')
        + '</span></div><div class="tableau-definitions constraint-expr">'
        + definitions.map(d => '<div>' + d + '</div>').join('') + '</div><p class="tableau-help">Every deviation is zero at this LP solution.</p></details>' : '';
    const sourceRows = result.sources.map(source => '<div class="constraint-row tableau-source-row">'
        + '<span class="coeff tableau-source-weight">' + formatNum(source.coeff) + ' ×</span>' + tableauSourceLink(source)
        + tableauConstraint(source.aggregation_row, result) + '</div>').join('');
    tableauDetail.innerHTML = '<h4>' + (b.kind === 'activity' ? 'Basic activity: ' : 'Basic variable: ') + basicSymbol
        + '</h4><p>LP value ' + formatNum(b.value) + frac + '</p>'
        + '<div ' + interactiveRow + '><span class="constraint-name">Tableau</span><span class="constraint-expr">'
        + tableauVariables(result.coefficients, result) + ' <span class="relation">=</span> '
        + tableauExpression(result.sources, source => tableauActivity(source, result)) + '</span></div>'
        + '<p class="tableau-help">activity(row) is the row’s left-hand side, bounded by its lower and upper sides. These are bounded activities, not zero-valued slacks.</p>'
        + shifted + '<details class="tableau-nonbasic tableau-basis-detail"><summary>Nonbasic variables and reduced costs</summary>'
        + '<p class="tableau-help">All nonbasic LP variables, including zero coefficients in the selected row. Reduced costs use the displayed objective sense and describe increasing the variable; movement away from an upper bound reverses the sign.</p>'
        + table(result.nonbasic_variables || result.coefficients.filter(t => t.status !== 'basic'), false) + '</details>'
        + '<details class="tableau-contributors tableau-basis-detail"><summary>Contributing LP rows (' + result.sources.length + ')</summary><div class="tableau-source-rows">' + sourceRows + '</div></details>'
        + '<details class="tableau-basis-detail"><summary>Basis coefficients and bounds</summary>'
        + table(result.coefficients, false) + table(result.sources, true) + '</details>'
        + '<details class="tableau-aggregation-detail tableau-basis-detail"><summary>Row for aggregation</summary><div ' + interactiveRow + '><span class="constraint-name">Aggregate</span>'
        + tableauConstraint(result.aggregate, result) + '</div>'
        + '<button id="tableau-add" class="btn-plot-all-lr" data-tableau-key="' + aggregationKey + '">Add row to aggregation</button>'
        + (bounded ? '' : '<p class="tableau-help">This row has no finite side on its own. Add it and combine source multipliers with other rows before rounding or saving.</p>')
        + ' <button id="tableau-apply" class="btn-plot-all-lr">Use this LP solution</button>'
        + '<p class="tableau-help">The aggregation substitutes activity bounds and keeps the B⁻¹ source multipliers. Signed weights, Save, and applicable rounding tools work as for other rows.</p></details>';
    const gmiButton = document.createElement('button');
    gmiButton.type = 'button';
    gmiButton.id = 'tableau-gmi-add';
    gmiButton.className = 'btn-plot-all-lr';
    gmiButton.textContent = 'Use row in GMI cut';
    gmiButton.addEventListener('click', () => addTableauGmiRow(result));
    tableauDetail.querySelector('h4').after(gmiButton);
    tableauDetail.querySelector('#tableau-add').addEventListener('click', () => addTableauToAggregation(result));
    tableauDetail.querySelectorAll('.tableau-aggregation-source').forEach(row => {
        row.addEventListener('click', event => {
            const control = event.target.closest('.var-hover, button, details, a, input, select');
            if (control && row.contains(control)) return;
            addTableauToAggregation(result);
        });
        row.addEventListener('keydown', event => {
            if (event.target !== row || !['Enter', ' '].includes(event.key)) return;
            event.preventDefault();
            addTableauToAggregation(result);
        });
    });
    refreshTableauAggregationMarkers();
    tableauDetail.querySelector('#tableau-apply').addEventListener('click', () => {
        lpSolution = {...structuredClone(result.solution), is_lp: true, tableau_context: lpSolution.tableau_context};
        solveLpBtn.textContent = 'Hide LP (obj: ' + formatNum(lpSolution.objective_value) + ')';
        solveLpBtn.classList.add('active');
        refreshLpDependentViews();
        renderAggPanel();
        showToast('Tableau LP solution applied');
    });
    tableauDetail.querySelectorAll('.tableau-source').forEach(button => button.addEventListener('click', () => {
        if (button.dataset.savedId != null) {
            savedListEl.closest('details').open = true;
            const saved = savedListEl.querySelector('[data-con-idx="s:' + button.dataset.savedId + '"]');
            (saved || savedListEl).scrollIntoView({behavior: 'smooth', block: 'center'});
            if (!saved) showToast('This cut was used in the current LP; expand its activity to inspect it');
            return;
        }
        setConstraintVarFilter(Number(button.dataset.index));
        document.getElementById('constraints-list').closest('details').open = true;
        document.getElementById('constraints-list').scrollIntoView({behavior: 'smooth', block: 'start'});
    }));
}

function addTableauToAggregation(result) {
    if (!modelData || !tableauSnapshot) return;
    const key = 'tableau:' + tableauEpoch + ':' + result.selected;
    if (aggState.terms.has(key)) {
        aggState.terms.delete(key);
        refreshAllAggMarkers();
        renderAggPanel();
        showToast('Tableau row removed from aggregation');
        return;
    }
    const row = structuredClone(result.aggregate);
    row.tableauSources = structuredClone(result.sources);
    row.tableauScope = isPresolved ? 'presolved displayed LP' : 'original displayed LP';
    aggState.terms.set(key, {scale: preferredContributionScale(row), side: 'upper', syntheticConstraint: row});
    refreshAllAggMarkers();
    renderAggPanel();
    constraintsList.closest('details').open = true;
    aggPanelEl.scrollIntoView({behavior: 'smooth', block: 'nearest'});
    showToast('Tableau row added to aggregation');
}

tableauSolve.addEventListener('click', () => {
    if (tableauBusy) { resetTableau(); updateTableauVisibility(); return; }
    resetTableau();
    updateTableauVisibility();
    solveTableau(null);
});
tableauFilter.addEventListener('change', renderTableauOptions);
tableauSelect.addEventListener('change', () => loadTableauRow(Number(tableauSelect.value)));

// Source names connect the tableau to the constraint list in both directions.
function highlightTableauSource(event, enabled) {
    const link = event.target.closest('.tableau-source, #constraints-list .constraint-name[data-constraint-idx]');
    if (!link) return;
    if (link.dataset.savedId != null) {
        document.querySelectorAll('.tableau-source[data-saved-id="' + link.dataset.savedId + '"], #saved-list .saved-row[data-con-idx="s:' + link.dataset.savedId + '"]')
            .forEach(el => el.classList.toggle('tableau-connected', enabled));
        return;
    }
    const index = link.dataset.index == null ? link.dataset.constraintIdx : link.dataset.index;
    document.querySelectorAll('.tableau-source[data-index="' + index + '"], #constraints-list .constraint-row[data-con-idx="' + index + '"]')
        .forEach(el => el.classList.toggle('tableau-connected', enabled));
}
document.addEventListener('mouseover', event => highlightTableauSource(event, true));
document.addEventListener('mouseout', event => highlightTableauSource(event, false));

function refreshTableauAggregationMarkers() {
    tableauDetail.querySelectorAll('[data-tableau-key]').forEach(element => {
        const added = aggState.terms.has(element.dataset.tableauKey);
        if (element.id === 'tableau-add') {
            element.textContent = added ? 'Remove row from aggregation' : 'Add row to aggregation';
            element.setAttribute('aria-pressed', String(added));
        } else element.classList.toggle('agg-contributing', added);
    });
}

function updateTableauVisibility() {
    const available = !!(modelData && lpSolution && lpSolution.is_lp
        && String(lpSolution.status).toLowerCase() === 'optimal');
    if (!available && (tableauSnapshot || tableauBusy)) resetTableau();
    document.getElementById('tableau-section').classList.toggle('hidden', !available);
}
updateTableauVisibility();

async function requestTableau(model, row, allRows = false, retry = true) {
    if (!tableauWorker) {
        const refresh = retry ? '' : '&refresh=' + Date.now();
        tableauWorker = new Worker('tableau-worker.js?v=tableau-redcost-1' + refresh);
    }
    const context = lpSolution && lpSolution.tableau_context;
    const solveModel = context ? context.model : model;
    const result = await new Promise((resolve, reject) => {
        tableauWorker.onmessage = event => event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.result);
        tableauWorker.onerror = event => reject(new Error(event.message || 'Tableau worker failed'));
        tableauWorker.postMessage({id: tableauEpoch, request: {model: solveModel, row: row == null ? null : row, all_rows: allRows, fractional_only: allRows}});
    });
    if (allRows && (!Array.isArray(result && result.rows) || result.rows.some(row => typeof row.fractional !== 'boolean'))) {
        if (retry) {
            tableauWorker.terminate();
            tableauWorker = null;
            return requestTableau(model, row, allRows, false);
        }
        throw new Error('The tableau solver returned an incompatible response. Reload the page to update the solver.');
    }
    for (const snapshot of (allRows ? result.rows : [result])) {
        for (const source of snapshot.sources) {
            const baseCount = context ? context.baseCount : model.constraints.length;
            source.model_index = source.index < baseCount ? source.index : null;
            if (source.model_index == null && context) {
                const cut = context.cuts[source.index - baseCount];
                source.saved_id = cut.id;
                source.cut_row = structuredClone(cut);
            }
        }
    }
    return result;
}

async function addAllTableauRows() {
    if (!modelData || !lpSolution || !lpSolution.is_lp || tableauBusy) return;
    const epoch = tableauEpoch;
    const currentModel = modelData;
    tableauBusy = true;
    tableauAllButton.disabled = true;
    tableauAllButton.textContent = 'Preparing rows…';
    tableauSolve.textContent = 'Cancel solve';
    tableauSelect.disabled = true;
    tableauFilter.disabled = true;
    tableauStatus.textContent = 'Extracting rows for all fractional basic integer variables…';
    try {
        const rows = tableauAllRows || (await requestTableau(currentModel, null, true)).rows.filter(row => row.fractional);
        if (epoch !== tableauEpoch || currentModel !== modelData) return;
        if (!Array.isArray(rows)) throw new Error('The tableau solver did not return a list of rows.');
        tableauAllRows = rows;
        let added = 0;
        for (const result of rows) {
            const key = 'tableau:' + epoch + ':' + result.selected;
            if (aggState.terms.has(key)) continue;
            const row = structuredClone(result.aggregate);
            row.tableauSources = structuredClone(result.sources);
            row.tableauScope = isPresolved ? 'presolved displayed LP' : 'original displayed LP';
            aggState.terms.set(key, {scale: 1, side: 'upper', syntheticConstraint: row});
            added++;
        }
        refreshAllAggMarkers();
        renderAggPanel();
        if (aggState.terms.size) {
            constraintsList.closest('details').open = true;
            aggPanelEl.scrollIntoView({behavior: 'smooth', block: 'nearest'});
        }
        tableauStatus.textContent = rows.length ? added + ' fractional tableau rows added; ' + (rows.length - added) + ' already in the aggregation.' : 'No fractional basic integer variables.';
        showToast(added ? 'Added ' + added + ' fractional tableau rows' : (rows.length ? 'All fractional rows are already in the aggregation' : 'No fractional basic integer variables'));
    } catch (error) {
        if (epoch === tableauEpoch) tableauStatus.textContent = error.message;
    } finally {
        if (epoch === tableauEpoch) {
            tableauBusy = false;
            tableauAllButton.disabled = false;
            tableauAllButton.textContent = 'Add all fractional rows';
            tableauSolve.textContent = tableauSnapshot ? 'Recompute tableau' : 'Explore tableau';
            tableauFilter.disabled = false;
            tableauSelect.disabled = tableauSelect.options.length === 0;
        }
    }
}
tableauAllButton.addEventListener('click', addAllTableauRows);
